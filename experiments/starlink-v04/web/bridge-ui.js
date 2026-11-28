/* Local connection controls. No source-site requests or login credentials. */
(function(root){
 'use strict';
 const $=id=>document.getElementById(id);
 const names={disconnected:'尚未配对 · 保留手动导入',pairing:'等待连接器配对',paired:'已配对 · 等待工作台读取',awaiting_approval:'待你核对来源账号',connected:'自动更新已连接',source_closed:'同步暂停 · 请打开工作台',login_required:'同步暂停 · 请重新登录工作台',source_error:'读取暂时失败 · 将自动重试',account_mismatch:'账号不一致 · 已停止接收',session_expired:'配对已过期 · 请重新配对',local_offline:'本机服务未响应 · 保留上次数据'};
 let status={state:'disconnected'},candidateId=null,inFlight=false,actionBusy=false,onChange=null,onData=null,lastApplied=null,lastAttempt=0,offline=false,codeExpiresAt=null,rememberTouched=false,stateEpoch=0;
 const time=v=>v?new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Singapore',dateStyle:'short',timeStyle:'medium',hour12:false}).format(new Date(v)):'尚未成功读取';
 async function api(path,body){
  const options={cache:'no-store',signal:AbortSignal.timeout(8000)};
  if(body!==undefined)Object.assign(options,{method:'POST',headers:{'Content-Type':'application/json','X-Starlink-Local':'1'},body:JSON.stringify(body)});
  const response=await fetch(path,options),data=await response.json();
  if(!response.ok)throw new Error(data.error||'本机操作暂时失败，请重试。');
  return data;
 }
 function paint(){
  if(!$('bridge-setup'))return;
  $('bridge-setup').hidden=offline;
  $('bridge-disconnect').hidden=!status.paired&&!status.deviceRemembered&&!status.deviceWarning&&!['pairing','session_expired','account_mismatch'].includes(status.state);
  $('bridge-disconnect').textContent=status.deviceRemembered?'忘记这台电脑并撤销连接':'断开并撤销连接';
  $('bridge-remember').disabled=actionBusy;
  if(!rememberTouched)$('bridge-remember').checked=!!(status.remembered||status.deviceRemembered);
  $('bridge-device-status').textContent=status.deviceWarning|| (status.deviceRemembered?'已记住这个 Chrome 个人资料。重新打开 Chrome 和本机服务后会自动尝试恢复；连接成功以最近成功读取时间为准。':status.remembered?'本次已选择记住。确认来源账号后，才能在下次重启自动恢复。':'尚未记住这台电脑。普通配对在重启或满 24 小时后需重新建立。');
  $('bridge-pair').disabled=actionBusy;
  $('bridge-pair').textContent=status.paired?'重新配对连接器':'生成配对码';
  $('bridge-last-success').textContent=time(status.lastReceivedAt);
  const candidate=status.candidate;
  $('bridge-candidate').hidden=!candidate||offline;
  if(candidate){
   if(candidate.id!==candidateId){candidateId=candidate.id;$('bridge-confirm-account').checked=false;}
   $('bridge-candidate-info').textContent='工作台有 '+candidate.taskCount+' 条任务，其中 '+candidate.overlapCount+' 条 ID 与本机记录一致。账号指纹 '+candidate.accountFingerprint+'。';
   $('bridge-samples').replaceChildren();
   for(const title of candidate.sampleTitles||[]){const li=document.createElement('li');li.textContent=title;$('bridge-samples').append(li);}
  }else{candidateId=null;$('bridge-confirm-account').checked=false;}
  $('bridge-approve').disabled=actionBusy||!candidateId||!$('bridge-confirm-account').checked;
  if(codeExpiresAt&&(Date.now()>=Date.parse(codeExpiresAt)||status.paired)){$('bridge-code').value='';$('bridge-code-box').hidden=true;codeExpiresAt=null;}
 }
 async function poll(force=false){
  if(offline||inFlight||actionBusy||(!force&&document.hidden))return;
  const ownEpoch=stateEpoch;
  inFlight=true;
  try{
   const next=await api('/api/bridge/status');if(ownEpoch!==stateEpoch)return;status=next;paint();onChange?.(status);
   const version=next.lastChangedAt;
   if(version&&version!==lastApplied&&Date.now()-lastAttempt>1500){lastAttempt=Date.now();if(await onData?.()&&ownEpoch===stateEpoch)lastApplied=version;}
  }catch{if(ownEpoch===stateEpoch){status={...status,state:'local_offline',message:'本机服务暂时未响应，当前星图保留最后有效数据。'};paint();onChange?.(status);}}
  finally{inFlight=false;if(ownEpoch!==stateEpoch&&!actionBusy&&!offline)void poll(true);}
 }
 async function act(button,fn){
  if(actionBusy)return;stateEpoch++;actionBusy=true;button.disabled=true;$('bridge-feedback').textContent='正在处理…';paint();
  try{await fn();}catch(e){$('bridge-feedback').textContent=e.message;}finally{actionBusy=false;paint();await poll(true);}
 }
 root.BridgeUI={
  description(){return offline?{label:'离线展示 · 不接收更新',message:'离线文件保留保存时的状态，请启动本机实验接收更新。'}:{label:status.state==='disconnected'&&status.boundAccount?'连接已断开 · 账号绑定保留':names[status.state]||'正在检查连接',message:status.message||'配对连接器后可自动更新；现在仍保留手动导入。'};},
  state(){return status;},
  init(options){
   offline=!!root.STARLINK_OFFLINE_VIEWS;onChange=options.onChange;onData=options.onData;
   $('connect-open').hidden=offline;
   const openConnect=()=>{$('connection-guide').open=true;$('connection-guide').scrollIntoView({block:'start',behavior:'smooth'});$('bridge-pair').focus({preventScroll:true});};
   $('connect-open').onclick=openConnect;
   // 连接器弹窗和桌面页用 http://127.0.0.1:8766/#connect 直接跳到“生成配对码”。
   const fromLink=()=>{if(!offline&&root.location&&root.location.hash==='#connect')setTimeout(openConnect,60);};
   if(typeof root.addEventListener==='function')root.addEventListener('hashchange',fromLink);fromLink();
   $('bridge-remember').onchange=()=>{rememberTouched=true;};
   $('bridge-pair').onclick=()=>{
    if(actionBusy)return;
    // Freeze the choice visible at this click, including an automatically
    // checked remembered device. Later polls describe the server, not this choice.
    const remember=$('bridge-remember').checked;rememberTouched=true;
    return act($('bridge-pair'),async()=>{
     const result=await api('/api/bridge/pairing',{rememberDevice:remember});
     // A successful generation revokes the previous session. Do not paint its
     // old paired status over this code while waiting for the next fresh poll.
     status={...status,state:'pairing',paired:false,remembered:remember,deviceRemembered:false,deviceWarning:null,candidate:null,pairingExpiresAt:result.expiresAt,message:'新配对码已生成，等待连接器认领。'};
     $('bridge-code').value=result.code;codeExpiresAt=result.expiresAt;$('bridge-code-box').hidden=false;
     $('bridge-code-note').textContent=remember?'此码只能使用一次。完成配对与来源确认后会记住这台电脑，直到你撤销；已有评分保持。':'此码只能使用一次。本次为普通配对，重启浏览器、本机服务或满 24 小时后需重新配对。';
     $('bridge-feedback').textContent='配对码已生成。在 Chrome 的 Starlink 连接器中粘贴此码一次。';onChange?.(status);
    });
   };
   $('bridge-copy').onclick=async()=>{try{await navigator.clipboard.writeText($('bridge-code').value);$('bridge-feedback').textContent='配对码已复制。';}catch{$('bridge-code').select();$('bridge-feedback').textContent='已选中配对码，请手动复制。';}};
   $('bridge-disconnect').onclick=()=>act($('bridge-disconnect'),async()=>{await api('/api/bridge/disconnect',{});$('bridge-code').value='';$('bridge-code-box').hidden=true;codeExpiresAt=null;rememberTouched=false;$('bridge-remember').checked=false;$('bridge-feedback').textContent='连接与记住授权均已撤销；已保存的任务和评分保留。';});
   $('bridge-confirm-account').onchange=()=>{$('bridge-approve').disabled=actionBusy||!candidateId||!$('bridge-confirm-account').checked;};
   $('bridge-approve').onclick=()=>act($('bridge-approve'),async()=>{if(!$('bridge-confirm-account').checked||!candidateId)return;await api('/api/bridge/approve',{candidateId});$('bridge-feedback').textContent='来源已确认，正在自动接收工作台状态。';});
   paint();if(!offline){poll(true);setInterval(()=>poll(),2000);document.addEventListener('visibilitychange',()=>{if(!document.hidden)poll(true);});}
  }
 };
})(window);
