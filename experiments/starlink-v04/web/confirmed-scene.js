
/* Starlink solar layer. Perspective & seeded dust adapted from Astra for Work's viewer.
   XZ is the orbital plane. Semantic angles are measured counterclockwise from Earth.
   A damped radial spring animates a change of orbit; the task's target stays discrete. */
(() => {
  'use strict';
  const TAU = Math.PI * 2;
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  const rand = seed => () => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 4294967296);
  const makeCanvas = (w,h=w) => Object.assign(document.createElement('canvas'), {width:w,height:h});
  const rgba = (rgb,a) => 'rgba('+rgb+','+a+')';
  const planar = (r, a, y=0) => ({x:r*Math.cos(a), y, z:-r*Math.sin(a)});
  const sum = (a,b) => ({x:a.x+b.x,y:a.y+b.y,z:a.z+b.z});
  // Display offsets distinguish tasks sharing a semantic orbit/category. They
  // never rewrite the confirmed orbit or category angle used by the model.
  const displayRadius = d => Number.isFinite(d.displayRadius) && d.displayRadius > 0 ? d.displayRadius : d.orbit;
  const displayAngle = d => Number.isFinite(d.displayAngle) ? d.displayAngle : d.angle;
  const GOLD='245,179,99', BLUE='157,207,226', MINT='120,222,195';
  function makeSphere(kind) {
    const size = 128, c = makeCanvas(size), ctx = c.getContext('2d');
    const img = ctx.createImageData(size,size), data=img.data, normals=[], random=rand(1021);
    // The Earth albedo map uses coarse geographic silhouettes, layered with cloud bands.
    const tw=360, th=180, texture=makeCanvas(tw,th), tex=texture.getContext('2d');
    tex.fillStyle='#164c63'; tex.fillRect(0,0,tw,th);
    const land = [
      [[-167,66],[-150,72],[-133,70],[-113,74],[-95,69],[-82,77],[-63,70],[-63,60],[-80,52],[-55,52],[-60,46],[-72,42],[-81,30],[-82,25],[-91,30],[-97,26],[-96,18],[-84,11],[-77,8],[-83,9],[-107,22],[-115,30],[-125,40],[-126,50],[-140,59],[-158,55]],
      [[-82,11],[-70,12],[-62,9],[-49,1],[-35,-5],[-41,-22],[-54,-32],[-66,-54],[-73,-52],[-76,-31],[-81,-10]],
      [[-52,60],[-61,67],[-67,77],[-46,83],[-23,80],[-20,70],[-40,60]],
      [[-10,36],[-10,44],[-3,48],[4,51],[8,55],[5,59],[15,69],[29,71],[28,61],[40,66],[69,74],[103,75],[119,72],[149,72],[178,64],[177,54],[157,52],[142,45],[136,36],[125,39],[121,31],[116,21],[107,16],[106,9],[99,9],[96,19],[91,22],[81,7],[74,14],[69,24],[60,26],[57,21],[48,14],[43,12],[35,28],[29,31],[24,36],[20,39],[14,37],[10,44],[5,43],[-2,36]],
      [[-18,15],[-15,28],[-5,35],[11,37],[22,31],[32,31],[35,23],[43,12],[51,12],[50,3],[43,-9],[39,-19],[32,-31],[20,-35],[13,-22],[11,-13],[12,0],[5,5],[-5,5],[-15,10]],
      [[112,-22],[115,-13],[128,-14],[137,-12],[141,-16],[145,-14],[153,-27],[150,-37],[142,-39],[131,-32],[119,-35],[114,-31]],
      [[46,-14],[50,-12],[48,-24],[44,-24]],[[130,32],[136,35],[139,39],[142,44],[144,43],[141,36],[134,32]],
      [[96,5],[107,-6],[105,-7],[98,0]],[[108,-2],[116,6],[119,3],[118,-4],[112,-5]],[[136,-3],[151,-6],[150,-10],[141,-9]],
      [[-11,51],[-6,56],[-5,59],[0,54],[-1,50]],[[-25,64],[-18,67],[-13,65],[-18,63]],
      [[165,-45],[169,-40],[174,-37],[177,-38],[173,-44],[167,-47]],[[0,-76],[40,-70],[76,-66],[106,-66],[145,-69],[180,-75],[180,-90],[-180,-90],[-180,-75],[-123,-72],[-87,-75],[-63,-63],[-58,-72],[-26,-77]]];
    if(kind==='earth') {
      tex.fillStyle='#779787';
      land.forEach(poly=>{tex.beginPath();poly.forEach(([a,b],i)=>i?tex.lineTo(a+180,90-b):tex.moveTo(a+180,90-b));tex.closePath();tex.fill();});
    }
    const texPixels=tex.getImageData(0,0,tw,th).data, grain=new Float32Array(tw*th);
    for(let i=0;i<grain.length;i++)grain[i]=random();
    for(let y=0;y<size;y++)for(let x=0;x<size;x++){
      const nx=(x+.5-size/2)/(size/2-1), ny=(size/2-y-.5)/(size/2-1), a=1-nx*nx-ny*ny;
      if(a<=0)continue;
      const nz=Math.sqrt(a), i=4*(x+y*size);
      normals.push({nx,ny,nz,i,u: Math.atan2(nx,nz)/TAU+.5,v:.5-Math.asin(ny)/Math.PI});
      if(kind==='sun') {
        const cell=(Math.sin(nx*89+Math.cos(ny*71)*2.2)*Math.sin(ny*87+Math.sin(nx*63)*2)+1)*.5;
        const flux=.42*random()+.41*cell+.17*Math.cos(nx*8+ny*10);
        data[i]=249+6*nz;data[i+1]=123+63*nz+39*flux;data[i+2]=52+38*nz+39*flux;
      } else if(kind==='moon'){
        const light=Math.max(0,nx*-.60+ny*.3+nz*.62), n=(random()-.5)*.24,shade=.23+.71*light+n;
        data[i]=135*shade;data[i+1]=156*shade;data[i+2]=166*shade;
      }
      data[i+3]=Math.min(255,Math.sqrt(a)*1600);
    }
    if(kind!=='earth'){ctx.putImageData(img,0,0);return {c};}
    function render(spin,lx,ly,lz){
      for(const {nx,ny,nz,i,u,v} of normals){
        const tx=((Math.floor((u+spin)*tw)%tw)+tw)%tw, ty=Math.min(th-1,Math.floor(v*th));
        const j=tx+ty*tw,k=j*4, noise=grain[j], landPixel=texPixels[k]>62;
        const ridge=Math.sin(tx*.052+Math.cos(ty*.095)*2.8+Math.sin(ty*.17+tx*.08))*.45+
          Math.sin(tx*.13+ty*.24+Math.sin(tx*.1))*.22+noise*.29;
        const cloud=clamp((ridge-.39)*2.45,0,.86), light=Math.max(0,nx*lx+ny*ly+nz*lz);
        const day=.26+.78*Math.pow(light,.75), rim=Math.pow(1-nz,2.8)*(.36+light*.64);
        for(let channel=0;channel<3;channel++){
          const base=texPixels[k+channel]*(.79+.22*noise+(landPixel?.05:0));
          const white=[202,225,219][channel], sky=[62,170,222][channel];
          data[i+channel]=(base*(1-cloud)+white*cloud)*day+rim*sky*.82;
        }
      }
      ctx.putImageData(img,0,0);
    }
    return {c,render};
  }
  window.createOrbitScene = function createOrbitScene(canvas, {onPick=()=>{}}={}) {
    const ctx=canvas.getContext('2d',{alpha:false});
    if(!ctx) throw new Error('浏览器未能启动星图画布');
    const random=rand(733);
    const stars=Array.from({length:650},()=>({x:random(),y:random(),z:random(),r:.42+random()**3.8*1.22,a:.29+random()**1.8*.65,phase:random()*TAU,c:random()<.18?'227,196,160':'185,203,224'}));
    const belt=Array.from({length:340},()=>({a:random()*TAU,r:6.75+(random()+random()+random()-1.5)*.54,h:(random()-.5)*.14,v:.0018+random()*.0014,o:.12+random()*.32,s:.35+random()*.58}));
    // Faint gas streams are visual solar wind, independent of the task and scoring arrays.
    const streams=Array.from({length:9},(_,k)=>({a:k*TAU/9+(random()-.5)*.25,
      phase:random()*TAU, speed:.026+random()*.019, tilt:(random()-.5)*.75, reach:4.0+random()*3.1,
      grains:Array.from({length:26},()=>({u:random(),w:(random()-.5)*.24,h:(random()-.5)*.28,glint:random()}))}));
    const corona=Array.from({length:95},()=>({a:random()*TAU,r:random(),v:.12+random()*.5,p:random()*TAU}));
    const sphere={sun:makeSphere('sun'),earth:makeSphere('earth'),moon:makeSphere('moon')};
    const starts={yaw:-.18,elev:.53,zoom:1}, camera={...starts};
    const sectorAngles = [0, 30, 90, 180, 225, 270, 330];
    const listeners=[], pointers=new Map(), nodes=new Map();
    const motion=window.matchMedia('(prefers-reduced-motion: reduce)');
    let w=0,h=0,dpr=1,t=0,last=0,frame=0,paused=motion.matches,visible=true,dead=false,top=false,selected=null;
    let picked=[],labelHits=[],angle=.14,scanId=null,scanAge=2,earthPaint=-999,earthLight=[0,0,0],dirty=true,eqPhase=0;
    let hitCycle=null, dragDist=0, multiGesture=false;
    let business={score:null,angle:Math.PI,distance:1.15};
    const listen=(el,k,fn,opts)=>{el.addEventListener(k,fn,opts);listeners.push(()=>el.removeEventListener(k,fn,opts));};
    canvas.style.touchAction='none';canvas.style.cursor='grab';
    if(!canvas.hasAttribute('tabindex'))canvas.tabIndex=0;
    function resize(){
      const rect=canvas.getBoundingClientRect();
      w=rect.width;h=rect.height;
      if(w<1||h<1)return;
      dpr=Math.min(window.devicePixelRatio||1,2);
      canvas.width=Math.round(w*dpr);canvas.height=Math.round(h*dpr);requestDraw();
    }
    function requestDraw(){dirty=true;if(!frame&&!dead&&visible&&!document.hidden)frame=requestAnimationFrame(draw);}
    const resizeObserver=typeof ResizeObserver==='function'?new ResizeObserver(resize):null;resizeObserver?.observe(canvas);
    const intersection=typeof IntersectionObserver==='function'?new IntersectionObserver(entries=>{visible=entries[0].isIntersecting;if(visible){last=0;requestDraw();}else if(frame){cancelAnimationFrame(frame);frame=0;}}):null;intersection?.observe(canvas);
    listen(window,'resize',resize);
    listen(document,'visibilitychange',()=>{if(document.hidden){cancelAnimationFrame(frame);frame=0;}else{last=0;requestDraw();}});
    function projectFactory(){
      const yaw=camera.yaw+(top?angle:0), cs=Math.cos(yaw),sn=Math.sin(yaw),cn=Math.cos(camera.elev),se=Math.sin(camera.elev);
      const desired=Math.min(w*.443, h*(top?.40:.54)/Math.max(.60,Math.abs(Math.sin(camera.elev))))/8;
      const centerScale=desired*camera.zoom, distance=38, focal=distance*centerScale;
      return v=>{
        const x=v.x*cs-v.z*sn,z=v.x*sn+v.z*cs,depth=z*cn+v.y*se;
        const scale=focal/(distance-depth);
        return {x:w*.5+x*scale, y:h*(top?.50:.468)-(v.y*cn-z*se)*scale,z:depth,s:scale};
      };
    }
    function line(points,stroke,width=1,dash=null){
      ctx.strokeStyle=stroke;ctx.lineWidth=width;ctx.setLineDash(dash||[]);ctx.beginPath();
      points.forEach((p,i)=>i?ctx.lineTo(p.x,p.y):ctx.moveTo(p.x,p.y));ctx.stroke();
      if(dash)ctx.setLineDash([]);
    }
    function dot(x,y,r,fill){ctx.fillStyle=fill;ctx.beginPath();ctx.arc(x,y,r,0,TAU);ctx.fill();}
    function halo(x,y,r,rgb,stops) {
      const g=ctx.createRadialGradient(x,y,0,x,y,r);
      stops.forEach(([s,a])=>g.addColorStop(s,rgba(rgb,a)));
      ctx.fillStyle=g;ctx.fillRect(x-r,y-r,r*2,r*2);
    }
    function drawBackground(){
      ctx.fillStyle='#080e17';ctx.fillRect(0,0,w,h);
      const band=ctx.createLinearGradient(0,h*.10,w,h);
      band.addColorStop(0,'rgba(16,40,49,.28)');band.addColorStop(.55,'rgba(13,19,31,.02)');band.addColorStop(1,'rgba(15,28,45,.33)');
      ctx.fillStyle=band;ctx.fillRect(0,0,w,h);
      halo(w*.32,h*.46,Math.max(w,h)*.38,'48,94,118',[[0,.06],[.45,.038],[1,0]]);
      halo(w*.74,h*.59,Math.max(w,h)*.31,'42,96,91',[[0,.048],[.45,.025],[1,0]]);
      const n=Math.min(stars.length,Math.floor(w*h/680)+115);
      for(let i=0;i<n;i++){
        const s=stars[i], parallax=3+s.z*13;
        const x=(s.x*w+Math.sin(camera.yaw)*parallax+w)%w,y=(s.y*h+Math.sin(camera.elev)*parallax+h)%h;
        ctx.fillStyle=rgba(s.c,s.a*(.89+.11*Math.sin(t*.55+s.phase)));ctx.fillRect(x,y,s.r,s.r);
      }
    }
    function drawSun(p){
      const radius=clamp(p.s*.47,8,60),{x,y}=p;
      halo(x,y,radius*5.9,'239,132,51',[[0,.69],[.13,.51],[.25,.33],[.42,.17],[.72,.045],[1,0]]);
      halo(x,y,radius*2.15,'255,195,102',[[0,.88],[.39,.72],[.48,.41],[.65,.11],[1,0]]);
      ctx.save();ctx.translate(x,y);
      ctx.strokeStyle='rgba(255,192,111,.27)';ctx.lineWidth=.8;
      for(let j=0;j<5;j++){
        const start=.75+j*1.28+t*.011;
        ctx.beginPath();
        for(let i=0;i<=22;i++){
          const k=i/22, a=start+k*.32, r=radius*(.982+Math.sin(k*Math.PI)*(.08+.11*Math.pow(Math.sin(j*3.1+.4*t),2)));
          const xx=Math.cos(a)*r,yy=Math.sin(a)*r;i?ctx.lineTo(xx,yy):ctx.moveTo(xx,yy);
        }ctx.stroke();
      }
      for(const s of corona){
        const u=(s.r+t*s.v*.13)%1, a=s.a+Math.sin(s.p+u*1.8)*.12, r=radius*(1.04+u*1.5);
        const light=.38*(1-u)*(1-u);
        dot(r*Math.cos(a),r*Math.sin(a),.28+.7*(1-u),rgba(GOLD,light));
      }
      ctx.drawImage(sphere.sun.c,-radius,-radius,radius*2,radius*2);
      ctx.restore();
    }
    function drawEarth(p,sun){
      const r=clamp(p.s*.265,5.2,33), dx=sun.x-p.x,dy=p.y-sun.y,dz=(sun.z-p.z)*p.s;
      const len=Math.hypot(dx,dy,dz)||1,l=[dx/len,dy/len,dz/len];
      if(Math.abs(t-earthPaint)>.18||l.some((v,i)=>Math.abs(v-earthLight[i])>.05)){
        sphere.earth.render(.015+t*.008,...l);earthPaint=t;earthLight=l;
      }
      halo(p.x,p.y,r*2.2,'87,183,221',[[0,.40],[.44,.23],[.51,.16],[.66,.052],[1,0]]);
      ctx.drawImage(sphere.earth.c,p.x-r,p.y-r,r*2,r*2);
    }
    function drawStation(p){
      ctx.save();ctx.translate(p.x,p.y);ctx.rotate(-.32);
      ctx.strokeStyle='#82b8bd';ctx.fillStyle='#142731';ctx.lineWidth=.95;
      ctx.fillRect(-7,-2,4,4);ctx.strokeRect(-7,-2,4,4);ctx.fillRect(3,-2,4,4);ctx.strokeRect(3,-2,4,4);
      ctx.beginPath();ctx.moveTo(0,-3.5);ctx.lineTo(2,0);ctx.lineTo(0,3.5);ctx.lineTo(-2,0);ctx.closePath();ctx.fillStyle='#e3e1cc';ctx.fill();
      ctx.restore();
    }
    function label(text,x,y,color,align='left'){
      ctx.font='11px ui-monospace, "PingFang SC", "Microsoft YaHei", sans-serif';ctx.textAlign=align;ctx.textBaseline='middle';
      ctx.lineWidth=3.5;ctx.lineJoin='round';ctx.strokeStyle='rgba(8,14,23,.93)';ctx.strokeText(text,x,y);ctx.fillStyle=color;ctx.fillText(text,x,y);
    }
    function draw(now){
      frame=0;if(dead||!visible||document.hidden||w<1||h<1)return;
      const dt=last?Math.min(.05,Math.max(0,(now-last)/1000)):0;last=now;
      dirty=false;
      if(!paused){t+=dt;eqPhase+=dt*.022;scanAge+=dt;}
      angle=.14+eqPhase;
      ctx.setTransform(dpr,0,0,dpr,0,0);drawBackground();
      const project=projectFactory(), sun=project({x:0,y:0,z:0}), earthWorld=planar(5.55,angle);
      const earth=project(earthWorld), moonPhase=business.angle;
      const moonAt=a=>sum(earthWorld,planar(business.distance,a+angle,0));
      const priority=[...nodes.values()].filter(n=>!n.data.lit).sort((a,b)=>a.data.orbit-b.data.orbit||String(a.data.id).localeCompare(String(b.data.id)))[0];
      const obsAngle=priority?angle+displayAngle(priority.data)*Math.PI/180:angle+2.10;
      const moon=project(moonAt(moonPhase)), obsWorld=planar(1.02,obsAngle,.49), obs=project(obsWorld);
      const sel=nodes.get(selected);
      // Eight concentric distances; ruler and links rotate with the Earth reference axis.
      const rings=Array.from({length:8},(_,i)=>i+1);
      for(const r of rings){
        const active=sel&&sel.data.orbit===r;
        const ps=[];for(let k=0;k<=112;k++)ps.push(project(planar(r,TAU*k/112)));
        line(ps,active?'rgba(128,207,189,.41)':r===8?'rgba(157,194,209,.31)':'rgba(129,163,180,.21)',active?1.18:.8);
      }
      for(const a of sectorAngles){
        const phi=angle+a*Math.PI/180;
        line([project(planar(.68,phi)),project(planar(8.02,phi))],a===0?'rgba(132,191,208,.35)':'rgba(130,166,183,.10)',.72,[2,5]);
      }
      for(let index=0;index<streams.length;index++){
        const emission=streams[index],c=index%3===0?GOLD:BLUE;
        const at=(u,wide=0,up=0)=>{
          const a=emission.a+angle+.60+u*1.14+.30*Math.sin(u*3.6-emission.phase)+wide*(.2+u);
          return project(planar(.56+emission.reach*u,a,.07+u*(emission.tilt+up)+.15*Math.sin(u*4+emission.phase)));
        };
        const trace=[];for(let j=0;j<=29;j++)trace.push(at(j/29));
        line(trace,rgba(c,index%3===0?.075:.042),.65);
        for(const particle of emission.grains){
          const u=(particle.u+t*emission.speed)%1,p=at(u,particle.w,particle.h);
          const alpha=(.13+.46*particle.glint)*Math.sin(Math.PI*u)**.55;
          dot(p.x,p.y,.30+.60*particle.glint,rgba(c,alpha));
        }
      }
      const tickA=angle+2.83;
      for(const r of [2,4,6,8]){
        const p=project(planar(r,tickA));
        if(!top&&w<480&&r!==8)continue;
        if(w>=480||r===8)label('R'+r,p.x-4,p.y-7,'#8198a5','right');
      }
      // A sparse, decorative belt gives the near side and the far side different apparent sizes.
      ctx.fillStyle='#aac8d0';
      for(const s of belt){
        const p=project(planar(s.r,s.a+t*s.v,s.h));ctx.globalAlpha=s.o;
        const n=clamp(s.s*(p.s/sun.s),.35,1.5);ctx.fillRect(p.x,p.y,n,n);
      }
      ctx.globalAlpha=1;
      const earthTrail=[];for(let i=0;i<=47;i++)earthTrail.push(project(planar(5.55,angle-.55+i*.55/47)));
      line(earthTrail,'rgba(114,196,219,.44)',1.08);
      const lunar=[];for(let i=0;i<=56;i++)lunar.push(project(moonAt(TAU*i/56)));
      line(lunar,'rgba(171,193,205,.35)',.75);
      const groups=new Map();
      for(const n of nodes.values()){
        const key=displayRadius(n.data)+'@'+displayAngle(n.data);if(!groups.has(key))groups.set(key,[]);groups.get(key).push(n);
      }
      const actors=[{p:sun,draw:()=>drawSun(sun)},{p:earth,draw:()=>drawEarth(earth,sun)},{p:moon,draw:()=>{
        const r=clamp(moon.s*.088,2.5,13);ctx.drawImage(sphere.moon.c,moon.x-r,moon.y-r,r*2,r*2);
        if(business.score!==null){ctx.save();ctx.beginPath();ctx.arc(moon.x,moon.y,r,0,TAU);ctx.clip();ctx.fillStyle='rgba(11,19,31,.82)';ctx.fillRect(moon.x-r,moon.y-r,2*r,2*r);ctx.fillStyle='#c4c9c6';const k=2*business.score-1;ctx.beginPath();ctx.arc(moon.x,moon.y,r,-Math.PI/2,Math.PI/2);for(let j=0;j<=40;j++){const a=Math.PI/2-j*Math.PI/40;ctx.lineTo(moon.x-k*r*Math.cos(a),moon.y+r*Math.sin(a));}ctx.closePath();ctx.fill();ctx.restore();}
      }},{p:obs,draw:()=>drawStation(obs)}];
      const hitlist=[], taskSpecs=[];
      for(const group of groups.values()){
        // Shared coordinates keep a single visible anchor; repeated picking cycles the IDs.
        let representative=group.find(n=>n.data.id===selected)||group[0], n=representative, d=n.data;
        for(const node of group){
          const target=displayRadius(node.data);
          if(paused||motion.matches){node.r=target;node.vr=0;}else{
            node.vr+=(target-node.r)*95*dt;node.vr*=Math.exp(-15*dt);node.r+=node.vr*dt;
            if(Math.abs(target-node.r)<.001&&Math.abs(node.vr)<.01){node.r=target;node.vr=0;}
          }
        }
        const world=planar(n.r,angle+displayAngle(d)*Math.PI/180), p=project(world);
        const chosen=group.some(a=>a.data.id===selected),litCount=group.filter(a=>a.data.lit).length;
        if(chosen){const trail=[];for(let k=0;k<=64;k++)trail.push(project(planar(n.r,angle+displayAngle(d)*Math.PI/180-.8+k*.8/64)));line(trail,rgba(MINT,.52),1.45);}
        const s=clamp(p.s*.092,3.25,6.2),rgb=d.lit?GOLD:BLUE;
        const z=p.z;
        actors.push({p,draw:()=>{
          if(d.lit)halo(p.x,p.y,s*5.2,GOLD,[[0,.79],[.16,.58],[.38,.22],[.66,.056],[1,0]]);
          if(chosen){
            ctx.strokeStyle=rgba(MINT,.92);ctx.lineWidth=1.1;
            for(let j=0;j<4;j++){const a=Math.PI/4+j*Math.PI/2;ctx.beginPath();ctx.arc(p.x,p.y,s+6.2,a,a+.57);ctx.stroke();}
          }
          dot(p.x,p.y,s,d.lit?'#f6b975':'#112431');
          if(d.lit){dot(p.x,p.y,s*.56,'#fff6d7');}
          else{ctx.beginPath();ctx.arc(p.x,p.y,s,0,TAU);ctx.strokeStyle='#98bacb';ctx.lineWidth=1.2;ctx.stroke();}
          if(litCount>0&&litCount<group.length){
            ctx.beginPath();ctx.arc(p.x,p.y,s+2.6,-Math.PI/2,-Math.PI/2+TAU*litCount/group.length);
            ctx.strokeStyle='#edb77d';ctx.lineWidth=1.3;ctx.stroke();
          }
          if(group.length>1){label('×'+group.length,p.x+s+7,p.y+s+7,'#b4c8d1');}
        }});
        hitlist.push({x:p.x,y:p.y,z,ids:group.map(a=>a.data.id)});
        taskSpecs.push({p,world,d,chosen,litCount,group});
      }
      // The observer's communication mesh is a rendering layer, not a set of work dependencies.
      // A raised receiver serves each occupied sector. Task anchors remain in the orbital plane.
      const sectorMap=new Map();
      for(const task of taskSpecs){
        const degrees=displayAngle(task.d);
        if(!sectorMap.has(degrees))sectorMap.set(degrees,{degrees,tasks:[]});
        sectorMap.get(degrees).tasks.push(task);
      }
      const receivers=[...sectorMap.values()].sort((a,b)=>a.degrees-b.degrees);
      for(const node of receivers){
        const a=node.degrees*Math.PI/180, outward=node.tasks.reduce((acc,v)=>acc+displayRadius(v.d),0)/node.tasks.length;
        const height=1.03+.47*(1+Math.cos(a*2.4-.7))+.08*Math.sin(t*.32+a);
        node.world=planar(2.24+.34*outward,angle+a+.16,height);
        node.screen=project(node.world);
        node.active=node.tasks.some(o=>o.chosen);
      }
      function beam(first,second,{color=BLUE,opacity=.38,weight=.9,bend=.06,phase=0,flow=.16,signal=.9}={}){
        const at=k=>{
          const s=Math.sin(k*Math.PI),wobble=Math.sin(t*.68+k*5.4+phase);
          const dx=second.x-first.x,dz=second.z-first.z,norm=Math.hypot(dx,dz)||1;
          return project({x:first.x+dx*k-dz/norm*s*bend*.40*wobble,
            y:first.y+(second.y-first.y)*k+s*bend*(1+.78*wobble),
            z:first.z+dz*k+dx/norm*s*bend*.40*wobble});
        };
        const path=[];for(let i=0;i<=13;i++)path.push(at(i/13));
        line(path,rgba(color,opacity*.22),weight+2.2);
        line(path,rgba(color,opacity),weight);
        for(let j=0;j<2;j++){
          const k=((phase*.167+t*flow+j*.53)%1+1)%1,point=at(k);
          const strength=signal*(.22+.72*Math.sin(k*Math.PI)**.65);
          const tail=[at(Math.max(0,k-.055)),at(Math.max(0,k-.024)),point];
          line(tail,rgba(color,strength*.65),weight+.45);
          dot(point.x,point.y,.80+(j?0:.45),rgba(color,strength));
        }
      }
      function relayMark(p,r,color,bright){
        actors.push({p,draw:()=>{
          halo(p.x,p.y,r*(bright?5:3.8),color,[[0,bright?.62:.39],[.20,.25],[.6,.045],[1,0]]);
          ctx.beginPath();ctx.moveTo(p.x,p.y-r);ctx.lineTo(p.x+r,p.y);ctx.lineTo(p.x,p.y+r);ctx.lineTo(p.x-r,p.y);ctx.closePath();
          ctx.fillStyle=rgba(color,bright?.87:.65);ctx.fill();
          dot(p.x,p.y,r*.31,'#dfefee');
        }});
      }
      // Triangular elevated antenna elements around the instrument.
      const arrayPhi=angle+t*.055;
      const antenna=[
        sum(obsWorld,planar(.49,arrayPhi+1.6,.63)),
        sum(obsWorld,planar(.64,arrayPhi+3.82,.26)),
        sum(obsWorld,planar(.45,arrayPhi+.18,.39))];
      for(let i=0;i<antenna.length;i++){
        const corner=antenna[i],next=antenna[(i+1)%antenna.length];
        beam(obsWorld,corner,{color:MINT,opacity:.45,weight:.68,bend:.028,phase:i,flow:.22,signal:.70});
        beam(corner,next,{color:BLUE,opacity:.61,weight:.81,bend:.018,phase:i+.4,flow:.19,signal:.66});
        relayMark(project(corner),1.85,MINT,false);
      }
      for(let j=0;j<receivers.length;j++){
        const r=receivers[j], color=r.active?MINT:BLUE, phase=r.degrees*.024+.37;
        const attach=antenna[(j+1)%antenna.length];
        beam(attach,r.world,{color,opacity:r.active?.69:.44,weight:r.active?1.03:.85,bend:.16,phase,flow:.12,signal:r.active?.98:.80});
        relayMark(r.screen,r.active?2.65:2.15,color,r.active);
        for(let n=0;n<r.tasks.length;n++){
          const task=r.tasks[n],taskColor=task.chosen?MINT:task.d.lit?GOLD:BLUE;
          beam(r.world,task.world,{color:taskColor,opacity:task.chosen?.73:.44,weight:task.chosen?1.08:.8,
            bend:.12,phase:phase+1.8+n*.59,flow:.20,signal:task.chosen?1:.68});
        }
        const next=receivers[(j+1)%receivers.length];
        if(receivers.length<3||(next.degrees-r.degrees+360)%360>127)continue;
        const a=r.screen,b=next.screen,v=project(attach);
        ctx.beginPath();ctx.moveTo(a.x,a.y);ctx.lineTo(b.x,b.y);ctx.lineTo(v.x,v.y);ctx.closePath();
        ctx.fillStyle=rgba(BLUE,(r.active||next.active) ? .023 : .013);ctx.fill();
        beam(r.world,next.world,{color:BLUE,opacity:.29,weight:.67,bend:.045,phase:phase+2,flow:.10,signal:.51});
      }
      // A user-triggered transfer gets a brighter signal than the background telemetry.
      const acquired=taskSpecs.find(s=>s.group.some(n=>n.data.id===scanId));
      const inTransit=acquired&&scanAge<1.6&&!motion.matches;
      const target=inTransit?acquired:null;
      if(target){
        const endpoint=target.world;
        const at=k=>{
          const x=obsWorld.x*(1-k)+endpoint.x*k,z=obsWorld.z*(1-k)+endpoint.z*k;
          return project({x,z,y:obsWorld.y*(1-k)+Math.sin(k*Math.PI)*(.28+Math.sqrt(displayRadius(target.d))*.19)});
        };
        const curve=[];for(let i=0;i<=36;i++)curve.push(at(i/36));
        line(curve,rgba(MINT,inTransit?.64:.27),inTransit?1.20:.85,inTransit?null:[2,4]);
        if(inTransit){
          const k=1-(1-clamp(scanAge/1.25,0,1))**2;
          for(let j=4;j>=0;j--){const p=at(clamp(k-j*.016,0,1));dot(p.x,p.y,2.6-j*.35,rgba(MINT,1-j*.16));}
          if(scanAge>1.1){const f=(scanAge-1.1)/.5;ctx.beginPath();ctx.arc(target.p.x,target.p.y,6+13*f,0,TAU);ctx.strokeStyle=rgba(MINT,1-f);ctx.lineWidth=1.1;ctx.stroke();}
        }
      }
      actors.sort((a,b)=>a.p.z-b.p.z).forEach(o=>o.draw());picked=hitlist;labelHits=[];
      // Resolve projection-label collisions at common conjunctions and on smaller viewports.
      const keepout=(p,r)=>({x:p.x-r,y:p.y-r,w:2*r,h:2*r});
      const boxes=[keepout(sun,Math.max(8,sun.s*.47)),keepout(earth,Math.max(5,earth.s*.265)),
        keepout(moon,Math.max(3,moon.s*.09)),keepout(obs,5),
        ...taskSpecs.map(o=>keepout(o.p,o.chosen?8:5))],tags=[];
      tags.push({text:'太阳',p:sun,color:'#eec994',off:Math.max(9,sun.s*.47)+8});
      tags.push({text:'地球',p:earth,color:'#a3d6e6',off:Math.max(6,earth.s*.265)+7});
      if(w>400)tags.push({text:'月球',p:moon,color:'#9eafba',off:Math.max(3,moon.s*.09)+6});
      if(w>365)tags.push({text:'观测器',p:obs,color:'#b4c9c5',off:10});
      ctx.font='11px ui-monospace, "PingFang SC", "Microsoft YaHei", sans-serif';
      function shortTaskLabel(d){
        // Projection owns the human-readable short name; this renderer does not
        // infer a task category, date, or assessment from its title.
        const raw=d.shortLabel || [d.dateLabel,d.label || d.id].filter(Boolean).join(' · ');
        const suffix=' · R'+Math.round(d.orbit), maxWidth=clamp(w*.38,112,218);
        let characters=Array.from(String(raw).replace(/\s+/g,' ').trim());
        const originalLength=characters.length;
        while(characters.length>1 && ctx.measureText(characters.join('')+(characters.length<originalLength?'…':'')+suffix).width>maxWidth)characters.pop();
        return characters.join('')+(characters.length<originalLength?'…':'')+suffix;
      }
      // Reserve planet/instrument text first, then place every task label. A
      // short leader links displaced text back to its distinct displayed node.
      for(const spec of [...taskSpecs].sort((a,b)=>Number(b.chosen)-Number(a.chosen)||a.p.y-b.p.y)){
        for(const item of spec.group){
          const chosen=item.data.id===selected;
          tags.push({text:shortTaskLabel(item.data),p:spec.p,color:chosen?'#a9ecd4':item.data.lit?'#e7bf91':'#bad1de',off:13,
            taskId:item.data.id,chosen});
        }
      }
      const overlaps=(box,b)=>box.x<b.x+b.w&&box.x+box.w>b.x&&box.y<b.y+b.h&&box.y+box.h>b.y;
      for(const tag of tags){
        const len=ctx.measureText(tag.text).width;
        const candidates=[[tag.off,-7,'left'],[tag.off,10,'left'],[-tag.off,-9,'right'],[-tag.off,10,'right'],[0,tag.off+10,'center'],[0,-tag.off-9,'center']]
          .map(([xx,yy,align])=>({x:tag.p.x+xx,y:tag.p.y+yy,align}));
        if(tag.taskId!=null){
          // Nearby labels can fan out vertically before using the wider screen.
          for(const dy of [-30,30,-50,50,-72,72,-94,94]){
            candidates.push({x:tag.p.x+tag.off,y:tag.p.y+dy,align:'left'},
              {x:tag.p.x-tag.off,y:tag.p.y+dy,align:'right'});
          }
          // Deterministic collision-free fallback for tightly packed/mobile
          // views; nearest valid slot wins, so five labels stay individually usable.
          const slots=[];
          for(let yy=16;yy<h-18;yy+=22)for(const xx of [10,w*.5-len*.5,w-len-10]){
            slots.push({x:clamp(xx,8,Math.max(8,w-len-8)),y:yy,align:'left'});
          }
          slots.sort((a,b)=>Math.hypot(a.x+len/2-tag.p.x,a.y-tag.p.y)-Math.hypot(b.x+len/2-tag.p.x,b.y-tag.p.y));
          candidates.push(...slots);
        }
        for(const {x,y,align} of candidates){
          const left=align==='left'?x:align==='right'?x-len:x-len/2;
          const box={x:left-2,y:y-7,w:len+4,h:14};
          if(box.x<3||box.x+box.w>w-3||box.y<4||box.y+box.h>h-4)continue;
          if(boxes.some(b=>overlaps(box,b)))continue;
          if(tag.taskId!=null){
            const nearest={x:clamp(tag.p.x,box.x,box.x+box.w),y:clamp(tag.p.y,box.y,box.y+box.h)};
            line([tag.p,nearest],tag.chosen?'rgba(156,229,201,.69)':'rgba(149,186,202,.37)',tag.chosen?.85:.6);
            ctx.fillStyle='rgba(8,14,23,.86)';ctx.fillRect(box.x-2,box.y-2,box.w+4,box.h+4);
            labelHits.push({box:{x:box.x-3,y:box.y-4,w:box.w+6,h:box.h+8},id:tag.taskId});
          }
          label(tag.text,x,y,tag.color,align);boxes.push({x:box.x-2,y:box.y-3,w:box.w+4,h:box.h+6});break;
        }
      }
      if(!paused&&visible&&!document.hidden)frame=requestAnimationFrame(draw);
    }
    function pick(e){
      const box=canvas.getBoundingClientRect(),x=e.clientX-box.left,y=e.clientY-box.top;
      const textHit=[...labelHits].reverse().find(hit=>x>=hit.box.x&&x<=hit.box.x+hit.box.w&&y>=hit.box.y&&y<=hit.box.y+hit.box.h);
      if(textHit){hitCycle=null;onPick(textHit.id);return;}
      const hits=picked.map(o=>({...o,dist:Math.hypot(o.x-x,o.y-y)})).filter(o=>o.dist<(e.pointerType==='touch'?17:12)).sort((a,b)=>a.dist-b.dist||b.z-a.z);
      if(!hits.length)return;
      const ids=hits.filter(o=>o.dist<hits[0].dist+3).flatMap(o=>o.ids);
      const key=ids.join('|'),idx=hitCycle?.key===key?(hitCycle.idx+1)%ids.length:0;hitCycle={key,idx};
      onPick(ids[idx]);
    }
    function separation(){const [a,b]=pointers.values();return a&&b?Math.hypot(a.x-b.x,a.y-b.y):0;}
    function zoomBy(factor){if(Number.isFinite(factor)&&factor>0){camera.zoom=clamp(camera.zoom*factor,.55,2.7);requestDraw();}}
    function setView(view){
      top=view==='top';Object.assign(camera,top?{yaw:0,elev:Math.PI/2,zoom:1}:starts);requestDraw();
    }
    function manual(){if(top){camera.yaw+=angle;top=false;}}
    listen(canvas,'pointerdown',e=>{
      if(e.button!==0||pointers.size>=2)return;
      if(pointers.size===0){dragDist=0;multiGesture=false;}else{multiGesture=true;}
      pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});canvas.setPointerCapture?.(e.pointerId);canvas.style.cursor='grabbing';
    });
    listen(canvas,'pointermove',e=>{
      const old=pointers.get(e.pointerId);if(!old)return;
      const dx=e.clientX-old.x,dy=e.clientY-old.y,before=separation();
      pointers.set(e.pointerId,{x:e.clientX,y:e.clientY});dragDist+=Math.hypot(dx,dy);
      if(pointers.size===2){const after=separation();if(before&&after)zoomBy(after/before);}
      else if(dragDist>3){manual();camera.yaw+=dx*.006;camera.elev=clamp(camera.elev+dy*.006,-1.25,1.53);requestDraw();}
    });
    function release(e,canPick){
      if(!pointers.has(e.pointerId))return;
      if(canPick&&pointers.size===1&&dragDist<6&&!multiGesture)pick(e);
      pointers.delete(e.pointerId);if(!pointers.size)canvas.style.cursor='grab';
    }
    listen(canvas,'pointerup',e=>release(e,true));listen(canvas,'pointercancel',e=>release(e,false));listen(canvas,'lostpointercapture',e=>release(e,false));
    listen(canvas,'wheel',e=>{e.preventDefault();zoomBy(Math.exp(-clamp(e.deltaY,-200,200)*.0018));},{passive:false});
    listen(canvas,'keydown',e=>{
      if(e.key==='Home')setView('oblique');
      else if(e.key==='='||e.key==='+')zoomBy(1.17);
      else if(e.key==='-')zoomBy(1/1.17);
      else if(['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)){
        manual();if(e.key==='ArrowLeft')camera.yaw-=.10;if(e.key==='ArrowRight')camera.yaw+=.10;
        if(e.key==='ArrowUp')camera.elev=clamp(camera.elev+.08,-1.25,1.53);if(e.key==='ArrowDown')camera.elev=clamp(camera.elev-.08,-1.25,1.53);requestDraw();
      }else return;e.preventDefault();
    });
    function setPaused(value){paused=Boolean(value);last=0;requestDraw();}
    if(motion.addEventListener)listen(motion,'change',e=>setPaused(e.matches));
    function update({points=[],selectedId=null,businessPhase=null}={}){
      if(businessPhase) business=businessPhase;
      const ids=new Set();for(const point of points){
        if(point.id==null||!Number.isFinite(point.orbit)||!Number.isFinite(point.angle))continue;
        ids.add(point.id);let n=nodes.get(point.id);
        if(n)n.data=point;else nodes.set(point.id,{data:point,r:displayRadius(point),vr:0});
      }
      for(const id of nodes.keys())if(!ids.has(id))nodes.delete(id);
      selected=selectedId;requestDraw();
    }
    function observe(id){if(!nodes.has(id))return;scanId=id;scanAge=0;selected=id;requestDraw();}
    function destroy(){dead=true;cancelAnimationFrame(frame);resizeObserver?.disconnect();intersection?.disconnect();listeners.forEach(f=>f());}
    resize();
    return {update,setPaused,setView,zoomBy,observe,destroy};
  };
})();

