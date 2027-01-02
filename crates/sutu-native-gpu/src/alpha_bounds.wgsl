// A cold selected-layer query. Workgroups reduce local alpha coverage;
// only four u32 coordinates cross back to the owner.
struct Params { origin:vec2<u32>, canvas:vec2<u32> }
struct Bounds { left:atomic<u32>, top:atomic<u32>, right:atomic<u32>, bottom:atomic<u32> }
@group(0) @binding(0) var source:texture_2d<f32>;
@group(0) @binding(1) var<storage,read_write> result:Bounds;
@group(0) @binding(2) var<uniform> p:Params;
var<workgroup> local_bounds:Bounds;
@compute @workgroup_size(16,16)
fn reduce(@builtin(global_invocation_id) pos:vec3<u32>, @builtin(local_invocation_index) index:u32) {
    if index==0u {
        atomicStore(&local_bounds.left,0xffffffffu);
        atomicStore(&local_bounds.top,0xffffffffu);
        atomicStore(&local_bounds.right,0u);
        atomicStore(&local_bounds.bottom,0u);
    }
    workgroupBarrier();
    let xy=pos.xy+p.origin;
    if all(xy<p.canvas) && textureLoad(source,vec2<i32>(pos.xy),0).a>0. {
        atomicMin(&local_bounds.left,xy.x);
        atomicMin(&local_bounds.top,xy.y);
        atomicMax(&local_bounds.right,xy.x+1u);
        atomicMax(&local_bounds.bottom,xy.y+1u);
    }
    workgroupBarrier();
    if index==0u && atomicLoad(&local_bounds.right)>0u {
        atomicMin(&result.left,atomicLoad(&local_bounds.left));
        atomicMin(&result.top,atomicLoad(&local_bounds.top));
        atomicMax(&result.right,atomicLoad(&local_bounds.right));
        atomicMax(&result.bottom,atomicLoad(&local_bounds.bottom));
    }
}
