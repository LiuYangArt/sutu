// Independent native fixture only. This window never receives browser textures.
#import <AppKit/AppKit.h>
#import <IOSurface/IOSurface.h>
#import <Metal/Metal.h>
#import <QuartzCore/CAMetalLayer.h>

enum { Width = 160, Height = 96, Count = 3 };
static NSWindow *window;
static CAMetalLayer *layer;
static NSString *instance;
static id<MTLCommandQueue> producer, consumer;
static id<MTLSharedEvent> ready, importedReady;
static id<MTLTexture> output, input;
static id<MTLBuffer> witness;
static NSUInteger epoch = 1, current;
static BOOL produced, copied, received, skipped;

static void require(BOOL ok, const char *reason) {
    if (!ok) { fprintf(stderr, "%s\n", reason); exit(2); }
}
static void emit(NSString *kind, NSDictionary *fields) {
    require(NSThread.isMainThread, "AppKit ownership");
    NSMutableDictionary *row = [fields mutableCopy];
    [row addEntriesFromDictionary:@{@"scope":@"native-synthetic", @"synthetic":@YES,
        @"hardwareApproval":@NO, @"kind":kind, @"layer":instance,
        @"window":@(window.windowNumber), @"epoch":@(epoch), @"index":@(current),
        @"attached":@(window.contentView.layer == layer && window.visible),
        @"visible":@((window.occlusionState & NSWindowOcclusionStateVisible) != 0)}];
    NSData *line = [NSJSONSerialization dataWithJSONObject:row options:NSJSONWritingSortedKeys error:nil];
    require(line != nil, "JSON serialization");
    fwrite(line.bytes, 1, line.length, stdout);
    puts("");
    fflush(stdout);
}
static void submit(void);
static void advance(void) {
    if (!produced || !copied || !received) return;
    if (current == Count) exit(skipped ? 4 : 0);
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 200*NSEC_PER_MSEC),
                   dispatch_get_main_queue(), ^{ submit(); });
}

static void submit(void) {
    require(NSThread.isMainThread, "Main thread required");
    produced = copied = received = NO;
    NSUInteger index = ++current;
    NSUInteger seq = 40 + index, revision = 90 + index;
    id<CAMetalDrawable> target = [layer nextDrawable];
    id<MTLCommandBuffer> a = producer.commandBuffer, b = consumer.commandBuffer;
    require(target && a && b, "Missing drawable or queue");
    NSUInteger draw = target.drawableID;
    NSString *label = [NSString stringWithFormat:@"%@/%lu/%lu", instance,
                       (unsigned long)seq, (unsigned long)revision];
    a.label = label;
    b.label = label;
    // Encode the input and content revision in the actual BGRA pixels.
    MTLRenderPassDescriptor *pass = [MTLRenderPassDescriptor renderPassDescriptor];
    pass.colorAttachments[0].texture = output;
    pass.colorAttachments[0].loadAction = MTLLoadActionClear;
    pass.colorAttachments[0].storeAction = MTLStoreActionStore;
    pass.colorAttachments[0].clearColor = MTLClearColorMake(seq/255., revision/255., 0.5, 1);
    id<MTLRenderCommandEncoder> render = [a renderCommandEncoderWithDescriptor:pass];
    require(render != nil, "Missing render encoder");
    [render endEncoding];
    [a encodeSignalEvent:ready value:index];
    [b encodeWaitForEvent:importedReady value:index];
    id<MTLBlitCommandEncoder> blit = b.blitCommandEncoder;
    require(blit != nil, "Missing blit encoder");
    MTLOrigin origin = MTLOriginMake(0,0,0);
    [blit copyFromTexture:input sourceSlice:0 sourceLevel:0 sourceOrigin:origin
               sourceSize:MTLSizeMake(Width,Height,1) toTexture:target.texture
         destinationSlice:0 destinationLevel:0 destinationOrigin:origin];
    // Audit one pixel after the copy. This cannot establish display time.
    [blit copyFromTexture:target.texture sourceSlice:0 sourceLevel:0 sourceOrigin:origin
               sourceSize:MTLSizeMake(1,1,1) toBuffer:witness destinationOffset:0
   destinationBytesPerRow:256 destinationBytesPerImage:256];
    [blit endEncoding];
    [a addCompletedHandler:^(id<MTLCommandBuffer> c) {
        dispatch_async(dispatch_get_main_queue(), ^{
            require(index == current && !produced, "Unexpected producer");
            emit(@"producer", @{@"ok":@(c.status == MTLCommandBufferStatusCompleted),
                                @"signal":@(index), @"surface":@(IOSurfaceGetID(output.iosurface))});
            produced = YES;
            advance();
        });
    }];
    [b addCompletedHandler:^(id<MTLCommandBuffer> c) {
        dispatch_async(dispatch_get_main_queue(), ^{
            require(index == current && !copied, "Unexpected consumer");
            const uint8_t *pixel = witness.contents;
            emit(@"copy", @{@"ok":@(c.status == MTLCommandBufferStatusCompleted),
                @"wait":@(index), @"signaled":@(importedReady.signaledValue),
                @"surface":@(IOSurfaceGetID(input.iosurface)), @"drawable":@(draw),
                @"seq":@(pixel[2]), @"revision":@(pixel[1]), @"bytes":@(Width*Height*4)});
            copied = YES;
            advance();
        });
    }];
    [target addPresentedHandler:^(id<MTLDrawable> shown) {
        double observed = CACurrentMediaTime(), time = shown.presentedTime;
        NSUInteger shownID = shown.drawableID;
        BOOL sameLayer = [(id<CAMetalDrawable>)shown layer] == layer;
        dispatch_async(dispatch_get_main_queue(), ^{
            require(index == current && !received, "Unexpected receipt");
            emit(@"receipt", @{@"source":@"MTLDrawable.addPresentedHandler", @"estimated":@NO,
                @"presentedTime":@(time), @"observed":@(observed),
                @"drawable":@(shownID), @"sameLayer":@(sameLayer)});
            if (!(time > 0 && time <= observed)) skipped = YES;
            received = YES;
            advance();
        });
    }];
    [b presentDrawable:target];
    emit(@"submit", @{@"seq":@(seq), @"revision":@(revision), @"drawable":@(draw),
                      @"submitted":@(CACurrentMediaTime())});
    [a commit];
    [b commit];
}

int main(void) {
  @autoreleasepool {
    [NSApplication sharedApplication];
    [NSApp setActivationPolicy:NSApplicationActivationPolicyAccessory];
    window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0,0,Width,Height)
        styleMask:NSWindowStyleMaskTitled backing:NSBackingStoreBuffered defer:NO];
    window.title = @"Sutu native fixture";
    [window center];
    id<MTLDevice> device = MTLCreateSystemDefaultDevice();
    producer = device.newCommandQueue;
    consumer = device.newCommandQueue;
    ready = device.newSharedEvent;
    importedReady = [device newSharedEventWithHandle:ready.newSharedEventHandle];
    witness = [device newBufferWithLength:256 options:MTLResourceStorageModeShared];
    require(producer && consumer && ready && importedReady && witness, "No shared resources");
    IOSurfaceRef surface = IOSurfaceCreate((__bridge CFDictionaryRef)@{
        (__bridge NSString *)kIOSurfaceWidth:@(Width), (__bridge NSString *)kIOSurfaceHeight:@(Height),
        (__bridge NSString *)kIOSurfaceBytesPerElement:@4,
        (__bridge NSString *)kIOSurfacePixelFormat:@(0x42475241)});
    require(surface != NULL, "IOSurface allocation");
    MTLTextureDescriptor *desc = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:
        MTLPixelFormatBGRA8Unorm width:Width height:Height mipmapped:NO];
    desc.storageMode = MTLStorageModeShared;
    desc.usage = MTLTextureUsageRenderTarget | MTLTextureUsageShaderRead;
    output = [device newTextureWithDescriptor:desc iosurface:surface plane:0];
    input = [device newTextureWithDescriptor:desc iosurface:surface plane:0];
    CFRelease(surface);
    require(output && input && output.iosurface && input.iosurface, "IOSurface binding");
    instance = NSUUID.UUID.UUIDString;
    layer = [CAMetalLayer layer];
    layer.device = device;
    layer.frame = window.contentView.bounds;
    layer.pixelFormat = MTLPixelFormatBGRA8Unorm;
    layer.framebufferOnly = NO;
    window.contentView.wantsLayer = YES;
    window.contentView.layer = layer;
    layer.drawableSize = CGSizeMake(Width,Height);
    [window orderFrontRegardless];
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 600*NSEC_PER_MSEC), dispatch_get_main_queue(), ^{
        for (NSString *name in @[NSWindowDidMoveNotification, NSWindowDidResizeNotification,
                 NSWindowDidChangeScreenNotification, NSWindowWillCloseNotification,
                 NSWindowDidChangeBackingPropertiesNotification]) {
            [NSNotificationCenter.defaultCenter addObserverForName:name object:window
                queue:NSOperationQueue.mainQueue usingBlock:^(NSNotification *note){ epoch++; }];
        }
        submit();
    });
    dispatch_after(dispatch_time(DISPATCH_TIME_NOW, 8*NSEC_PER_SEC), dispatch_get_main_queue(), ^{
        fprintf(stderr,"Missing completion or presented handler\n"); exit(3);
    });
    [NSApp run];
  }
  return 3;
}
