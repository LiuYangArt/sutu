// Main-process-only diagnostic. Never expose this trusted handle consumer to renderer IPC.
#import <AppKit/AppKit.h>
#import <Metal/Metal.h>
#import <IOSurface/IOSurface.h>
#import <QuartzCore/CAMetalLayer.h>
#include <node_api.h>

static NSWindow *window;
static CAMetalLayer *layer;
static id<MTLCommandQueue> queue;
static id<MTLBuffer> row;
static NSString *instance;
static NSUInteger generation = 1;
static NSDictionary *receipt;
static BOOL pending;

#define CHECK(x) do { if (!(x)) { napi_throw_error(env, NULL, #x); return NULL; } } while (0)
static napi_value json(napi_env env, NSDictionary *data) {
    NSData *encoded = [NSJSONSerialization dataWithJSONObject:data options:0 error:nil];
    napi_value result;
    CHECK(encoded && napi_create_string_utf8(env,encoded.bytes,encoded.length,&result)==napi_ok);
    return result;
}

static napi_value setup(napi_env env, napi_callback_info info) {
    CHECK(NSThread.isMainThread && !window);
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    queue = [device newCommandQueue];
    row = [device newBufferWithLength:1024 options:MTLResourceStorageModeShared];
    CHECK(queue && row);
    window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0,0,256,128)
        styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
    window.title = @"Sutu OSR diagnostic";
    [window center];
    layer = [CAMetalLayer layer];
    layer.device = device;
    layer.pixelFormat = MTLPixelFormatBGRA8Unorm;
    layer.framebufferOnly = NO;
    layer.frame = window.contentView.bounds;
    window.contentView.wantsLayer = YES;
    window.contentView.layer = layer;
    layer.drawableSize = CGSizeMake(256,128);
    instance = NSUUID.UUID.UUIDString;
    [window orderFrontRegardless];
    for (NSString *name in @[NSWindowDidMoveNotification, NSWindowDidResizeNotification,
             NSWindowDidChangeScreenNotification, NSWindowWillCloseNotification,
             NSWindowDidChangeBackingPropertiesNotification]) {
        [NSNotificationCenter.defaultCenter addObserverForName:name object:window
            queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note){ generation++; }];
    }
    return json(env,@{@"layer":instance,@"window":@(window.windowNumber)});
}

static napi_value transfer(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        CHECK(NSThread.isMainThread && !pending && window.contentView.layer==layer);
        napi_value args[2];
        size_t count=2, length=0;
        void *bytes=NULL;
        uint32_t expected=0;
        CHECK(napi_get_cb_info(env,info,&count,args,NULL,NULL)==napi_ok && count==2);
        CHECK(napi_get_value_uint32(env,args[1],&expected)==napi_ok);
        CHECK(napi_get_buffer_info(env,args[0],&bytes,&length)==napi_ok && length==sizeof(IOSurfaceRef));
        // Directly borrowed from Electron's paint texture, never a renderer-provided address.
        IOSurfaceRef surface=NULL;
        memcpy(&surface,bytes,sizeof(surface));
        CHECK(surface && IOSurfaceGetWidth(surface)==256 && IOSurfaceGetHeight(surface)==128);
        CHECK(IOSurfaceGetPixelFormat(surface)==0x42475241 && IOSurfaceGetBytesPerElement(surface)==4);
        double start=CACurrentMediaTime();
        MTLTextureDescriptor *desc=[MTLTextureDescriptor texture2DDescriptorWithPixelFormat:
            MTLPixelFormatBGRA8Unorm width:256 height:128 mipmapped:NO];
        desc.storageMode=MTLStorageModeShared;
        desc.usage=MTLTextureUsageShaderRead;
        id<MTLTexture> src=[layer.device newTextureWithDescriptor:desc iosurface:surface plane:0];
        CHECK(src && src.iosurface==surface);
        id<CAMetalDrawable> dst=layer.nextDrawable;
        CHECK(dst && dst.texture.width==256 && dst.texture.height==128);
        id<MTLCommandBuffer> cmd=queue.commandBuffer;
        id<MTLBlitCommandEncoder> blit=cmd.blitCommandEncoder;
        CHECK(blit);
        MTLOrigin zero=MTLOriginMake(0,0,0);
        [blit copyFromTexture:src sourceSlice:0 sourceLevel:0 sourceOrigin:zero
            sourceSize:MTLSizeMake(256,128,1) toTexture:dst.texture destinationSlice:0
            destinationLevel:0 destinationOrigin:zero];
        [blit copyFromTexture:dst.texture sourceSlice:0 sourceLevel:0 sourceOrigin:MTLOriginMake(0,64,0)
            sourceSize:MTLSizeMake(256,1,1) toBuffer:row destinationOffset:0
            destinationBytesPerRow:1024 destinationBytesPerImage:1024];
        [blit endEncoding];
        [cmd commit];
        // Intentional blocking diagnostic fence. The JS caller releases the OSR frame on return.
        [cmd waitUntilCompleted];
        CHECK(cmd.status==MTLCommandBufferStatusCompleted);
        double complete=CACurrentMediaTime();
        const uint8_t *pixels=row.contents;
        uint32_t word=0;
        BOOL valid=YES;
        for (int bit=0;bit<32;bit++) {
            uint8_t v=pixels[bit*32+16];
            if (v!=0 && v!=255) valid=NO;
            if (v==255) word|=1u<<bit;
            for (int j=0;j<8;j++) {
                const uint8_t *p=pixels+(bit*8+j)*4;
                if (p[0]!=v || p[1]!=v || p[2]!=v || p[3]!=255) valid=NO;
            }
        }
        NSUInteger draw=dst.drawableID;
        BOOL match=valid && ((word>>16)^(word&65535))==65535 && word==expected;
        NSMutableDictionary *data=[@{@"surface":@(IOSurfaceGetID(surface)),@"layer":instance,
            @"window":@(window.windowNumber),@"generation":@(generation),@"drawable":@(draw),
            @"word":@(word),@"matched":@(match),@"begin":@(start),@"complete":@(complete),
            @"gpuStart":@(cmd.GPUStartTime),@"gpuEnd":@(cmd.GPUEndTime)} mutableCopy];
        if (!match) return json(env,data);
        CHECK(generation==1 && window.visible);
        receipt=nil;
        pending=YES;
        [dst addPresentedHandler:^(id<MTLDrawable> shown) {
            double observed=CACurrentMediaTime(), presented=shown.presentedTime;
            NSUInteger shownID=shown.drawableID;
            BOOL sameLayer=[(id<CAMetalDrawable>)shown layer]==layer;
            dispatch_async(dispatch_get_main_queue(), ^{
                receipt=@{@"source":@"MTLDrawable.addPresentedHandler",@"observed":@(observed),
                    @"presentedTime":@(presented),@"drawable":@(shownID),@"generation":@(generation),
                    @"window":@(window.windowNumber),@"layer":instance,
                    @"attached":@(sameLayer && window.contentView.layer==layer && window.visible ? YES : NO)};
                pending=NO;
            });
        }];
        data[@"submitted"]=@(CACurrentMediaTime());
        [dst present];
        return json(env,data);
    }
}

static napi_value poll(napi_env env, napi_callback_info info) {
    CHECK(NSThread.isMainThread);
    return json(env,receipt ?: @{});
}

NAPI_MODULE_INIT() {
    napi_property_descriptor exportsList[]={
        {"setup",NULL,setup,NULL,NULL,NULL,napi_default,NULL},
        {"transfer",NULL,transfer,NULL,NULL,NULL,napi_default,NULL},
        {"poll",NULL,poll,NULL,NULL,NULL,napi_default,NULL}
    };
    CHECK(napi_define_properties(env,exports,3,exportsList)==napi_ok);
    return exports;
}
