'use strict';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'—').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const sg=value=>{if(!value)return '未提供';const d=new Date(value);return Number.isNaN(+d)?String(value):new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Singapore',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(d);};
const labels={pending:'待完成',completed:'已完成',deleted:'已删除'};
const sectors={job:'岗位联动',jd:'岗位库',evidence:'个人材料',study:'学习',creative:'创意',life:'生活',tools:'工具与工作流'};
const eventNames={first_observed:'首次观测',completed:'完成',reopened:'撤销完成',deleted:'删除',restored:'恢复',updated:'字段更新',completion_time_changed:'完成时间改变',deletion_time_changed:'删除时间改变',raw_fields_changed:'原始字段变化'};
const evidenceNames={snapshot_diff:'快照差异',snapshot_first_observation:'首次快照观察',source_completedAt:'源端完成字段',source_deletedAt:'源端删除字段',legacy_completion_record:'历史原始完成事件',legacy_revokedAt:'历史原始撤销时间'};
const prefsKey='starlink-v04-public-view-v1';
let prefs={};try{prefs=JSON.parse(localStorage.getItem(prefsKey)||'{}');}catch{}
const singaporeToday=()=>{const p=Object.fromEntries(new Intl.DateTimeFormat('en-CA',{timeZone:'Asia/Singapore',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date()).map(p=>[p.type,p.value]));return p.year+'-'+p.month+'-'+p.day;};
let displayToday=singaporeToday(),dateWeighted=prefs.dateWeighted!==false,layoutPoints=[];
const ageLabel=age=>!Number.isFinite(age)?'日期未约定':age===0?'今天':age>0?age+' 天前':Math.abs(age)+' 天后';
function taskDateInfo(t){const d=t?.displayDate;if(!d||d.stale)return null;const time=Date.parse(d.taskDate+'T00:00:00Z');if(!Number.isFinite(time))return null;return {date:d.taskDate,ageDays:(Date.parse(displayToday+'T00:00:00Z')-time)/86400000};}
let mode=['real','legacy','simulation'].includes(prefs.mode)?prefs.mode:'real';
let selected=prefs.selected||null,view={tasks:[],events:[]},loading=false,loadSequence=0,topView=false,lastLocalReadAt=null;
let paused=matchMedia('(prefers-reduced-motion: reduce)').matches;
const explicitTask=new URLSearchParams(location.search).get('task');if(explicitTask){mode='real';selected=null;}
let firstLoad=true,loadedMode=null;
if(['all','today','open','completed','deleted'].includes(prefs.filter))$('filter').value=prefs.filter;
if(typeof prefs.search==='string')$('search').value=prefs.search;
const scene=createOrbitScene($('sky'),{onPick:id=>selectTask(id,'sky')});
scene.setPaused(paused);$('pause').setAttribute('aria-pressed',String(paused));$('pause').textContent=paused?'继续':'暂停';
function saveView(){try{localStorage.setItem(prefsKey,JSON.stringify({mode,selected,filter:$('filter').value,search:$('search').value,dateWeighted}));}catch{}}
function today(t){return t.presentInLatestSnapshot!==false&&t.scheduledToday&&!t.completedAt&&!t.deletedAt;}
function visibleTasks(){const q=$('search').value.trim().toLowerCase(),f=$('filter').value;return (view.tasks||[]).filter(t=>[t.title,t.sourceTaskId].some(v=>String(v).toLowerCase().includes(q))).filter(t=>f==='all'||f==='today'&&today(t)||f==='open'&&!t.completedAt&&!t.deletedAt||f==='completed'&&!!t.completedAt&&!t.deletedAt||f==='deleted'&&!!t.deletedAt);}
async function request(path,options){const res=await fetch(path,{cache:'no-store',...options}),data=await res.json();if(!res.ok)throw new Error(data.error||'本机读取失败');return data;}
async function load({background=false}={}){
 const requestedMode=mode,seq=++loadSequence,keep=selected;
 if(!background){loading=true;$('export').disabled=true;if(loadedMode!==mode)view={tasks:[],events:[]};render();}
 try{
  const next=window.STARLINK_OFFLINE_VIEWS?window.STARLINK_OFFLINE_VIEWS[requestedMode]:await request('/api/view?mode='+requestedMode);
  if(seq!==loadSequence||mode!==requestedMode)return false;
  view=next;loadedMode=requestedMode;loading=false;selected=keep;lastLocalReadAt=new Date().toISOString();
  if(firstLoad&&explicitTask){selected=view.tasks.find(t=>t.sourceTaskId===explicitTask||t.id===explicitTask)?.id||null;firstLoad=false;}
  if(!background&&selected&&view.tasks.some(t=>t.id===selected)&&!visibleTasks().some(t=>t.id===selected)){$('search').value='';$('filter').value='all';$('notice').textContent='已保留选中任务，并切换到全部任务以显示它的当前状态。';}
  if(!view.tasks.some(t=>t.id===selected))selected=null;
  render();$('export').disabled=false;saveView();return true;
 }catch(e){if(seq===loadSequence){loading=false;$('notice').textContent='读取暂时失败，保留最后有效数据。'+e.message;render();}return false;}
}
function renderConnection(){
 const info=BridgeUI.description(),status=BridgeUI.state();
 $('connection-mode').textContent=mode==='real'?info.label:'当前查看历史或模拟数据 · '+info.label;
 $('connection-note').textContent=info.message;
 $('connection-received').textContent=sg(view.observedAt);
 $('connection-read').textContent=loading?'读取中…':lastLocalReadAt?sg(lastLocalReadAt):'尚未成功读取';
 $('import-top').disabled=!!status.boundAccount;
 $('import-top').title=status.boundAccount?'此实验已绑定工作台账号，无身份的 JSON 不再混入。':'';
}

function selectTask(id,origin){
 if(!(view.tasks||[]).some(t=>t.id===id))return;selected=id;
 if(!visibleTasks().some(t=>t.id===id)){$('search').value='';$('filter').value='all';$('notice').textContent='已切换到全部任务，显示星图中选中的任务。';}
 render();if(TaskProjection.projection(view.tasks.find(t=>t.id===id)))scene.observe(id);saveView();
 if(origin==='sky')document.querySelector('#tasks .task[aria-pressed="true"]')?.scrollIntoView({block:'nearest',behavior:'smooth'});
}
function render(){
 const tasks=view.tasks||[],events=view.events||[],has=tasks.length>0,filtered=visibleTasks();
 if(!loading&&!tasks.some(t=>t.id===selected))selected=filtered[0]?.id||null;
 document.querySelectorAll('nav button').forEach(b=>{if(b.dataset.mode===mode)b.setAttribute('aria-current','page');else b.removeAttribute('aria-current');});
 const names={real:has?'真实待办 · 本机保存的快照':'尚未导入真实待办',legacy:'历史导出 · 来源说明未重新核验',simulation:'模拟同步验证 · 不是真实工作记录'};
 $('source-name').textContent=names[mode];
 $('source-note').textContent=mode==='real'?(has?'已读取 '+tasks.length+' 条任务。任务状态随新快照更新；人工分类与评分保存在本机。':'在 zzz to do「记录与备份」中导出 JSON，再导入这里。'):mode==='legacy'?'历史包不参与本轮人工排轨；精确导出时间未知。':'模拟任务与真实任务分开保存。';
 $('source-time').textContent=sg(view.asOf);
 $('source-time-label').textContent=view.asOfBasis==='authenticated_browser_capture'?'连接器读取时刻 · 非操作发生时间':'快照时刻 · 新加坡时间';
 renderConnection();
 $('m-total').textContent=tasks.length;$('m-today').textContent=tasks.filter(today).length;$('m-done').textContent=tasks.filter(t=>t.completedAt&&!t.deletedAt).length;$('m-research').textContent=tasks.filter(t=>t.researchEligible).length;
 displayToday=singaporeToday();
 layoutPoints=TaskProjection.layout(tasks,{todaySgt:displayToday,dateWeight:dateWeighted?.35:0});
 const points=layoutPoints;
 const chosen=points.find(p=>p.id===selected),task=tasks.find(t=>t.id===selected);
 scene.update({points,selectedId:selected,businessPhase:{score:null,angle:Math.PI,distance:1.15}});
 $('orbit-count').textContent=points.length+' 项已确认排轨';
 $('display-today').textContent='新加坡今天 '+displayToday;
 $('date-weight').textContent=dateWeighted?'日期加权：开':'日期加权：关';$('date-weight').setAttribute('aria-pressed',String(dateWeighted));
 $('date-tasks').replaceChildren();
 for(const p of [...layoutPoints].filter(p=>p.temporal?.taskDate&&!p.temporal?.stale).sort((a,b)=>a.temporal.taskDate.localeCompare(b.temporal.taskDate)||a.id.localeCompare(b.id))){const b=document.createElement('button');b.type='button';b.className='date-task';b.setAttribute('aria-pressed',String(p.id===selected));b.innerHTML='<strong>'+esc(p.shortLabel||p.label)+'</strong><small>'+esc(ageLabel(p.temporal.ageDays))+' · 第 '+p.orbit+' 轨</small>';b.onclick=()=>selectTask(p.id,'sky');$('date-tasks').append(b);}
 $('date-tasks').hidden=!$('date-tasks').children.length;
 $('orbit-selection').replaceChildren();
 const badge=document.createElement('strong');badge.textContent=task?task.title:'选择一条待办';$('orbit-selection').append(badge);
 const state=document.createElement('span');state.textContent=chosen?'主轨道 '+chosen.orbit+' · '+(chosen.temporal?.taskDate?chosen.temporal.taskDate+' / '+ageLabel(chosen.temporal.ageDays)+' · ':'')+(chosen.lit?'已完成 / 金色亮点':'待完成 / 蓝色空心')+' · 绿色环表示选中':task?.visualAssessment?.stale?'任务内容已改变，请重新确认分类与评分':task?.deletedAt?'任务已删除，保留记录，不显示星点':task?.presentInLatestSnapshot===false?'最新快照中缺失，暂不显示星点':'等待你确认分类及 U / I / B，当前不分配坐标';$('orbit-selection').append(state);
 $('list-count').textContent=filtered.length+' 项';const scroll=$('tasks').scrollTop;$('tasks').replaceChildren();
 for(const t of filtered){
  const b=document.createElement('button');b.type='button';b.className='task';b.setAttribute('aria-pressed',String(t.id===selected));const p=layoutPoints.find(p=>p.id===t.id),a=t.visualAssessment;
  const orbit=p?'第 '+p.orbit+' 轨 · '+sectors[a.sector]:a?.stale?'内容变化 · 需重新确认':'待你确认分类与评分';
  const dateInfo=taskDateInfo(t);
  b.innerHTML='<span class="light '+esc(t.status)+'"></span><span><strong>'+esc(t.title)+'</strong><small>'+esc(labels[t.status]||t.status)+' · '+esc(orbit)+'</small>'+(dateInfo?'<small>'+esc(dateInfo.date)+' · '+esc(ageLabel(dateInfo.ageDays))+'</small>':'')+(t.presentInLatestSnapshot===false?'<small>本次快照缺失 · 保留上次状态</small>':'')+'</span>';
  b.onclick=()=>selectTask(t.id,'list');$('tasks').append(b);
 }
 $('tasks').scrollTop=scroll;
 if(!filtered.length)$('tasks').innerHTML='<p class="empty">'+(loading?'正在读取…':has?'没有符合当前筛选的任务。':'当前来源没有记录。')+'</p>';
 renderDetail(task,events,layoutPoints.find(p=>p.id===selected));
 $('events').replaceChildren();
 for(const e of [...events].reverse().slice(0,200)){const row=document.createElement('div');row.className='event';const t=tasks.find(t=>t.id===e.taskId||t.sourceTaskId===e.sourceTaskId);row.innerHTML='<time>'+esc(sg(e.occurredAt||e.observedAt))+'<small>'+(e.occurredAt?'源端提供时间':'观察时间')+'</small></time><div>'+esc(eventNames[e.type||e.kind]||e.type||e.kind)+'<small>'+esc(evidenceNames[e.evidence]||e.evidence||'快照观察')+'</small></div><div>'+esc(t?.title||e.sourceTaskId||e.taskId)+'<small>'+esc((e.id||'').slice(0,16))+'</small></div>';$('events').append(row);}
 if(!events.length)$('events').innerHTML='<p class="empty">尚无已观测变化。</p>';
 const limits=[...(view.warnings||[]),...(view.displayDateWarnings||[]),'专用浏览器连接器配对并确认来源后自动读取；退出登录、关页、休眠或连接中断时暂停，保留最后有效数据。', '自动读取不保证保留两次读取之间短暂完成又撤销的全部过程。','人工评分仅作为当前业务排轨；缺失的原始首次科研评分不回填，完成记录不充当独立盲标。','任务内容或截止日期变化后需要重新确认；完成、撤销与排序变化保持同一个任务星点身份。','任务标注日期只用于显示位置，不推断截止时间，不替代人工评分。日期权重每天按新加坡日期更新。','轨道是业务优先级层；旋转轨迹和通信连线是视觉表达，不是物理测量或任务依赖证据。'];$('limitations').innerHTML=limits.map(s=>'<li>'+esc(s)+'</li>').join('');
}
function renderDetail(t,events,point){
 if(!t){$('detail').innerHTML='<h2>选择一条待办</h2><p class="muted">点击清单查看，或点击星点返回对应任务。</p>';return;}
 const a=t.visualAssessment,p=point,canAssess=['real','simulation'].includes(mode)&&!t.deletedAt&&t.presentInLatestSnapshot!==false&&!window.STARLINK_OFFLINE_VIEWS;
 const fields=[['当前状态',labels[t.status]||t.status],['本地分类',a?sectors[a.sector]:'待你确认'],['本地业务评分',a?'U '+a.u+' / I '+a.i+' / B '+a.b:'尚未确认'],['确认时间',a?sg(a.confirmedAt):'尚未确认'],['原始首次科研评分',t.firstResearchScore==null?'缺失 · 不回填':JSON.stringify(t.firstResearchScore)],['独立盲标','缺失 · 不使用完成记录代替'],['原始任务 ID',t.sourceTaskId],['源端完成时间',sg(t.completedAt)]];
 if(a){fields.splice(1,0,['完成标准',a.deliverable],['关联目标',a.goal||'未填写'],['被阻塞的下一步',a.blockedNextStep||'不阻塞']);fields.splice(5,0,['评分记录','版本 '+a.annotationRevision+' · 首次确认 '+sg(a.firstConfirmedAt)]);}
 if(p){fields.splice(5,0,['当前轨道','候选 B：8 − ('+a.u+' + '+a.i+' + '+a.b+') = '+p.orbit],['分类方位',p.angle+'°'],['业务坐标（地球方向为 0°）','X '+p.coordinates.x.toFixed(2)+' · Y 0 · Z '+p.coordinates.z.toFixed(2)]);}
 if(p?.temporal){const d=t.displayDate;fields.push(['任务标注日期',d&&!d.stale?d.taskDate+' · '+d.dateBasisLabel:d?.stale?'日期需复核：'+d.staleReason:'未约定，不作日期加权'],['距新加坡今天',ageLabel(p.temporal.ageDays)],['画面半径',p.displayRadius.toFixed(3)+' · 主轨道仍为 '+p.orbit],['画面方位',p.displayAngle.toFixed(1)+'° · 同轨任务错开便于辨认']);}
 if(!p){const d=taskDateInfo(t);fields.push(['任务标注日期',d?d.date+' · '+t.displayDate.dateBasisLabel:'未约定'],['日期区分',d?ageLabel(d.ageDays)+' · 分类评分确认后再定位':'缺少任务日期，不作日期加权']);}
 $('detail').innerHTML='<p class="eyebrow">'+(mode==='real'?'真实任务 / 本地人工确认':esc(mode.toUpperCase()))+'</p><h2>'+esc(t.title)+'</h2>'+(a?.stale?'<p class="assessment-warning">原任务内容已改变。旧评分仍保留，重新确认后再入轨。</p>':'')+'<div class="detail-actions">'+(canAssess?'<button id="assess-task" class="primary">'+(a?'复核或调整排轨':'确认分类与评分')+'</button>':'')+(p?'<button id="locate-task">定位此星点</button>':'')+'</div><dl>'+fields.map(([k,v])=>'<dt>'+esc(k)+'</dt><dd>'+esc(v)+'</dd>').join('')+'</dl><details><summary>原始任务、来源与本地评分证据</summary><pre>'+esc(JSON.stringify({source:t.source,raw:t.raw,visualAssessment:a,displayDate:t.displayDate,displayPlacement:p},null,2))+'</pre></details>';
 if(canAssess)$('assess-task').onclick=()=>AssessmentUI.open(t,{mode,sourceId:view.sourceId,onSaved:async()=>{await load();const updated=view.tasks.find(x=>x.id===t.id);if(updated&&TaskProjection.projection(updated)){selectTask(t.id,'list');$('notice').textContent='已保存你确认的本地业务评分，并定位对应星点。源站任务和原始科研评分未改动。';}}});
 if(p)$('locate-task').onclick=()=>{scene.observe(t.id);$('sky').scrollIntoView({block:'center',behavior:'smooth'});};
}
document.querySelectorAll('nav button').forEach(b=>b.onclick=()=>{mode=b.dataset.mode;selected=null;$('notice').textContent='';load();});
$('search').oninput=()=>{selected=null;render();saveView();};$('filter').onchange=()=>{selected=null;render();saveView();};
$('date-weight').onclick=()=>{dateWeighted=!dateWeighted;render();saveView();};
function refreshDisplayDay(){if(displayToday!==singaporeToday())render();}
setInterval(refreshDisplayDay,60000);document.addEventListener('visibilitychange',refreshDisplayDay);
$('top').onclick=()=>{topView=!topView;scene.setView(topView?'top':'oblique');$('top').setAttribute('aria-pressed',String(topView));};
$('pause').onclick=()=>{paused=!paused;scene.setPaused(paused);$('pause').setAttribute('aria-pressed',String(paused));$('pause').textContent=paused?'继续':'暂停';};
$('minus').onclick=()=>scene.zoomBy(.85);$('plus').onclick=()=>scene.zoomBy(1.17);$('refresh').onclick=load;
$('rules-open').onclick=()=>$('rules-dialog').showModal();
$('import-top').onclick=()=>{$('import-status').textContent='';$('import-dialog').showModal();};
$('do-import').onclick=async()=>{const file=$('file').files[0];if(!file){$('import-status').textContent='请先选择原站导出的 JSON。';return;}const button=$('do-import');button.disabled=true;try{if(file.size>20*1024*1024)throw new Error('文件不能超过 20MB。');const sourceText=await file.text();const result=await request('/api/import',{method:'POST',headers:{'Content-Type':'application/json','X-Starlink-Local':'1'},body:JSON.stringify({sourceText,sourceId:$('source-id').value,sourceName:file.name})});mode='real';await load();$('notice').textContent=result.message;$('import-dialog').close();}catch(e){$('import-status').textContent=e.message;}finally{button.disabled=false;}};
$('export').onclick=()=>{const url=URL.createObjectURL(new Blob([JSON.stringify(view,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='starlink-'+mode+'-confirmed-observation.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);};
BridgeUI.init({onChange:renderConnection,onData:async()=>mode==='real'?load({background:true}):false});
if(window.STARLINK_OFFLINE_VIEWS){$('import-top').hidden=true;$('refresh').hidden=true;$('rules-full').hidden=true;$('notice').textContent='离线展示，评分不可编辑。继续确认请启动本地实验。';load();}else if(location.protocol==='file:')$('notice').textContent='请使用「启动本地实验.command」打开可确认评分的本机页面。';else load();
