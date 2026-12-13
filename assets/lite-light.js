// Software lighting for the main Lite HD view. No WebGL or image downloads.
(()=>{
  'use strict';
  const pixel=(r,g,b)=>0xff000000|(b<<16)|(g<<8)|r;
  const clamp=t=>Math.max(0,Math.min(1,t));
  // Periodic noise for ground grain and the distant mountain silhouette.
  function hash(x,y){
    let n=Math.imul(x,1597334677)^Math.imul(y,3812015801);
    n=Math.imul(n^(n>>>16),2246822519);
    return ((n^(n>>>13))>>>0)/4294967296;
  }
  function noise(x,period,seed) {
    const i=Math.floor(x),t=x-i;
    return (1-t)*hash(i&(period-1),seed)+t*hash((i+1)&(period-1),seed);
  }
  class LiteLight {
    constructor(){
      this.maps=new WeakMap();
      this.grit=new Int8Array(65536);
      this.tone=new Uint8Array(2049);
      for(let i=0;i<=2048;i++){
        const c=Math.sqrt(i/1024);
        this.tone[i]=Math.min(250,255*(c<.76?c:.76+(c-.76)/(1+3.2*(c-.76))));
      }
      for(let z=0;z<256;z++)for(let x=0;x<256;x++){
        const h=hash(x,z);
        this.grit[x+(z<<8)]=(h-.5)*20+(hash(x>>1,z>>1)-.5)*9+(h>.98?12:0);
      }
      this.panorama=new Uint32Array(2048*256);
      for(let x=0;x<2048;x++){
        const a=x/2048;
        const ridge=k=>noise(a*16,16,k)*37+noise(a*64,64,k)*14+
          noise(a*128,128,k)*6+noise(a*512,512,k)*3;
        const peak=140-ridge(1),middle=166-ridge(4)*.69,near=180-ridge(7)*.46-hash(x,0)*6;
        const sun=Math.min(Math.abs(x-180),2048-Math.abs(x-180));
        for(let y=0;y<256;y++){
          const t=clamp((y-10)/130),glow=clamp(1-Math.sqrt(sun*sun+(y-62)**2)/105)**3;
          let r=42+157*t+135*glow,g=111+113*t+95*glow,b=194+49*t+48*glow;
          if(y>peak){
            const slope=(y-peak)*.45;
            const facet=noise((x+slope)/12,256,83);
            const snow=clamp((4+15*facet+5*noise(a*256,256,72)-(y-peak))*1.1);
            r=102+36*facet+70*snow;g=143+32*facet+52*snow;b=184+24*facet+33*snow;
          }
          if(y>middle){r=94;g=139;b=167;}
          if(y>near){r=75;g=125;b=138;}
          this.panorama[x+(y<<11)]=pixel(Math.min(255,r),Math.min(255,g),Math.min(255,b));
        }
      }
    }
    sky(view,camera){
      const m=camera.matrixWorld.elements;
      const yaw=Math.atan2(-m[8],-m[10])*1024/Math.PI;
      const lens=view.halfH*camera.projectionMatrix.elements[5];
      const horizon=view.cy-lens*m[9]/Math.max(.1,m[5]);
      const slope=m[1]/Math.max(.1,m[5]);
      const width=view.width,height=view.height,buffer=view.pixels;
      if(!this.columns||this.columns.length!==width)this.columns=new Int32Array(width);
      for(let x=0;x<width;x++)this.columns[x]=(yaw-Math.atan((x-view.cx)/lens)*1024/Math.PI)&2047;
      for(let y=0;y<height;y++){
        let row=157+(y-horizon+view.cx*slope)*326/lens;
        for(let x=0,i=y*width;x<width;x++,i++,row-=slope*326/lens){
          buffer[i]=this.panorama[this.columns[x]+(Math.max(0,Math.min(255,row))<<11)];
        }
      }
    }
    color(r,g,b,fog){
      const lut=this.tone;
      let R=lut[Math.min(2048,r*1024|0)]||0,G=lut[Math.min(2048,g*1024|0)]||0,B=lut[Math.min(2048,b*1024|0)]||0;
      // Cool the shaded slopes and keep snow highlights below clipping.
      if(G>R*1.16&&G>B*1.14){R*=.86;G*=.88;B=Math.min(250,B*1.14+9);}
      if(B>168&&R>168&&G>168){R*=.91;G*=.97;B=Math.min(255,B+14);}
      const t=fog*.92;
      return pixel(R+(163-R)*t,G+(193-G)*t,B+(217-B)*t);
    }
    // Only cache the small printed canvases already created by the game.
    map(texture){
      const img=texture?.image;
      if(!(img instanceof HTMLCanvasElement)||!img.width||!img.height)return null;
      const prev=this.maps.get(texture);
      if(prev&&prev.version===texture.version)return prev;
      const scale=Math.min(1,512/Math.max(img.width,img.height));
      const w=Math.max(1,Math.round(img.width*scale)),h=Math.max(1,Math.round(img.height*scale));
      const canvas=document.createElement('canvas');
      canvas.width=w;canvas.height=h;
      const ctx=canvas.getContext('2d',{willReadFrequently:true});
      if(!ctx)return null;
      ctx.drawImage(img,0,0,w,h);
      const data=ctx.getImageData(0,0,w,h).data;
      canvas.width=canvas.height=1;
      const record={data,w,h,flip:texture.flipY,version:texture.version};
      this.maps.set(texture,record);
      return record;
    }
    print(view,map,uv,ia,ib,ic,color){
      const p=view.coords,az=1/p[ia+2],bz=1/p[ib+2],cz=1/p[ic+2];
      const ax=view.cx+view.halfW*p[ia]*az,ay=view.cy-view.halfH*p[ia+1]*az;
      const bx=view.cx+view.halfW*p[ib]*bz,by=view.cy-view.halfH*p[ib+1]*bz;
      const cx=view.cx+view.halfW*p[ic]*cz,cy=view.cy-view.halfH*p[ic+1]*cz;
      const area=(bx-ax)*(cy-ay)-(by-ay)*(cx-ax);
      if(Math.abs(area)<.075)return;
      const left=Math.max(0,Math.ceil(Math.min(ax,bx,cx)-.5)),right=Math.min(view.width,Math.ceil(Math.max(ax,bx,cx)-.5));
      const top=Math.max(0,Math.ceil(Math.min(ay,by,cy)-.5)),bottom=Math.min(view.height,Math.ceil(Math.max(ay,by,cy)-.5));
      if(bottom<=top||right<=left)return;
      const au=uv.getX(ia/3)*az,av=uv.getY(ia/3)*az,bu=uv.getX(ib/3)*bz,bv=uv.getY(ib/3)*bz,cu=uv.getX(ic/3)*cz,cv=uv.getY(ic/3)*cz;
      const ux=(cy-ay)/area,uy=(ax-cx)/area,vx=(ay-by)/area,vy=(bx-ax)/area;
      const r=(color&255)/255,g=(color>>8&255)/255,b=(color>>16&255)/255;
      const {data,w,h,flip}=map;
      view.info.render.triangles++;
      for(let y=top;y<bottom;y++){
        let u=(left+.5-ax)*ux+(y+.5-ay)*uy,v=(left+.5-ax)*vx+(y+.5-ay)*vy;
        for(let x=left,i=y*view.width+x;x<right;x++,i++,u+=ux,v+=vx){
          const a=1-u-v;
          if(a<0||u<0||v<0)continue;
          const z=a*az+u*bz+v*cz;
          if(z<view.depth[i])continue;
          const tx=(a*au+u*bu+v*cu)/z,ty=(a*av+u*bv+v*cv)/z;
          const j=4*((clamp(tx)*(w-1)+.5|0)+w*(clamp(flip?1-ty:ty)*(h-1)+.5|0));
          if(data[j+3]<80)continue;
          view.depth[i]=z;
          view.pixels[i]=pixel(data[j]*r,data[j+1]*g,data[j+2]*b);
        }
      }
    }
    finish(view,camera,actor){
      const {pixels,depth,width,height,halfW,halfH,cx,cy}=view;
      const eye=camera.matrixWorld.elements;
      // Unproject inverse camera depth to anchor the surface detail in the world.
      const dir=camera.matrixWorld.elements,proj=camera.projectionMatrix.elements;
      const ax=dir[0]/(proj[0]*halfW),az=dir[2]/(proj[0]*halfW);
      const ay=dir[1]/(proj[0]*halfW);
      const shadow=actor&&!actor.air&&!actor.crashFrame;
      const sx=actor?.x??0,sz=actor?.z??0,sy=actor?.y??0;
      const tex=this.grit;
      for(let y=0;y<height;y++){
        const up=(cy-y-.5)/(proj[5]*halfH);
        let dx=dir[4]*up-dir[8]+(.5-cx)*ax;
        let dz=dir[6]*up-dir[10]+(.5-cx)*az;
        let dy=dir[5]*up-dir[9]+(.5-cx)*ay;
        for(let i=y*width,end=i+width;i<end;i++,dx+=ax,dz+=az,dy+=ay){
          const q=depth[i];
          if(q<.025)continue;
          const dist=1/q,wx=eye[12]+dist*dx,wz=eye[14]+dist*dz;
          const p=pixels[i],r=p&255,g=p>>8&255,b=p>>16&255;
          const fine=tex[((wx*34)&255)+(((wz*34)&255)<<8)];
          const coarse=tex[((wx*5)&255)+(((wz*5)&255)<<8)];
          let grain=(fine*.77+coarse*.54)*(1-dist*.025);
          if(b>r&&b>g)grain*=.37;
          let shade=1;
          if(shadow&&dist<18){
            const h=eye[13]+dy*dist-sy;
            if(h<.22&&h>-.65){
              const x=wx-sx-.19,z=wz-sz;
              const d=x*x*2.8+z*z*.48;
              if(d<1)shade-=.45*(1-d);
            }
          }
          pixels[i]=pixel(Math.max(0,Math.min(255,r*shade+grain)),
                          Math.max(0,Math.min(255,g*shade+grain)),
                          Math.max(0,Math.min(255,b*shade+grain)));
        }
      }
    }
  }
  FF108Boot.LiteLight=LiteLight;
})();
