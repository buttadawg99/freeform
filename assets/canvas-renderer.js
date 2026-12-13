// Low-resolution depth-buffered rendering of the game's Three.js scene for Edge
// devices without WebGL 2. Physics, terrain generation and cameras stay in game.
(() => {
  'use strict';
  const red = new Uint8Array(new Uint32Array([1]).buffer)[0] ? 0 : 24;
  const rgb = red === 0 ?
    (r,g,b) => (255<<24) | (b<<16) | (g<<8) | r :
    (r,g,b) => (r<<24) | (g<<16) | (b<<8) | 255;
  const linear = x => Math.min(255, Math.sqrt(Math.max(0,x))*255);
  const sky = [189,217,239];

  class CanvasRenderer {
    constructor(T,{canvas,alpha}) {
      this.software=true;
      this.domElement=canvas;
      this.ctx=canvas.getContext('2d',{alpha:!!alpha});
      if(!this.ctx)throw Error('Canvas 2D could not start');
      this.main=canvas.id==='world';
      this.hd=this.main&&FF108Boot.sharp;
      if(this.hd)this.lightPass=new FF108Boot.LiteLight();
      this.sceneMatrix=new T.Matrix4();
      this.transform=new T.Matrix4();
      this.instance=new T.Matrix4();
      this.combined=new T.Matrix4();
      this.sphere=new T.Sphere();
      this.frustum=new T.Frustum();
      this.point=new T.Vector3();
      this.light=new T.Vector3(-.3,.89,.34);
      this.normal=new T.Matrix3();
      this.white=new T.Color(0xffffff);
      this.bg=new T.Color(0);
      this.opacity=alpha?0:1;
      this.shadowMap={enabled:false};
      this.capabilities={maxSamples:0,getMaxAnisotropy:()=>1};
      const render={calls:0,triangles:0};
      this.info={render,memory:{geometries:0,textures:0},programs:[],
        reset(){render.calls=0;render.triangles=0;}};
      this.ratio=1;
      this.coords=new Float32Array(0);
      this.clipped=new Float64Array(12);
      this.setSize(canvas.width,canvas.height,false);
    }
    getContext(){return this.ctx;}
    setClearColor(value,opacity=1){this.bg.set(value);this.opacity=opacity;}
    setPixelRatio(value){this.ratio=value;}
    setSize(w,h,style=true) {
      const scale=Math.min(this.ratio,Math.sqrt((this.hd?518400:156000)/Math.max(1,w*h)));
      const width=Math.max(1,Math.round(w*scale)),height=Math.max(1,Math.round(h*scale));
      this.scale=scale;
      if(style){this.domElement.style.width=w+'px';this.domElement.style.height=h+'px';}
      if(this.width===width&&this.height===height)return;
      this.width=this.domElement.width=width;
      this.height=this.domElement.height=height;
      this.image=this.ctx.createImageData(width,height);
      this.pixels=new Uint32Array(this.image.data.buffer);
      this.depth=new Float32Array(width*height);
      this.setViewport(0,0,w,h);
    }
    setViewport(x,y,w,h){
      this.halfW=w*this.scale*.5; this.halfH=h*this.scale*.5;
      this.cx=x*this.scale+this.halfW; this.cy=this.height-y*this.scale-this.halfH;
    }
    clear(){this.ctx.clearRect(0,0,this.width,this.height);}
    dispose(){this.pixels=this.depth=this.image=this.coords=null;}
    render(scene,camera,actor) {
      this.info.reset();
      this.depth.fill(0);
      if(this.hd){
        camera.updateWorldMatrix(true,false);
        this.lightPass.sky(this,camera);
      }else if(this.main){
        for(let y=0;y<this.height;y++){
          const t=Math.min(1,y/(.57*this.height));
          this.pixels.fill(rgb(80+109*t,150+67*t,215+24*t),y*this.width,(y+1)*this.width);
        }
      }else{
        const bg=scene.background?.isColor?scene.background:this.opacity?this.bg:null;
        this.pixels.fill(bg?rgb(linear(bg.r),linear(bg.g),linear(bg.b)):0);
      }
      scene.updateMatrixWorld();
      camera.updateWorldMatrix(true,false);
      this.sceneMatrix.multiplyMatrices(camera.projectionMatrix,camera.matrixWorldInverse);
      this.frustum.setFromProjectionMatrix(this.sceneMatrix);
      this.ortho=!!camera.isOrthographicCamera;
      this.near=Math.max(.05,camera.near);
      scene.traverseVisible(node=>{
        if(!node.isMesh||!node.layers.test(camera.layers))return;
        const geom=node.geometry;
        if(!geom?.attributes.position||!geom.drawRange.count)return;
        if(node.isInstancedMesh){
          for(let i=0;i<node.count;i++){
            node.getMatrixAt(i,this.instance);
            this.draw(node,this.combined.multiplyMatrices(node.matrixWorld,this.instance),camera,i);
          }
        }else this.draw(node,node.matrixWorld,camera,-1);
      });
      if(this.hd)this.lightPass.finish(this,camera,actor);
      this.ctx.putImageData(this.image,0,0);
    }
    draw(node,world,camera,instance) {
      const geo=node.geometry, pos=geo.attributes.position;
      if(node.frustumCulled&&!node.isSkinnedMesh){
        if(!geo.boundingSphere)geo.computeBoundingSphere();
        const sphere=this.sphere.copy(geo.boundingSphere).applyMatrix4(world);
        if(!this.frustum.intersectsSphere(sphere))return;
        if(this.main&&sphere.center.distanceTo(camera.position)-sphere.radius>155)return;
      }
      const m=this.transform.multiplyMatrices(this.sceneMatrix,world).elements;
      const idx=geo.index?.array;
      const start=geo.drawRange.start, end=Math.min(idx?idx.length:pos.count,start+geo.drawRange.count);
      if(end<=start)return;
      const count=pos.count;
      if(this.coords.length<count*3)this.coords=new Float32Array(Math.max(count*3,4096));
      const p=this.coords, v=this.point, raw=pos.array;
      const stride=pos.data?.stride||pos.itemSize, offset=pos.offset||0;
      const deform=node.isSkinnedMesh||node.morphTargetInfluences?.length;
      const last=idx?count:end;
      for(let i=idx?0:start; i<last; i++){
        const k=i*stride+offset;
        let x=raw[k], y=raw[k+1], z=raw[k+2];
        if(deform){node.getVertexPosition(i,v);x=v.x;y=v.y;z=v.z;}
        const j=i*3;
        p[j]=m[0]*x+m[4]*y+m[8]*z+m[12];
        p[j+1]=m[1]*x+m[5]*y+m[9]*z+m[13];
        p[j+2]=this.ortho?1:m[3]*x+m[7]*y+m[11]*z+m[15];
      }
      this.normal.getNormalMatrix(world);
      const materials=node.material;
      if(Array.isArray(materials)){
        for(const g of geo.groups)this.faces(geo,materials[g.materialIndex],Math.max(start,g.start),Math.min(end,g.start+g.count),instance,node);
      }else this.faces(geo,materials,start,end,instance,node);
    }
    faces(geo,mat,start,end,instance,node){
      if(!mat||!mat.visible||mat.opacity<.35||start>=end)return;
      // Shader-only shadows and particle billboards have no solid surface.
      if(mat.isShaderMaterial&&mat.transparent&&!mat.depthWrite)return;
      const p=this.coords, index=geo.index?.array, normal=geo.attributes.normal;
      const colors=mat.vertexColors&&geo.attributes.color;
      const uv=geo.attributes.uv,printMap=this.hd&&uv&&mat.map&&this.lightPass.map(mat.map);
      const base=mat.color||this.white, tint=instance>=0&&node.instanceColor;
      let r=base.r,g=base.g,b=base.b;
      if(tint){r*=tint.getX(instance);g*=tint.getY(instance);b*=tint.getZ(instance);}
      const l=this.light, n=this.normal.elements;
      const nx=l.x*n[0]+l.y*n[1]+l.z*n[2], ny=l.x*n[3]+l.y*n[4]+l.z*n[5], nz=l.x*n[6]+l.y*n[7]+l.z*n[8];
      this.info.render.calls++;
      for(let j=start;j+2<end;j+=3){
        const a=(index?index[j]:j)*3, d=(index?index[j+1]:j+1)*3, e=(index?index[j+2]:j+2)*3;
        const wa=p[a+2],wb=p[d+2],wc=p[e+2];
        if((wa<this.near&&wb<this.near&&wc<this.near)||(this.main&&wa>155&&wb>155&&wc>155))continue;
        const ax=p[a],ay=p[a+1],bx=p[d],by=p[d+1],cx=p[e],cy=p[e+1];
        if((ax < -wa&&bx < -wb&&cx < -wc)||(ax>wa&&bx>wb&&cx>wc)||
           (ay < -wa&&by < -wb&&cy < -wc)||(ay>wa&&by>wb&&cy>wc))continue;
        const i=a/3;
        let shade=1;
        if(normal&&!mat.isMeshBasicMaterial){
          const light=nx*normal.getX(i)+ny*normal.getY(i)+nz*normal.getZ(i);
          shade=.55+.59*Math.min(1,Math.max(0,light));
        }
        if(this.hd){
          const falloff=Math.max(0,Math.min(1,((wa+wb+wc)/3-18)/145));
          const light=shade*.91;
          const sample=(k)=>this.lightPass.color(r*light*(colors?colors.getX(k):1),g*light*(colors?colors.getY(k):1),b*light*(colors?colors.getZ(k):1),falloff);
          const color=sample(i);
          if(wa<this.near||wb<this.near||wc<this.near)this.clip(a,d,e,color);
          else if(printMap&&wa<75)this.lightPass.print(this,printMap,uv,a,d,e,color);
          else if(colors&&wa<55&&Math.abs((bx/wb-ax/wa)*(cy/wc-ay/wa)-(cx/wc-ax/wa)*(by/wb-ay/wa))>.00024){
            this.triangle(ax,ay,wa,bx,by,wb,cx,cy,wc,color,sample(d/3),sample(e/3));
          }else this.triangle(ax,ay,wa,bx,by,wb,cx,cy,wc,color);
          continue;
        }
        const fog=this.main?Math.max(0,Math.min(1,((wa+wb+wc)/3-32)/125)):0;
        const k=1-fog;
        const color=rgb(linear(r*shade*(colors?colors.getX(i):1))*k+fog*sky[0],
                        linear(g*shade*(colors?colors.getY(i):1))*k+fog*sky[1],
                        linear(b*shade*(colors?colors.getZ(i):1))*k+fog*sky[2]);
        if(wa<this.near||wb<this.near||wc<this.near)this.clip(a,d,e,color);
        else this.triangle(ax,ay,wa,bx,by,wb,cx,cy,wc,color);
      }
    }
    // Cut faces at the camera plane so nearby ramps and terrain stay solid.
    clip(a,b,c,color){
      const p=this.coords,out=this.clipped,near=this.near;
      let n=0,prev=c;
      for(let j=0;j<3;j++){
        const next=j===0?a:j===1?b:c;
        const w=p[prev+2],v=p[next+2];
        if((w>=near)!==(v>=near)){
          const t=(near-w)/(v-w);
          out[n++]=p[prev]+t*(p[next]-p[prev]);
          out[n++]=p[prev+1]+t*(p[next+1]-p[prev+1]);
          out[n++]=near;
        }
        if(v>=near){out[n++]=p[next];out[n++]=p[next+1];out[n++]=v;}
        prev=next;
      }
      for(let i=3;i+5<n;i+=3)this.triangle(out[0],out[1],out[2],out[i],out[i+1],out[i+2],out[i+3],out[i+4],out[i+5],color);
    }
    triangle(ax,ay,az,bx,by,bz,cx,cy,cz,color,colorB=color,colorC=color){
      az=1/az;bz=1/bz;cz=1/cz;
      ax=this.cx+ax*az*this.halfW;bx=this.cx+bx*bz*this.halfW;cx=this.cx+cx*cz*this.halfW;
      ay=this.cy-ay*az*this.halfH;by=this.cy-by*bz*this.halfH;cy=this.cy-cy*cz*this.halfH;
      if(ay>by){let t=ax;ax=bx;bx=t;t=ay;ay=by;by=t;t=az;az=bz;bz=t;t=color;color=colorB;colorB=t;}
      if(by>cy){let t=bx;bx=cx;cx=t;t=by;by=cy;cy=t;t=bz;bz=cz;cz=t;t=colorB;colorB=colorC;colorC=t;}
      if(ay>by){let t=ax;ax=bx;bx=t;t=ay;ay=by;by=t;t=az;az=bz;bz=t;t=color;color=colorB;colorB=t;}
      const area=(bx-ax)*(cy-ay)-(by-ay)*(cx-ax);
      if(Math.abs(area)<.075)return;
      const start=Math.max(0,Math.ceil(ay-.5)),end=Math.min(this.height,Math.ceil(cy-.5));
      const long=(cx-ax)/(cy-ay),top=(bx-ax)/(by-ay),bottom=(cx-bx)/(cy-by);
      const dzdx=((bz-az)*(cy-ay)-(cz-az)*(by-ay))/area, dzdy=(cz-az)/(cy-ay)-dzdx*long;
      const depth=this.depth,pixels=this.pixels,width=this.width;
      this.info.render.triangles++;
      // Interpolate the trail and snow vertex colors across larger faces.
      if(color!==colorB||color!==colorC){
        const r=color&255,g=color>>8&255,b=color>>16&255;
        const dr=(colorB&255)-r,dg=(colorB>>8&255)-g,db=(colorB>>16&255)-b;
        const er=(colorC&255)-r,eg=(colorC>>8&255)-g,eb=(colorC>>16&255)-b;
        const ux=(cy-ay)/area,uy=(ax-cx)/area,vx=(ay-by)/area,vy=(bx-ax)/area;
        const rx=ux*dr+vx*er,gx=ux*dg+vx*eg,blueX=ux*db+vx*eb;
        for(let y=start;y<end;y++){
          const dy=y+.5-ay;
          const x1=ax+dy*long,x2=y+.5<by?ax+dy*top:bx+(y+.5-by)*bottom;
          const left=Math.max(0,Math.ceil(Math.min(x1,x2)-.5)),right=Math.min(width,Math.ceil(Math.max(x1,x2)-.5));
          const dx=left+.5-ax,u=dy*uy+dx*ux,v=dy*vy+dx*vx;
          let cr=r+u*dr+v*er,cg=g+u*dg+v*eg,cb=b+u*db+v*eb,z=az+dy*dzdy+dx*dzdx;
          for(let i=y*width+left,stop=y*width+right;i<stop;i++,z+=dzdx,cr+=rx,cg+=gx,cb+=blueX){
            if(z>=depth[i]){depth[i]=z;pixels[i]=rgb(cr,cg,cb);}
          }
        }
        return;
      }
      for(let y=start;y<end;y++){
        const dy=y+.5-ay;
        const x1=ax+dy*long,x2=y+.5<by?ax+dy*top:bx+(y+.5-by)*bottom;
        const left=Math.max(0,Math.ceil(Math.min(x1,x2)-.5)),right=Math.min(width,Math.ceil(Math.max(x1,x2)-.5));
        let z=az+dy*dzdy+(left+.5-ax)*dzdx;
        for(let i=y*width+left,stop=y*width+right;i<stop;i++,z+=dzdx){
          if(z>=depth[i]){depth[i]=z;pixels[i]=color;}
        }
      }
    }
  }
  FF108Boot.CanvasRenderer=CanvasRenderer;
})();
