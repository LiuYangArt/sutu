"""Isolated D3D12 compute probes; no UI, project shaders or measured Present."""
import sys
import json
import time

import numpy as np
import wgpu as w

adapter = next(a for a in w.gpu.enumerate_adapters_sync()
               if a.info["backend_type"] == "D3D12" and a.info["adapter_type"] == "DiscreteGPU")
print(dict(adapter.info), flush=True)
mode = sys.argv[1] if len(sys.argv)>1 else "rgba16float"
local = mode == "local"
precision = "rgba32float" if local else mode
assert precision in ("rgba16float","rgba32float")
full = precision == "rgba32float"
dtype = np.float32 if full else np.float16
print("storage", mode)
device = adapter.request_device_sync(required_features=["float32-filterable"] if full else [], required_limits={"max-texture-dimension-2d": 15000})
q = device.queue
usage = w.TextureUsage
bindings = """
@group(0) @binding(0) var source: texture_2d<f32>;
@group(0) @binding(1) var dest: texture_storage_2d<rgba16float,write>;
@group(0) @binding(2) var<uniform> params: vec4<u32>;
"""
paint = """
@compute @workgroup_size(8,8)
fn run(@builtin(global_invocation_id) id: vec3<u32>) {
    let p = vec2<i32>(id.xy) + vec2<i32>(4608);
    var value = textureLoad(source,p,0);
    for (var i=0u; i<params.y; i++) {
        let s = (params.x+i) % 24u;
        let dx = f32(min(s, 24u-s)) * 50.0;
        let delta = vec2<f32>(id.xy) - vec2<f32>(2510.0+dx,2710.0);
        let main_tip = clamp(1.0-dot(delta,delta)/6250000.0,0.0,1.0);
        let offset = (delta-vec2<f32>(190.0,-220.0))*vec2<f32>(1.2,0.85);
        let dual_tip = clamp(1.0-dot(offset,offset)/4900000.0,0.0,1.0);
        let alpha = main_tip*(0.2+0.8*dual_tip)*0.11;
        let ink = select(vec4<f32>(1,0,0,1),vec4<f32>(0,0,1,1),s%2u==0u);
        value = mix(value,ink,alpha);
    }
    textureStore(dest,p,value);
}
"""
# Use a 2x2 tile atlas in reversed physical order to exercise both seams.
drag = """
fn address(p: vec2<u32>) -> vec2<i32> {
    return vec2<i32>((vec2<u32>(1u)-p/256u)*256u+p%256u);
}
@compute @workgroup_size(8,8)
fn run(@builtin(global_invocation_id) id: vec3<u32>) {
    let p=id.xy;
    let d=select(-1,1,params.x==1u);
    let neighbor=vec2<u32>(clamp(vec2<i32>(p)+vec2<i32>(d),vec2<i32>(0),vec2<i32>(511)));
    let a=textureLoad(source,address(p),0);
    let b=textureLoad(source,address(neighbor),0);
    textureStore(dest,address(p),0.5*(a+b));
}
"""


def setup(size, code):
    textures = [device.create_texture(size=(size,size,1),format=precision,
                usage=usage.TEXTURE_BINDING|usage.STORAGE_BINDING|usage.COPY_SRC|usage.COPY_DST)
                for _ in range(2)]
    module = device.create_shader_module(code=bindings.replace("rgba16float",precision)+code)
    pipe = device.create_compute_pipeline(layout="auto",compute={"module":module,"entry_point":"run"})
    buf = device.create_buffer(size=16,usage=w.BufferUsage.UNIFORM|w.BufferUsage.COPY_DST)
    groups = [device.create_bind_group(layout=pipe.get_bind_group_layout(0),entries=[
        {"binding":0,"resource":textures[j].create_view()},
        {"binding":1,"resource":textures[1-j].create_view()},
        {"binding":2,"resource":{"buffer":buf,"offset":0,"size":16}}]) for j in range(2)]

    def dispatch(index, start, count, side):
        q.write_buffer(buf,0,np.array([start,count,0,0],dtype=np.uint32))
        encoder = device.create_command_encoder()
        compute = encoder.begin_compute_pass()
        compute.set_pipeline(pipe)
        compute.set_bind_group(0,groups[index%2])
        compute.dispatch_workgroups(side//8,side//8)
        compute.end()
        q.submit([encoder.finish()])
    return textures,dispatch


def read(tex,size,at=0):
    data = q.read_texture({"texture":tex,"origin":(at,at,0)},
                          {"bytes_per_row":size*(16 if full else 8),"rows_per_image":size},(size,size,1))
    return np.frombuffer(data,dtype=dtype).reshape(size,size,4).astype(np.float32)


def swap_tiles(a):
    return np.ascontiguousarray(np.roll(a,(256,256),axis=(0,1)))


def check_seams():
    textures, dispatch = setup(512,drag)
    rng = np.random.default_rng(86)
    errors=[]
    for sign in [-1,1]:
        state = rng.random((512,512,4)).astype(np.float16)
        q.write_texture({"texture":textures[0]},swap_tiles(state.astype(dtype)),
                        {"bytes_per_row":8192 if full else 4096,"rows_per_image":512},(512,512,1))
        truncated = state.copy()
        for i in range(16):
            dispatch(i,int(sign==1),0,512)
            # Independent contiguous oracle, no atlas addressing.
            near = np.clip(np.arange(512)+sign,0,511)
            state = ((state.astype(np.float32)+state[near[:,None],near,:])*.5).astype(dtype)
            exact = ((truncated.astype(np.float32)+truncated[near[:,None],near,:])*.5)
            rounded = exact.astype(np.float16)
            truncated=np.where(rounded>exact,np.nextafter(rounded,np.float16(0)),rounded)
        result = swap_tiles(read(textures[0],512))
        error = float(np.max(np.abs(state-result)))
        print("feedback",sign,"max delta",error,flush=True)
        print("FP16 truncation reference delta",float(np.max(np.abs(truncated-result))),
              "seam delta",float(np.max(np.abs(state[255:257,255:257]-result[255:257,255:257]))))
        errors.append(error)
    for t in textures:
        t.destroy()
    return max(errors)


def local_output(textures,side):
    # One document in FP16. Only the affected rectangle has FP32 scratch surfaces.
    doc=device.create_texture(size=(15000,15000,1),format="rgba16float",
                              usage=usage.STORAGE_BINDING|usage.COPY_SRC)
    code=bindings.split("@group(0) @binding(2)")[0]+"""
    @compute @workgroup_size(8,8)
    fn run(@builtin(global_invocation_id) id: vec3<u32>) {
        let p=vec2<i32>(id.xy);
        textureStore(dest, p+vec2<i32>(4608), textureLoad(source,p,0));
    }
    """
    pipe=device.create_compute_pipeline(layout="auto",compute={
        "module":device.create_shader_module(code=code),"entry_point":"run"})
    groups=[device.create_bind_group(layout=pipe.get_bind_group_layout(0),entries=[
        {"binding":0,"resource":t.create_view()},
        {"binding":1,"resource":doc.create_view()}]) for t in textures]

    def publish(index):
        encoder=device.create_command_encoder()
        compute=encoder.begin_compute_pass()
        compute.set_pipeline(pipe)
        compute.set_bind_group(0,groups[index])
        compute.dispatch_workgroups(side//8,side//8)
        compute.end()
        q.submit([encoder.finish()])

    def sample(_):
        data=q.read_texture({"texture":doc,"origin":(7040,7040,0)},
                            {"bytes_per_row":4096,"rows_per_image":512},(512,512,1))
        return np.frombuffer(data,dtype=np.float16).reshape(512,512,4).astype(np.float32)
    return publish,sample


def main():
    seam = check_seams()
    side = 5632
    origin = 0 if local else 4608
    textures, dispatch = setup(side if local else 15000, paint.replace("4608",str(origin)))
    if local:
        publish, sample = local_output(textures,side)
    else:
        publish = lambda index: None
        sample = lambda index: read(textures[index],512,7040)
    # Explicitly zero the working rectangle before the two independent batches.
    zeros=np.zeros((256,side,4),dtype)
    def clear():
        for y in range(0,side,256):
            q.write_texture({"texture":textures[0],"origin":(origin,origin+y,0)},zeros,
                            {"bytes_per_row":side*(16 if full else 8),"rows_per_image":256},(side,256,1))
    clear()
    dispatch(0,0,12,side)
    publish(1)
    ref=sample(1)
    if local:
        final_error=float(np.max(np.abs(read(textures[1],512,2432)-ref)))
        print("single final conversion delta",final_error,flush=True)
        assert final_error<=.001
    assert ref[...,3].max()>.4
    clear()
    for i in range(12):
        dispatch(i,i,1,side)
    publish(0)
    delta=float(np.max(np.abs(ref-sample(0))))
    print("batch ROI max delta",delta,flush=True)
    for batch in [1,8,24]:
        times=[]
        for i in range(105):
            start=time.perf_counter()
            dispatch(i,i*batch,batch,side)
            publish((i+1)%2)
            q.on_submitted_work_done_sync()
            times.append(round((time.perf_counter()-start)*1000,4))
        warm=sorted(times[5:])
        print(json.dumps(dict(stamps=batch, samples_ms=times[5:],p50=warm[49],p95=warm[94],
                              p99=warm[98], over_120hz=sum(t>1000/120 for t in warm))),flush=True)
    for t in textures:
        t.destroy()
    assert seam <= .001 and delta <= .002, (seam,delta)


if __name__ == "__main__":
    main()
