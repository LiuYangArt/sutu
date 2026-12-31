#import <AppKit/AppKit.h>
#include <node_api.h>

extern bool sample_input(uint32_t,uint32_t,float,float,float,float,float,float,float,float,uint64_t,uint64_t);
extern int32_t read_input(double *);
extern uint64_t merged_count(void);
extern void reset_input(void);
static id monitor;
static napi_threadsafe_function wake;
#define CHECK(call) if ((call) != napi_ok) { napi_throw_error(env,NULL,#call); return NULL; }
#define MAIN() if (![NSThread isMainThread]) { napi_throw_error(env,NULL,"AppKit main thread required"); return NULL; }

static napi_value start(napi_env env, napi_callback_info info) {
    MAIN()
    size_t argc=2, size=0;
    napi_value args[2], label, result;
    void *data=NULL;
    CHECK(napi_get_cb_info(env,info,&argc,args,NULL,NULL))
    if (argc!=2 || monitor) { napi_throw_error(env,NULL,"Invalid monitor setup"); return NULL; }
    CHECK(napi_get_buffer_info(env,args[0],&data,&size))
    if (size!=sizeof(void*)) { napi_throw_error(env,NULL,"Invalid NSView handle"); return NULL; }
    void *ptr=NULL;
    memcpy(&ptr,data,sizeof(ptr));
    __weak NSView *view=(__bridge NSView*)ptr;
    __weak NSWindow *owner=view.window;
    if (!owner) { napi_throw_error(env,NULL,"Detached view"); return NULL; }
    CHECK(napi_create_string_utf8(env,"macnative",NAPI_AUTO_LENGTH,&label))
    CHECK(napi_create_threadsafe_function(env,args[1],NULL,label,1,1,NULL,NULL,NULL,NULL,&wake))
    reset_input();
    monitor=[NSEvent addLocalMonitorForEventsMatchingMask:
        NSEventMaskTabletPoint|NSEventMaskTabletProximity|NSEventMaskLeftMouseDown|
        NSEventMaskLeftMouseDragged|NSEventMaskLeftMouseUp
        handler:^NSEvent*(NSEvent *e) {
            NSView *v=view;
            NSWindow *window=owner;
            if (!window.isKeyWindow || v.window!=window) return e;
            bool edge=false;
            if (e.type==NSEventTypeTabletProximity) {
                if (!e.isEnteringProximity) edge=sample_input(4,0,0,0,0,0,0,0,0,0,0,0);
            } else if (e.window==window && (e.type==NSEventTypeTabletPoint || e.subtype==NSEventSubtypeTabletPoint)) {
                NSPoint pos=[v convertPoint:e.locationInWindow fromView:nil];
                NSSize s=v.bounds.size;
                unsigned kind=e.type==NSEventTypeLeftMouseDown?1:e.type==NSEventTypeLeftMouseDragged?2:e.type==NSEventTypeLeftMouseUp?3:0;
                edge=sample_input(kind,(uint32_t)e.pointingDeviceID,s.width,s.height,pos.x,
                    v.isFlipped?s.height-pos.y:pos.y,e.pressure,e.tilt.x*90,e.tilt.y*90,e.rotation,
                    clock_gettime_nsec_np(CLOCK_REALTIME)/1000,(uint64_t)(e.timestamp*1e6));
            }
            if (edge) napi_call_threadsafe_function(wake,NULL,napi_tsfn_nonblocking);
            return e;
        }];
    if (!monitor) {
        napi_release_threadsafe_function(wake,napi_tsfn_abort);
        napi_throw_error(env,NULL,"NSEvent monitor failed"); return NULL;
    }
    CHECK(napi_create_string_utf8(env,"macnative",NAPI_AUTO_LENGTH,&result))
    return result;
}
static napi_value readBatch(napi_env env,napi_callback_info info) {
    MAIN()
    double batch[32*13];
    int n=read_input(batch);
    napi_value result,buffer;
    if(n<0) { CHECK(napi_get_null(env,&result)) return result; }
    void *dest;
    CHECK(napi_create_arraybuffer(env,n*sizeof(double),&dest,&buffer))
    if(n) memcpy(dest,batch,n*sizeof(double));
    CHECK(napi_create_typedarray(env,napi_float64_array,n,buffer,0,&result))
    return result;
}
static napi_value reset(napi_env env,napi_callback_info info) {
    MAIN()
    napi_value result;
    CHECK(napi_create_double(env,(double)merged_count(),&result))
    reset_input();
    return result;
}
static napi_value stop(napi_env env,napi_callback_info info) {
    MAIN()
    if(monitor) {
        [NSEvent removeMonitor:monitor]; monitor=nil;
        napi_release_threadsafe_function(wake,napi_tsfn_abort);
    }
    return reset(env,info);
}
static napi_value clockSample(napi_env env,napi_callback_info info) {
    napi_value result;
    CHECK(napi_create_double(env,(double)(clock_gettime_nsec_np(CLOCK_UPTIME_RAW)/1000),&result))
    return result;
}
NAPI_MODULE_INIT() {
    napi_property_descriptor methods[]={
        {"clock",NULL,clockSample,NULL,NULL,NULL,napi_default,NULL},
        {"start",NULL,start,NULL,NULL,NULL,napi_default,NULL},
        {"read",NULL,readBatch,NULL,NULL,NULL,napi_default,NULL},
        {"reset",NULL,reset,NULL,NULL,NULL,napi_default,NULL},
        {"stop",NULL,stop,NULL,NULL,NULL,napi_default,NULL}
    };
    CHECK(napi_define_properties(env,exports,5,methods))
    return exports;
}
