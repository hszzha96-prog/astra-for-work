(function(root){
  'use strict';
  const angles={job:0,jd:30,evidence:330,study:90,creative:180,life:270,tools:225};
  function projection(task){
    if(!task||typeof task.id!=='string'||!task.id.trim())return null;
    const a=task.visualAssessment;
    if(!a||a.stale||a.sourceAvailable===false||task.deletedAt||task.status==='deleted'||task.presentInLatestSnapshot===false)return null;
    if(a.purpose!=='operational_current'||typeof a.confirmedAt!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/.test(a.confirmedAt)||!Number.isFinite(Date.parse(a.confirmedAt)))return null;
    if(new Date(a.confirmedAt).toISOString().slice(0,19)!==a.confirmedAt.slice(0,19))return null;
    if(!Object.hasOwn(angles,a.sector)||![a.u,a.i,a.b].every(Number.isInteger)||a.u<0||a.u>3||a.i<0||a.i>3||a.b<0||a.b>1)return null;
    const orbitA=8-(2*a.u+a.b),orbit=8-(a.u+a.i+a.b),angle=angles[a.sector],theta=angle*Math.PI/180;
    return {id:task.id,label:task.title,orbit,orbitA,angle,lit:Boolean(task.completedAt),status:task.completedAt?'completed':'pending',
      coordinates:{x:Math.abs(Math.cos(theta))<1e-10?0:orbit*Math.cos(theta),y:0,z:Math.abs(Math.sin(theta))<1e-10?0:-orbit*Math.sin(theta)}};
  }
  const DAY_MS=86400000,MAX_DATE_WEIGHT=.45;
  function dayOrdinal(value){
    if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(value))return null;
    const stamp=Date.parse(value+'T00:00:00.000Z');
    if(!Number.isFinite(stamp)||new Date(stamp).toISOString().slice(0,10)!==value)return null;
    return stamp/DAY_MS;
  }
  function textOrNull(value){return typeof value==='string'&&value.trim()?value:null;}
  function temporalFor(task,todaySgt,todayOrdinal,dateWeight){
    // Only the explicitly assigned display date is a temporal input. Titles,
    // createdAt, dueDate and completion timestamps never supply or repair it.
    const source=task.displayDate&&typeof task.displayDate==='object'?task.displayDate:null;
    const ordinal=dayOrdinal(source?.taskDate),taskDate=ordinal===null?null:source.taskDate;
    const stale=Boolean(source?.stale);
    const dateState=stale?'stale':ordinal!==null?'known':source?.taskDate==null||source.taskDate===''?'missing':'invalid';
    const usable=dateState==='known'&&todayOrdinal!==null;
    const ageDays=usable?todayOrdinal-ordinal:null;
    const radialOffset=ageDays===null||ageDays===0||dateWeight===0?0:-dateWeight*Math.tanh(ageDays/7);
    const relativeLabel=ageDays===null?'':ageDays===0?'今天':ageDays>0?ageDays+' 天前':(-ageDays)+' 天后';
    const dateLabel=dateState==='stale'?'日期需复核':dateState==='invalid'?'日期无效':taskDate===null?'日期待确认':taskDate+(relativeLabel?' · '+relativeLabel:'');
    return {
      taskDate,ageDays,dateBasis:textOrNull(source?.dateBasis),dateBasisLabel:textOrNull(source?.dateBasisLabel),
      stale,dateState,todaySgt:todayOrdinal===null?null:todaySgt,referenceDateValid:todayOrdinal!==null,
      dateWeight,radialOffset,relativeLabel,dateLabel,
      radialRule:'-dateWeight * tanh(ageDays / 7)',
      dateEffect:!usable||dateWeight===0?'neutral':ageDays>0?'inward':ageDays<0?'outward':'neutral'
    };
  }
  function fanHalfWidth(angle){
    // Do not let the fan cross a neighboring category's midpoint. The 3-degree
    // margin keeps adjacent fans distinct even where categories are 30° apart.
    const distances=Object.values(angles).filter(other=>other!==angle).map(other=>{
      const delta=Math.abs(angle-other)%360;return Math.min(delta,360-delta);
    });
    return Math.min(30,Math.min(...distances)/2-3);
  }
  function layout(tasks,options={}){
    if(!Array.isArray(tasks))return [];
    const {todaySgt,dateWeight=.35}=options&&typeof options==='object'?options:{};
    const todayOrdinal=dayOrdinal(todaySgt);
    const weight=typeof dateWeight==='number'&&Number.isFinite(dateWeight)?Math.max(0,Math.min(MAX_DATE_WEIGHT,dateWeight)):0;
    const idCounts=new Map();
    for(const task of tasks)if(typeof task?.id==='string')idCounts.set(task.id,(idCounts.get(task.id)||0)+1);
    const groups=new Map(),points=[];
    for(const task of tasks){
      const base=projection(task);
      // An ambiguous duplicate ID cannot have a unique selectable position.
      if(!base||idCounts.get(base.id)!==1)continue;
      const temporal=temporalFor(task,todaySgt,todayOrdinal,weight);
      const point={...base,temporal};
      const key=base.orbit+'@'+base.angle;
      if(!groups.has(key))groups.set(key,[]);
      groups.get(key).push(point);points.push(point);
    }
    for(const [groupKey,members] of groups){
      members.sort((a,b)=>{
        const dateA=a.temporal.dateState==='known'?a.temporal.taskDate:'9999-99-99';
        const dateB=b.temporal.dateState==='known'?b.temporal.taskDate:'9999-99-99';
        return dateA<dateB?-1:dateA>dateB?1:a.id<b.id?-1:a.id>b.id?1:0;
      });
      const halfWidth=members.length>1?Math.min(fanHalfWidth(members[0].angle),(members.length-1)*6.75):0;
      members.forEach((point,index)=>{
        const angularOffset=members.length===1?0:-halfWidth+2*halfWidth*index/(members.length-1);
        point.displayRadius=point.orbit+point.temporal.radialOffset;
        point.displayAngle=(point.angle+angularOffset+360)%360;
        const theta=point.displayAngle*Math.PI/180;
        point.displayCoordinates={
          x:Math.abs(Math.cos(theta))<1e-10?0:point.displayRadius*Math.cos(theta),y:0,
          z:Math.abs(Math.sin(theta))<1e-10?0:-point.displayRadius*Math.sin(theta)
        };
        point.temporal.angularOffset=angularOffset;
        point.temporal.groupIndex=index;point.temporal.groupSize=members.length;
        point.temporal.groupKey=groupKey;point.temporal.layoutVersion='date-fan-v1';
        point.dateLabel=point.temporal.dateState==='known'?point.temporal.taskDate.slice(5).replace('-','.'):point.temporal.dateLabel;
        point.shortLabel=point.dateLabel+' · '+String(point.label??'未命名任务');
      });
    }
    // Input array ordering and completion status do not change point ordering or
    // placement. Adding/removing a group member may redistribute that group's fan.
    return points.sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
  }
  const api={angles,projection,layout};root.TaskProjection=api;if(typeof module!=='undefined')module.exports=api;
})(typeof window==='undefined'?globalThis:window);
