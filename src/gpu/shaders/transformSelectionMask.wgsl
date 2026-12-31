
struct Region {
  doc: vec4<u32>,
  destination: vec4<u32>,
  source: vec4<f32>,
}
struct Cell {
  a: vec4<f32>,
  b: vec4<f32>,
  c: vec4<f32>,
  top: vec4<f32>,
  bottom: vec4<f32>,
}
@group(0) @binding(0) var<uniform> region: Region;
@group(0) @binding(1) var source: texture_2d<u32>;
@group(0) @binding(2) var<storage,read> cells: array<Cell>;
@group(0) @binding(3) var<storage,read_write> coverage: array<atomic<u32>>;
@group(0) @binding(4) var packed: texture_storage_2d<rgba8uint,write>;

fn orient(a:vec2<f32>,b:vec2<f32>,p:vec2<f32>)->f32 {
  return (p.x-a.x)*(b.y-a.y)-(p.y-a.y)*(b.x-a.x);
}
fn inside(a:vec2<f32>,b:vec2<f32>,c:vec2<f32>,p:vec2<f32>)->bool{
  let edges=vec3<f32>(orient(a,b,p),orient(b,c,p),orient(c,a,p));
  return !(any(edges<vec3<f32>(-0.001)) && any(edges>vec3<f32>(0.001)));
}
fn read_alpha(p:vec2<i32>)->f32{
  let local=clamp(p,vec2<i32>(0),vec2<i32>(region.doc.xy)-vec2<i32>(1))-vec2<i32>(region.doc.zw);
  if(any(local<vec2<i32>(0))||any(local>=vec2<i32>(textureDimensions(source)))){return 0.0;}
  return f32(textureLoad(source,local,0).r);
}
@compute @workgroup_size(64)
fn raster(@builtin(workgroup_id) group:vec3<u32>,@builtin(local_invocation_index) tid:u32,@builtin(num_workgroups) groups:vec3<u32>){
  let cell=cells[group.x];
  let a=cell.top.xy;let b=cell.top.zw;let c=cell.bottom.xy;let d=cell.bottom.zw;
  let start=max(region.destination.xy,vec2<u32>(floor(max(vec2<f32>(0),min(min(a,b),min(c,d))))));
  let end=min(region.destination.xy+region.destination.zw,vec2<u32>(ceil(max(max(a,b),max(c,d)))+vec2<f32>(1)));
  if(any(end<=start)){return;}
  let span=end-start;
  for(var k=group.y*64u+tid;k<span.x*span.y;k+=groups.y*64u){
    let pos=start+vec2<u32>(k%span.x,k/span.x);
    let p=vec2<f32>(pos);
    if(!inside(a,b,d,p)&&!inside(b,c,d,p)){continue;}
    let v=vec3<f32>(p,1);
    let w=dot(cell.c.xyz,v);
    if(abs(w)<=1e-6){continue;}
    let q=vec2<f32>(dot(cell.a.xyz,v),dot(cell.b.xyz,v))/w;
    if(any(q<region.source.xy)||any(q>=region.source.zw)){continue;}
    let xy=vec2<i32>(floor(q));
    let f=fract(q);
    let top=mix(read_alpha(xy),read_alpha(xy+vec2<i32>(1,0)),f.x);
    let bottom=mix(read_alpha(xy+vec2<i32>(0,1)),read_alpha(xy+vec2<i32>(1,1)),f.x);
    let dst=pos-region.destination.xy;
    atomicMax(&coverage[dst.y*region.destination.z+dst.x],u32(floor(mix(top,bottom,f.y)+0.5)));
  }
}
@compute @workgroup_size(8,8)
fn pack(@builtin(global_invocation_id) id:vec3<u32>){
  if(any(id.xy>=textureDimensions(packed))){return;}
  var values=vec4<u32>(0);
  for(var i=0u;i<4u;i++){
    let x=id.x*4u+i;
    if(x<region.destination.z){values[i]=atomicLoad(&coverage[id.y*region.destination.z+x]);}
  }
  textureStore(packed,id.xy,values);
}
