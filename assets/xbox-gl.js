// Opt-in WebGL 1 path. One forward lighting shader, no shadow or post targets.
(()=>{
'use strict';
const vertex=[
 'attribute vec3 position, normal, color;',
 'attribute vec2 uv;',
 'uniform mat4 mvp;',
 'uniform mat3 normals;',
 'uniform vec3 tint;',
 'varying vec3 lit;',
 'varying vec2 ground;',
 'varying vec2 texcoord;',
 'varying float haze;',
 'void main(){',
 '  gl_Position=mvp*vec4(position,1.);',
 '  vec3 n=normalize(normals*normal);',
 '  float sun=max(dot(n,vec3(-.36,.86,.36)),0.);',
 '  lit=tint*color*(vec3(.41,.46,.55)+.14*n.y+sun*vec3(.85,.79,.66));',
 '  haze=smoothstep(42.,295.,gl_Position.w);',
 '  texcoord=uv;',
 '  ground=position.xz;',
 '}'
].join('\n');
const fragment=[
 'precision mediump float;',
 'varying vec3 lit;',
 'varying vec2 ground;',
 'varying vec2 texcoord;',
 'varying float haze;',
 'uniform sampler2D albedo;',
 'uniform float opacity;',
 'void main(){',
 '  vec4 tex=texture2D(albedo,texcoord);',
 '  if(tex.a<.25)discard;',
 '  vec3 c=sqrt(max(lit,vec3(0.)))*tex.rgb;',
 '  vec2 q=mod(ground,64.);',
 '  float grain=sin(q.x*4.1+sin(q.y*2.5))*cos(q.y*3.1+q.x);',
 '  c*=1.+grain*.035*(1.-smoothstep(15.,40.,gl_FragCoord.w>0.?1./gl_FragCoord.w:40.));',
 '  vec3 highlights=max(c-.74,vec3(0.));',
 '  c=min(c,vec3(.74))+highlights/(1.+3.6*highlights);',
 '  gl_FragColor=vec4(mix(c,vec3(.69,.83,.96),haze),tex.a*opacity);',
 '}'
].join('\n');
class ConsoleRenderer {
 constructor(T,{canvas,alpha,context}){
  this.compat=true;
  this.domElement=canvas;
  this.main=canvas.id==='world';
  this.gl=context||canvas.getContext('webgl',{alpha:!!alpha,antialias:false,stencil:false});
  if(!this.gl)throw Error('X1 • WebGL 1 context unavailable');
  this.scale=1;
  this.clearColor=new T.Color(0);
  this.alpha=alpha?0:1;
  this.vp=new T.Matrix4();
  this.mvp=new T.Matrix4();
  this.normalMatrix=new T.Matrix3();
  this.instance=new T.Matrix4();
  this.vector=new T.Vector3();
  this.frustum=new T.Frustum();
  this.sphere=new T.Sphere();
  this.shadowMap={};
  this.resources=new Map();
  this.frame=0;
  this.capabilities={maxSamples:0,getMaxAnisotropy:()=>1,maxTextureSize:this.gl.getParameter(this.gl.MAX_TEXTURE_SIZE)};
  const render={calls:0,triangles:0};
  this.info={render,programs:[],memory:{textures:0,geometries:0},reset(){render.calls=render.triangles=0;}};
  this.resetState();
 }
 resetState(){
  const gl=this.gl;
  this.resources.clear();
  this.uint=FF108Boot.api==='webgl2'||gl.getExtension('OES_element_index_uint');
  const program=this.program=gl.createProgram();
  for(const [type,source] of [[gl.VERTEX_SHADER,vertex],[gl.FRAGMENT_SHADER,fragment]]){
   const shader=gl.createShader(type);
   gl.shaderSource(shader,source);gl.compileShader(shader);
   if(!gl.getShaderParameter(shader,gl.COMPILE_STATUS))throw Error('X2 • WebGL shader failed '+gl.getShaderInfoLog(shader));
   gl.attachShader(program,shader);gl.deleteShader(shader);
  }
  gl.linkProgram(program);
  if(!gl.getProgramParameter(program,gl.LINK_STATUS))throw Error('X3 • WebGL program failed '+gl.getProgramInfoLog(program));
  gl.useProgram(program);
  this.info.programs=[program];
  for(const key of ['position','normal','color','uv'])this[key]=gl.getAttribLocation(program,key);
  for(const key of ['mvp','normals','tint','opacity'])this[key+'Loc']=gl.getUniformLocation(program,key);
  this.white=gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D,this.white);
  gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,1,1,0,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array([255,255,255,255]));
  gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
  gl.enable(gl.DEPTH_TEST);gl.depthFunc(gl.LEQUAL);
  gl.blendFunc(gl.SRC_ALPHA,gl.ONE_MINUS_SRC_ALPHA);
 }
 getContext(){return this.gl;}
 setPixelRatio(r){this.scale=Math.min(1,r);}
 setClearColor(c,a=1){this.clearColor.set(c);this.alpha=a;}
 setSize(w,h,style=true){
  const c=this.domElement;
  const x=Math.round(w*this.scale),y=Math.round(h*this.scale);
  if(c.width!==x)c.width=x;
  if(c.height!==y)c.height=y;
  if(style){c.style.width=w+'px';c.style.height=h+'px';}
  this.setViewport(0,0,w,h);
 }
 setViewport(x,y,w,h){const r=this.scale;this.gl.viewport(x*r,y*r,w*r,h*r);}
 clear(){
  const gl=this.gl,c=this.clearColor;
  if(this.main)gl.clearColor(.69,.83,.96,1);
  else gl.clearColor(c.r,c.g,c.b,this.alpha);
  gl.depthMask(true);gl.clear(gl.COLOR_BUFFER_BIT|gl.DEPTH_BUFFER_BIT);
 }
 release(key,item){
  if(item.texture)this.gl.deleteTexture(item.texture);
  if(item.buffer)this.gl.deleteBuffer(item.buffer);
  this.resources.delete(key);
 }
 buffer(attr,target){
  const gl=this.gl,base=attr.data||attr;
  let rec=this.resources.get(base);
  if(!rec){rec={buffer:gl.createBuffer()};this.resources.set(base,rec);}
  rec.last=this.frame;
  gl.bindBuffer(target,rec.buffer);
  if(rec.version!==base.version||rec.array!==base.array){
   let arr=base.array;
   if(arr instanceof Uint32Array&&!this.uint&&target===gl.ELEMENT_ARRAY_BUFFER){
    if(arr.some(i=>i>65535))throw Error('X4 • WebGL needs 32-bit indices for this map');
    arr=new Uint16Array(arr);
   }
   rec.array=base.array;rec.version=base.version;
   rec.type=arr instanceof Uint32Array?gl.UNSIGNED_INT:arr instanceof Uint16Array?gl.UNSIGNED_SHORT:
    arr instanceof Int16Array?gl.SHORT:arr instanceof Uint8Array?gl.UNSIGNED_BYTE:arr instanceof Int8Array?gl.BYTE:gl.FLOAT;
   rec.bytes=arr.BYTES_PER_ELEMENT;
   gl.bufferData(target,arr,base.usage===gl.DYNAMIC_DRAW?gl.DYNAMIC_DRAW:gl.STATIC_DRAW);
  }
  return rec;
 }
 bind(loc,attr,size){
  const gl=this.gl;
  if(!attr){
   gl.disableVertexAttribArray(loc);
   if(loc===this.normal)gl.vertexAttrib3f(loc,0,1,0);
   else gl.vertexAttrib3f(loc,1,1,1);
   return;
  }
  const rec=this.buffer(attr,gl.ARRAY_BUFFER);
  gl.enableVertexAttribArray(loc);
  gl.vertexAttribPointer(loc,size,rec.type,!!attr.normalized,(attr.data?.stride||attr.itemSize)*rec.bytes,(attr.offset||0)*rec.bytes);
 }
 texture(map){
  const gl=this.gl,img=map?.image;
  if(!img?.width||!img.height||img.data||img.width>this.capabilities.maxTextureSize||img.height>this.capabilities.maxTextureSize)return this.white;
  let rec=this.resources.get(map);
  if(!rec){rec={texture:gl.createTexture()};this.resources.set(map,rec);}
  rec.last=this.frame;
  if(rec.version!==map.version){
   rec.version=map.version;
   gl.bindTexture(gl.TEXTURE_2D,rec.texture);
   gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL,!!map.flipY);
   gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
   gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);
   gl.texParameteri(gl.TEXTURE_2D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
   try{gl.texImage2D(gl.TEXTURE_2D,0,gl.RGBA,gl.RGBA,gl.UNSIGNED_BYTE,img);}
   catch{rec.failed=true;}
  }
  return rec.failed?this.white:rec.texture;
 }
 render(scene,camera){
  const gl=this.gl;
  if(gl.isContextLost())return;
  this.frame++;this.info.reset();this.clear();
  scene.updateMatrixWorld();camera.updateWorldMatrix(true,false);
  this.vp.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
  this.frustum.setFromProjectionMatrix(this.vp);
  scene.traverseVisible(node=>{
   if(!node.isMesh||!node.geometry?.attributes.position||!node.layers.test(camera.layers))return;
   if(node.isInstancedMesh){
    for(let i=0;i<node.count;i++){
     node.getMatrixAt(i,this.instance);this.instance.premultiply(node.matrixWorld);
     this.draw(node,this.instance,i,camera);
    }
   }else this.draw(node,node.matrixWorld,-1,camera);
  });
  if(this.frame%30===0){
   let textures=0;
   for(const [key,rec] of this.resources){
    if(this.frame-rec.last>60)this.release(key,rec);
    else if(rec.texture)textures++;
   }
   this.info.memory={textures,geometries:this.resources.size-textures};
  }
 }
 draw(node,world,instance,camera){
  const gl=this.gl,geo=node.geometry,attrs=geo.attributes;
  if(!geo.drawRange.count)return;
  if(node.frustumCulled&&!node.isSkinnedMesh){
   if(!geo.boundingSphere)geo.computeBoundingSphere();
   this.sphere.copy(geo.boundingSphere).applyMatrix4(world);
   if(!this.frustum.intersectsSphere(this.sphere))return;
   if(this.main&&this.sphere.center.distanceTo(camera.position)-this.sphere.radius>300)return;
  }
  gl.uniformMatrix4fv(this.mvpLoc,false,this.mvp.multiplyMatrices(this.vp,world).elements);
  gl.uniformMatrix3fv(this.normalsLoc,false,this.normalMatrix.getNormalMatrix(world).elements);
  let pos=attrs.position;
  if(node.isSkinnedMesh||node.morphTargetInfluences?.length){
   if(node._ffPose?.count!==pos.count)node._ffPose={count:pos.count,itemSize:3,array:new Float32Array(pos.count*3),version:0,usage:gl.DYNAMIC_DRAW};
   pos=node._ffPose;pos.version++;
   for(let i=0;i<pos.count;i++)node.getVertexPosition(i,this.vector).toArray(pos.array,i*3);
  }
  this.bind(this.position,pos,3);this.bind(this.normal,attrs.normal,3);
  this.bind(this.uv,attrs.uv,2);
  const idx=geo.index&&this.buffer(geo.index,gl.ELEMENT_ARRAY_BUFFER);
  const start=geo.drawRange.start,end=Math.min(start+geo.drawRange.count,geo.index?.count??pos.count);
  const group=(mat,from,to)=>{
   if(!mat?.visible||mat.opacity<.05||to<=from||(mat.isShaderMaterial&&mat.transparent&&!mat.depthWrite))return;
   this.bind(this.color,mat.vertexColors&&attrs.color,3);
   const c=mat.color,ic=instance>=0?node.instanceColor:null;
   gl.uniform3f(this.tintLoc,(c?.r??1)*(ic?.getX(instance)??1),(c?.g??1)*(ic?.getY(instance)??1),(c?.b??1)*(ic?.getZ(instance)??1));
   gl.uniform1f(this.opacityLoc,mat.opacity??1);
   gl.bindTexture(gl.TEXTURE_2D,this.texture(attrs.uv&&mat.map));
   gl.depthMask(mat.depthWrite!==false);
   if(mat.transparent)gl.enable(gl.BLEND);else gl.disable(gl.BLEND);
   if(idx)gl.drawElements(gl.TRIANGLES,to-from,idx.type,from*idx.bytes);
   else gl.drawArrays(gl.TRIANGLES,from,to-from);
   this.info.render.calls++;this.info.render.triangles+=(to-from)/3;
  };
  if(Array.isArray(node.material)){
   for(const g of geo.groups)group(node.material[g.materialIndex],Math.max(start,g.start),Math.min(end,g.start+g.count));
  }else group(node.material,start,end);
 }
 releaseScene(){
  for(const [key,rec] of this.resources)this.release(key,rec);
  this.gl.flush();
 }
 dispose(){
  this.releaseScene();
  this.gl.deleteTexture(this.white);this.gl.deleteProgram(this.program);
 }
}
FF108Boot.ConsoleRenderer=ConsoleRenderer;
})();
