'use strict';
// Offline contract tests only. Every task/account below is explicitly synthetic;
// fetch, tabs and storage are mocks. No browser profile or live endpoint is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const reader = require('../browser-connector/source-reader.js');
const corePromise = import('../browser-connector/connector-core.mjs');
const DIR = path.join(__dirname, '../browser-connector');
const NOW = Date.parse('2030-11-29T02:00:00.000Z');
const SECRET = 'SIMULATED_TOKEN_NEVER_FOR_PUBLIC_OUTPUT';
const EXT = 'a'.repeat(32);
const sourcePage = reader.SOURCE_ORIGIN + '/';
const clone = value => JSON.parse(JSON.stringify(value));
const rows = (user = 'SIMULATED-user-A', title = 'SIMULATED task') => [{id:'SIMULATED-task-1',userId:user,title,completed:false,deletedAt:null,notes:'SIMULATED raw note',extra:{preserved:true}}];
const deferred = () => {let resolve; const promise = new Promise(r => {resolve=r;}); return {promise,resolve};};
const tick = () => new Promise(resolve => setImmediate(resolve));
function response(status = 200, payload = {}, extras = {}) {
  return {status,ok:status >= 200 && status < 300,url:reader.SOURCE_URL,redirected:false,
    headers:{get:()=>'application/json; charset=utf-8'},text:async()=>JSON.stringify(payload),json:async()=>clone(payload),...extras};
}
async function harness(options = {}) {
  const core = await corePromise;
  let stored = clone(options.stored || {}), localStored = clone(options.persistentStored || {}), sequence = 0;
  const saves = [], localSaves = [], calls = [], reads = [], createdTabs = [];
  const tabs = options.tabs || [{id:1,url:sourcePage,active:true}];
  const env = {tabs,calls,reads,saves,localSaves,createdTabs,time:NOW,tasks:rows(),sourceFailure:null,localFailure:null,snapshotStatus:200,deviceRemembered:false};
  env.session = {
    get:async()=>clone(stored),remove:async key=>{delete stored[key];},
    set:async value=>{if(options.onSet)await options.onSet(value); stored={...stored,...clone(value)}; saves.push(clone(value));},
  };
  env.persistent = {
    get:async()=>clone(localStored),remove:async key=>{if(options.onPersistentRemove)await options.onPersistentRemove(key);delete localStored[key];},
    set:async value=>{if(options.onPersistentSet)await options.onPersistentSet(value);localStored={...localStored,...clone(value)};localSaves.push(clone(value));},
  };
  env.connector = core.createConnector({
    session:env.session,persistent:env.persistent,now:()=>env.time,randomId:()=>`SIMULATED-request-${++sequence}`,
    queryTabs:async()=>clone(tabs),
    getTab:async id=>{const tab=tabs.find(t=>t.id===id);if(!tab)throw Error('missing mock tab');return clone(tab);},
    createSourceTab:async()=>{
      if(options.onCreate)return options.onCreate(env);
      const tab={id:100+createdTabs.length,url:sourcePage,active:false};createdTabs.push(clone(tab));tabs.push(tab);return clone(tab);
    },
    sendRead:async(id,message)=>{
      reads.push({id,message:clone(message)});
      if(options.onRead)return options.onRead(id,message,env);
      if(env.sourceFailure)return {ok:false,state:env.sourceFailure,requestId:message.requestId};
      return {ok:true,requestId:message.requestId,snapshot:{sourceUrl:core.SOURCE_URL,capturedAt:new Date(env.time).toISOString(),tasks:clone(env.tasks)}};
    },
    fetchLocal:async(url,config)=>{
      calls.push({url,config:{...config,headers:{...config.headers}},body:JSON.parse(config.body)});
      if(url.endsWith('/check')){
        if(options.onCheck)return options.onCheck(url,config,env);
        if(env.localFailure)throw Error(env.localFailure);
        return response(200,{accepted:true,deviceRemembered:env.deviceRemembered});
      }
      if(options.onFetch)return options.onFetch(url,config,env);
      if(url.endsWith('/claim'))return response(200,{token:SECRET,expiresAt:new Date(NOW+86400000).toISOString()});
      if(env.localFailure)throw Error(env.localFailure);
      return response(url.endsWith('/snapshot')?env.snapshotStatus:200);
    },
  });
  await env.connector.ready;
  env.pair = () => env.connector.pair('SIMULATED-local-code');
  env.stored = () => clone(stored);
  env.persistentStored = () => clone(localStored);
  env.snapshots = () => calls.filter(call=>call.url.endsWith('/snapshot'));
  return env;
}

test('source request is fixed GET, same-origin, no-store, no redirect; raw fields survive',async()=>{
  let request;
  const tasks=rows();
  const result=await reader.readSource({pageUrl:sourcePage+'?view=today',now:()=>NOW,url:'https://evil.example/write',method:'POST',
    fetchImpl:async(url,options)=>{request={url,options};return response(200,{tasks});}});
  assert.equal(result.ok,true);assert.deepEqual(result.snapshot.tasks,tasks);
  assert.equal(request.url,reader.SOURCE_URL);
  assert.deepEqual({...request.options,signal:undefined},{method:'GET',credentials:'same-origin',cache:'no-store',redirect:'error',headers:{Accept:'application/json'},signal:undefined});
  assert.equal(result.snapshot.capturedAt,new Date(NOW).toISOString());
});
test('source reader refuses every non-home origin/path without a request',async()=>{
  let count=0;
  for(const pageUrl of [sourcePage+'town',sourcePage+'api/tasks','http://zzz-to-do.hszzha96.chatgpt.site/',sourcePage.replace('.site/','.site.evil/'),'https://user@zzz-to-do.hszzha96.chatgpt.site/']){
    assert.equal((await reader.readSource({pageUrl,fetchImpl:async()=>{count++;}})).state,'source_closed');
  }
  assert.equal(count,0);
});
test('source authentication, redirects and non-JSON failures have fixed redacted states',async()=>{
  for(const status of [401,403])assert.equal((await reader.readSource({pageUrl:sourcePage,fetchImpl:async()=>response(status)})).state,'login_required');
  for(const reply of [response(500),response(200,{tasks:rows()},{redirected:true}),response(200,{tasks:rows()},{url:'https://evil.example/'}),response(200,{}, {headers:{get:()=>'text/html'}}),response(200,{}, {text:async()=>'{bad'})]){
    assert.deepEqual(await reader.readSource({pageUrl:sourcePage,fetchImpl:async()=>reply}),{ok:false,state:'source_error'});
  }
  const failed=await reader.readSource({pageUrl:sourcePage,fetchImpl:async()=>{throw Error(SECRET);}});
  assert.equal(JSON.stringify(failed).includes(SECRET),false);
});
test('source identity rejects empty, mixed-account, duplicate-ID and malformed rows',()=>{
  for(const tasks of [[],[...rows(),{...rows('SIMULATED-user-B')[0],id:'SIMULATED-task-2'}],[...rows(),...rows()],[{id:'x'}],[{id:'x',userId:''}],{}])assert.equal(reader.validateTasks(tasks),null);
  assert.equal(reader.validateTasks(rows()).userId,'SIMULATED-user-A');
});
test('sender validation locks extension, frame, root source and exact popup',async()=>{
  const {isSourceSender,isPopupSender}=await corePromise;
  const sender={id:EXT,frameId:0,url:sourcePage,tab:{id:1,url:sourcePage}};
  assert.equal(isSourceSender(sender,EXT),true);
  for(const bad of [{...sender,id:'b'.repeat(32)},{...sender,frameId:1},{...sender,url:sourcePage+'town'},{...sender,tab:{id:1,url:'https://evil.example/'}},{...sender,tab:null}])assert.equal(isSourceSender(bad,EXT),false);
  assert.equal(isPopupSender({id:EXT,url:`chrome-extension://${EXT}/popup.html`},EXT),true);
  for(const bad of [{id:EXT,url:sourcePage},{id:EXT,url:`chrome-extension://${EXT}/popup.html?x`},{id:EXT,url:`chrome-extension://${EXT}/popup.html`,tab:{id:1}}])assert.equal(isPopupSender(bad,EXT),false);
});
test('manifest has only fixed hosts, minimal permissions, static isolated homepage scripts and one desktop origin',()=>{
  const manifest=JSON.parse(fs.readFileSync(path.join(DIR,'manifest.json')));
  assert.equal(manifest.manifest_version,3);assert.equal(manifest.minimum_chrome_version,'120');
  assert.deepEqual(manifest.permissions,['storage','alarms']);
  assert.deepEqual(manifest.host_permissions,[sourcePage+'*','http://127.0.0.1:8766/*']);
  assert.deepEqual(manifest.content_scripts[0].matches,[sourcePage,sourcePage+'?*']);
  assert.equal(manifest.content_scripts[0].world,'ISOLATED');assert.equal(manifest.content_scripts[0].all_frames,false);
  for(const key of ['web_accessible_resources','optional_permissions'])assert.equal(manifest[key],undefined);
  assert.deepEqual(manifest.externally_connectable,{matches:['http://127.0.0.1:8771/*']});
  const bg=fs.readFileSync(path.join(DIR,'background.mjs'),'utf8');
  assert.match(bg,/storage\.local\.setAccessLevel\(\{accessLevel: 'TRUSTED_CONTEXTS'/);assert.match(bg,/storage\.session\.setAccessLevel\(\{accessLevel: 'TRUSTED_CONTEXTS'/);
  assert.doesNotMatch(bg,/storage\.sync|AbortSignal\.any|chrome\.cookies|chrome\.webRequest/);
});
test('static content script initially hints but never fetches or accepts page messages',async()=>{
  const listeners={},hints=[];let reads=0;
  const win={addEventListener:(name,fn)=>{listeners['window:'+name]=fn;}};win.top=win;
  vm.runInNewContext(fs.readFileSync(path.join(DIR,'content-script.js'),'utf8'),{
    StarlinkSourceReader:{isSourcePage:reader.isSourcePage,readSource:async()=>{reads++;}},location:{href:sourcePage},window:win,
    document:{addEventListener:(name,fn)=>{listeners['document:'+name]=fn;}},setTimeout,clearTimeout,AbortController,
    chrome:{runtime:{id:EXT,sendMessage:async m=>{hints.push(m);},onMessage:{addListener:fn=>{listeners.runtime=fn;}}}},
  });
  assert.equal(reads,0);assert.equal(hints.length,1);assert.equal(listeners['window:message'],undefined);
  assert.equal(listeners.runtime({type:'STARLINK_READ_SOURCE',requestId:'x',url:'https://evil.example/'},{id:EXT},()=>{}),false);
  assert.equal(listeners.runtime({type:'STARLINK_READ_SOURCE',requestId:'x'},{id:'b'.repeat(32)},()=>{}),false);
  assert.equal(reads,0);
});
test('unpaired alarms/hints/read requests cannot fetch source tasks',async()=>{
  const e=await harness();await e.connector.requestRead();
  assert.equal(await e.connector.sourceHint({id:EXT,frameId:0,url:sourcePage,tab:{id:1,url:sourcePage}},EXT),false);
  assert.equal(e.reads.length,0);assert.equal(e.calls.length,0);
});
test('pairing posts a code only to fixed localhost; public outputs redact token and account',async()=>{
  const e=await harness();const result=await e.pair();assert.equal(result.ok,true);
  const call=e.calls[0];assert.equal(call.url,'http://127.0.0.1:8766/api/bridge/claim');
  assert.deepEqual(call.body,{code:'SIMULATED-local-code'});assert.equal(call.config.method,'POST');assert.equal(call.config.credentials,'omit');assert.equal(call.config.redirect,'error');assert.equal(call.config.headers.Authorization,undefined);
  assert.equal(JSON.stringify(result).includes(SECRET),false);assert.equal(JSON.stringify(await e.connector.status()).includes(SECRET),false);
  assert.equal(e.stored()[(await corePromise).SESSION_KEY].token,SECRET);assert.equal(e.reads.length,0);
});
test('202 requires local approval; 200 alone marks successful raw snapshot synchronization',async()=>{
  const e=await harness();await e.pair();e.snapshotStatus=202;
  await e.connector.requestRead();let status=await e.connector.status();assert.equal(status.state,'approval_required');assert.equal(status.lastSyncedAt,null);
  const call=e.snapshots()[0];assert.equal(call.url,'http://127.0.0.1:8766/api/bridge/snapshot');assert.equal(call.config.method,'POST');assert.equal(call.config.headers.Authorization,'Bearer '+SECRET);
  assert.deepEqual(call.body,{sourceUrl:reader.SOURCE_URL,capturedAt:new Date(NOW).toISOString(),tasks:e.tasks});
  e.snapshotStatus=200;e.time+=30000;await e.connector.requestRead();status=await e.connector.status();
  assert.equal(status.state,'synced');assert.equal(status.taskCount,1);assert.equal(status.lastSyncedAt,new Date(e.time).toISOString());
  assert.equal(JSON.stringify(status).includes('SIMULATED-user'),false);assert.equal(JSON.stringify(e.saves).includes('SIMULATED raw note'),false);
});
test('duplicate triggers share one in-flight read and at most one trailing cycle',async()=>{
  const hold=deferred();let active=0,maxActive=0;
  const e=await harness({onRead:async(id,message,env)=>{active++;maxActive=Math.max(active,maxActive);if(env.reads.length===1)await hold.promise;active--;return {ok:true,requestId:message.requestId,snapshot:{sourceUrl:reader.SOURCE_URL,capturedAt:new Date(NOW).toISOString(),tasks:rows()}};}});
  await e.pair();const first=e.connector.requestRead();await tick();
  const other=e.connector.requestRead();e.connector.requestRead();e.connector.requestRead();assert.equal(first,other);
  hold.resolve();await first;assert.equal(e.reads.length,2);assert.equal(maxActive,1);
});
test('source login expiry keeps pairing, reports only fixed status and resumes after same-account login',async()=>{
  const e=await harness();await e.pair();await e.connector.requestRead();e.sourceFailure='login_required';
  await e.connector.requestRead();let status=await e.connector.status();assert.equal(status.state,'login_required');assert.equal(status.paired,true);
  assert.deepEqual(e.calls.at(-1).body,{state:'login_required'});e.sourceFailure=null;e.time+=30000;
  await e.connector.requestRead();status=await e.connector.status();assert.equal(status.state,'synced');assert.equal(e.snapshots().length,2);
});
test('local 401 invalidates pairing and stops further source reads until re-pair',async()=>{
  const e=await harness();await e.pair();e.snapshotStatus=401;await e.connector.requestRead();
  assert.equal((await e.connector.status()).paired,false);const count=e.reads.length;await e.connector.requestRead();assert.equal(e.reads.length,count);
  assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);
});
test('local outage retains session but no raw queue; recovery reads a fresh snapshot',async()=>{
  const e=await harness();await e.pair();e.localFailure='network '+SECRET;await e.connector.requestRead();
  let status=await e.connector.status();assert.equal(status.state,'local_offline');assert.equal(status.paired,true);assert.equal(JSON.stringify(status).includes(SECRET),false);
  assert.equal(JSON.stringify(e.stored()).includes('SIMULATED task'),false);
  e.localFailure=null;e.tasks=rows('SIMULATED-user-A','SIMULATED fresh after outage');e.time+=30000;await e.connector.requestRead();
  assert.equal((await e.connector.status()).state,'synced');assert.equal(e.snapshots().at(-1).body.tasks[0].title,'SIMULATED fresh after outage');
});
test('different source account never posts its snapshot into the established pairing',async()=>{
  const e=await harness();await e.pair();await e.connector.requestRead();e.tasks=rows('SIMULATED-user-B');e.time+=30000;await e.connector.requestRead();
  assert.equal(e.snapshots().length,1);assert.equal((await e.connector.status()).state,'account_changed');assert.equal((await e.connector.status()).paired,false);
});
test('multi-tab selection stays fixed; closing does not silently switch; explicit selection resumes',async()=>{
  const e=await harness({tabs:[{id:1,url:sourcePage,active:true},{id:2,url:sourcePage,active:false}]});await e.pair();await e.connector.requestRead();
  e.tabs[0].active=false;e.tabs[1].active=true;await e.connector.requestRead();assert.deepEqual(e.reads.map(r=>r.id),[1,1]);
  e.tabs.shift();await e.connector.requestRead();assert.equal((await e.connector.status()).state,'source_closed');assert.equal(e.reads.length,2);
  await e.connector.selectSource();await e.connector.requestRead();assert.equal(e.reads.at(-1).id,2);
});
test('late source response after disconnect/reset is discarded before local snapshot POST',async()=>{
  const hold=deferred();const e=await harness({onRead:async(id,message)=>{await hold.promise;return {ok:true,requestId:message.requestId,snapshot:{sourceUrl:reader.SOURCE_URL,capturedAt:new Date(NOW).toISOString(),tasks:rows()}};}});
  await e.pair();const run=e.connector.requestRead();await tick();await e.connector.reset();hold.resolve();await run;
  assert.equal(e.snapshots().length,0);assert.equal((await e.connector.status()).paired,false);
});
test('reset during delayed identity storage blocks stale snapshot POST',async()=>{
  const hold=deferred(),entered=deferred();let didHold=false;
  const e=await harness({onSet:async value=>{if(!didHold && Object.values(value)[0].sourceUserId){didHold=true;entered.resolve();await hold.promise;}}});
  await e.pair();const run=e.connector.requestRead();await entered.promise;
  const reset=e.connector.reset();await tick();hold.resolve();await Promise.all([run,reset]);
  assert.equal(e.snapshots().length,0);assert.equal((await e.connector.status()).paired,false);assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);
});
test('tab navigation aborts an in-flight local snapshot and does not publish its late response',async()=>{
  const entered=deferred();let aborted=false;
  const e=await harness({onFetch:async(url,config)=>{
    if(url.endsWith('/claim'))return response(200,{token:SECRET,expiresAt:new Date(NOW+86400000).toISOString()});
    if(url.endsWith('/snapshot'))return new Promise((resolve,reject)=>{config.signal.addEventListener('abort',()=>{aborted=true;reject(Error('abort'));},{once:true});entered.resolve();});
    return response();
  }});await e.pair();const run=e.connector.requestRead();await entered.promise;await e.connector.tabChanged(1);await run;
  assert.equal(aborted,true);assert.equal((await e.connector.status()).lastSyncedAt,null);
});
test('debounce keeps latest 1.2s and 4s checks and cancellation removes both',async()=>{
  const {createDebouncer}=await corePromise;let id=0;const timers=new Map(),calls=[];
  const d=createDebouncer(reason=>calls.push(reason),{setTimer:(fn,ms)=>{timers.set(++id,{fn,ms});return id;},clearTimer:key=>timers.delete(key)});
  d.trigger();d.trigger();assert.equal(timers.size,2);assert.deepEqual([...timers.values()].map(t=>t.ms),[1200,4000]);
  [...timers.values()].forEach(t=>t.fn());assert.deepEqual(calls,['settled','followup']);timers.clear();d.trigger();d.cancel();assert.equal(timers.size,0);
});
test('expired stored session cannot source-read, while worker suspension restores a valid session',async()=>{
  const {SESSION_KEY}=await corePromise;
  const expired=await harness({stored:{[SESSION_KEY]:{token:SECRET,expiresAt:new Date(NOW-1).toISOString(),state:'synced'}}});await expired.connector.requestRead();assert.equal(expired.reads.length,0);assert.equal(JSON.stringify(expired.stored()).includes(SECRET),false);
  const valid=await harness({stored:{[SESSION_KEY]:{token:SECRET,expiresAt:new Date(NOW+100000).toISOString(),state:'paired'}}});await valid.connector.requestRead();assert.equal(valid.reads.length,1);assert.equal((await valid.connector.status()).state,'synced');
});
test('disconnect stops reads, clears token and posts only the fixed revoke endpoint',async()=>{
  const e=await harness();await e.pair();await e.connector.requestRead();await e.connector.disconnect();const previous=e.reads.length;await e.connector.requestRead();
  assert.equal(e.reads.length,previous);assert.deepEqual(e.calls.at(-1).body,{});assert.equal(e.calls.at(-1).url,'http://127.0.0.1:8766/api/bridge/revoke');
  assert.equal((await e.connector.status()).paired,false);assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);
});
test('malformed, future or stale source snapshots are rejected; local conflict has a distinct fixed state',async()=>{
  let packet={sourceUrl:reader.SOURCE_URL,capturedAt:new Date(NOW).toISOString(),tasks:rows()};
  const e=await harness({onRead:async(id,message)=>({ok:true,requestId:message.requestId,snapshot:clone(packet)})});await e.pair();await e.connector.requestRead();
  packet.capturedAt=new Date(NOW-1).toISOString();await e.connector.requestRead();assert.equal(e.snapshots().length,1);
  packet.capturedAt=new Date(NOW+61000).toISOString();await e.connector.requestRead();assert.equal(e.snapshots().length,1);
  packet.capturedAt=new Date(NOW).toISOString();packet.sourceUrl='https://evil.example/tasks';await e.connector.requestRead();assert.equal(e.snapshots().length,1);
  packet.sourceUrl=reader.SOURCE_URL;e.snapshotStatus=409;await e.connector.requestRead();assert.equal((await e.connector.status()).state,'local_rejected');
});

test('reusing a consumed code preserves every valid session field and resumes with its old token',async()=>{
  let claims=0;
  const e=await harness({onFetch:async(url)=>url.endsWith('/claim')
    ? (++claims===1?response(200,{token:SECRET,expiresAt:new Date(NOW+86400000).toISOString()}):response(401)) : response()});
  await e.pair();await e.connector.requestRead();const before=e.stored();
  const rejected=await e.pair();assert.equal(rejected.ok,false);assert.equal(rejected.status.paired,true);
  assert.equal(rejected.status.state,'synced');assert.match(rejected.error,/已保留/);assert.deepEqual(e.stored(),before);
  e.time+=30000;await e.connector.requestRead();assert.equal(e.snapshots().at(-1).config.headers.Authorization,'Bearer '+SECRET);
  assert.equal(JSON.stringify(rejected).includes(SECRET),false);assert.equal(JSON.stringify(rejected).includes('SIMULATED-user'),false);
});
test('failed replacement network or malformed claim preserves complete prior session without leaking errors',async()=>{
  for(const failure of ['network','invalid','parse']){
    let claims=0;
    const e=await harness({onFetch:async(url)=>{
      if(!url.endsWith('/claim'))return response();
      if(++claims===1)return response(200,{token:SECRET,expiresAt:new Date(NOW+86400000).toISOString()});
      if(failure==='network')throw Error('SIMULATED error with '+SECRET);
      if(failure==='parse')return response(200,{}, {json:async()=>{throw Error('SIMULATED parse '+SECRET);}});
      return response(200,{token:'SIMULATED-invalid-expiry',expiresAt:'invalid'});
    }});await e.pair();await e.connector.requestRead();const before=e.stored();
    const rejected=await e.pair();assert.equal(rejected.ok,false);assert.equal(rejected.status.paired,true);assert.deepEqual(e.stored(),before);
    assert.equal(JSON.stringify(rejected).includes(SECRET),false);await e.connector.requestRead();assert.equal(e.snapshots().length,2);
  }
});
test('explicit fresh-code replacement performs a simulated claim and uses only the newly issued token afterwards',async()=>{
  let claims=0;const nextToken='SIMULATED-next-token';
  const e=await harness({onFetch:async(url)=>url.endsWith('/claim')
    ? response(200,{token:++claims===1?SECRET:nextToken,expiresAt:new Date(NOW+86400000).toISOString()}) : response()});
  await e.pair();await e.connector.requestRead();const result=await e.connector.pair('SIMULATED-fresh-code');
  assert.equal(claims,2);assert.equal(result.ok,true);assert.equal(e.calls.at(-1).body.code,'SIMULATED-fresh-code');
  e.time+=30000;await e.connector.requestRead();assert.equal(e.snapshots().at(-1).config.headers.Authorization,'Bearer '+nextToken);
  assert.equal(JSON.stringify(result).includes(nextToken),false);assert.equal(JSON.stringify(result).includes(SECRET),false);
});
test('in-flight replacement suppresses old-token reads and status posts until the claim finishes',async()=>{
  const entered=deferred(),hold=deferred();let claims=0;
  const e=await harness({onFetch:async(url)=>{
    if(!url.endsWith('/claim'))return response();
    if(++claims===1)return response(200,{token:SECRET,expiresAt:new Date(NOW+86400000).toISOString()});
    entered.resolve();await hold.promise;return response(200,{token:'SIMULATED-replaced-token',expiresAt:new Date(NOW+86400000).toISOString()});
  }});await e.pair();await e.connector.requestRead();const pending=e.connector.pair('SIMULATED-fresh-code');await entered.promise;
  const count=e.calls.length,readCount=e.reads.length;await e.connector.requestRead();await e.connector.requestRead();
  assert.equal(e.calls.length,count);assert.equal(e.reads.length,readCount);assert.equal((await e.connector.status()).paired,true);
  hold.resolve();assert.equal((await pending).ok,true);await e.connector.requestRead();
  assert.equal(e.snapshots().at(-1).config.headers.Authorization,'Bearer SIMULATED-replaced-token');
});
test('disconnect during claim prevents a late successful replacement from restoring the session',async()=>{
  const entered=deferred(),hold=deferred();let claims=0;
  const e=await harness({onFetch:async(url)=>{
    if(!url.endsWith('/claim'))return response();
    if(++claims===1)return response(200,{token:SECRET,expiresAt:new Date(NOW+86400000).toISOString()});
    entered.resolve();await hold.promise;return response(200,{token:'SIMULATED-late-token',expiresAt:new Date(NOW+86400000).toISOString()});
  }});await e.pair();const pending=e.connector.pair('SIMULATED-new-code');await entered.promise;
  await e.connector.disconnect();hold.resolve();const late=await pending;
  assert.equal(late.ok,false);assert.equal(late.stale,true);assert.equal((await e.connector.status()).paired,false);
  assert.equal(JSON.stringify(e.stored()).includes('token'),false);assert.equal(JSON.stringify(late).includes('SIMULATED-late-token'),false);
});
test('last initiated concurrent pair wins even when older success or failure arrives last',async()=>{
  const {SESSION_KEY}=await corePromise;
  for(const olderStatus of [200,401]){
    const holdA=deferred(),holdB=deferred(),enteredA=deferred(),enteredB=deferred();
    const e=await harness({onFetch:async(url,config)=>{
      const code=JSON.parse(config.body).code;
      if(code==='SIMULATED-local-code')return response(200,{token:SECRET,expiresAt:new Date(NOW+86400000).toISOString()});
      if(code==='SIMULATED-A'){enteredA.resolve();await holdA.promise;return response(olderStatus,{token:'SIMULATED-token-A',expiresAt:new Date(NOW+86400000).toISOString()});}
      enteredB.resolve();await holdB.promise;return response(200,{token:'SIMULATED-token-B',expiresAt:new Date(NOW+86400000).toISOString()});
    }});await e.pair();const a=e.connector.pair('SIMULATED-A');await enteredA.promise;
    const b=e.connector.pair('SIMULATED-B');await enteredB.promise;holdB.resolve();assert.equal((await b).ok,true);
    holdA.resolve();const old=await a;assert.equal(old.ok,false);assert.equal(old.stale,true);
    assert.equal(e.stored()[SESSION_KEY].token,'SIMULATED-token-B');assert.equal((await e.connector.status()).paired,true);
  }
});
test('disconnect during successful claim storage causes a stale result and preserves disconnection',async()=>{
  const entered=deferred(),hold=deferred();let gate=false;
  const e=await harness({onSet:async value=>{if(gate && Object.values(value)[0].token){gate=false;entered.resolve();await hold.promise;}}});
  await e.pair();gate=true;const pending=e.connector.pair('SIMULATED-new-code');await entered.promise;
  const stop=e.connector.disconnect();await tick();hold.resolve();await stop;
  const result=await pending;assert.equal(result.ok,false);assert.equal(result.stale,true);assert.equal((await e.connector.status()).paired,false);
  assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);
});
test('retained token is still safely invalidated if the server actually rotated it before a failed response',async()=>{
  let claims=0;
  const e=await harness({onFetch:async(url)=>{
    if(!url.endsWith('/claim'))return response(401);
    if(++claims===1)return response(200,{token:SECRET,expiresAt:new Date(NOW+86400000).toISOString()});
    throw Error('SIMULATED response lost after server changed token');
  }});await e.pair();assert.equal((await e.pair()).status.paired,true);await e.connector.requestRead();
  assert.equal((await e.connector.status()).paired,false);assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);
});
test('paired popup hides code submission until explicit replacement and explains one-use codes',async()=>{
  const elements=new Map(),messages=[];
  function element(id){if(!elements.has(id))elements.set(id,{hidden:false,disabled:false,value:'',textContent:'',dataset:{},listeners:{},addEventListener(name,fn){this.listeners[name]=fn;},focus(){this.focused=true;}});return elements.get(id);}
  const status={paired:true,state:'approval_required',lastSyncedAt:null};
  vm.runInNewContext(fs.readFileSync(path.join(DIR,'popup.js'),'utf8'),{
    document:{getElementById:element},window:{addEventListener:()=>{}},setInterval:()=>1,clearInterval:()=>{},Date,Intl,
    chrome:{runtime:{id:EXT,sendMessage:async message=>{messages.push(clone(message));return {ok:true,status};}}},
  });await tick();
  assert.equal(element('pair-form').hidden,true);assert.equal(element('pair').disabled,true);assert.equal(element('replace-pair').hidden,false);
  assert.match(element('state').textContent,/确认来源账号/);element('pair-code').value='SIMULATED-consumed';element('pair').listeners.click();assert.equal(messages.length,1);
  element('replace-pair').listeners.click();assert.equal(element('pair-form').hidden,false);assert.equal(element('pair').disabled,false);assert.match(element('message').textContent,/新的配对码/);
  element('pair-code').value='SIMULATED-new-code';element('pair').listeners.click();await tick();
  assert.equal(messages.at(-1).type,'PAIR');assert.equal(messages.at(-1).code,'SIMULATED-new-code');assert.equal(element('pair-form').hidden,true);assert.equal(element('pair-code').value,'');
  assert.equal(JSON.stringify([...elements.values()]).includes(SECRET),false);
});

const deviceGrant = (token=SECRET) => ({token,expiresAt:null,remembered:true,deviceRemembered:true});
async function rememberedHarness(options={}) {
  const e=await harness({...options,onFetch:options.onFetch || (async url=>url.endsWith('/claim')?response(200,deviceGrant()):response())});
  e.deviceRemembered=true;return e;
}
test('only approved remembered grants persist and local storage contains no runtime or task payload',async()=>{
  const {DEVICE_KEY}=await corePromise;const e=await rememberedHarness();await e.pair();await e.connector.requestRead();
  assert.deepEqual(Object.keys(e.persistentStored()[DEVICE_KEY]).sort(),['deviceRemembered','expiresAt','remembered','sourceUserId','token']);
  const serialized=JSON.stringify(e.persistentStored());
  for(const forbidden of ['SIMULATED-task','SIMULATED raw note','tabId','lastSyncedAt','lastCapturedAt','taskCount','title'])assert.equal(serialized.includes(forbidden),false);
  const status=await e.connector.status();assert.equal(status.remembered,true);assert.equal(status.deviceRemembered,true);assert.equal(status.expiresAt,null);assert.equal(JSON.stringify(status).includes(SECRET),false);
});
test('remember requested before source approval stays session-only, then verified check activates persistence',async()=>{
  const {DEVICE_KEY}=await corePromise;
  const e=await harness({onFetch:async url=>url.endsWith('/claim')?response(200,{...deviceGrant(),deviceRemembered:false}):response(202)});
  await e.pair();assert.deepEqual(e.persistentStored(),{});await e.connector.requestRead();assert.deepEqual(e.persistentStored(),{});
  e.deviceRemembered=true;await e.connector.requestRead();assert.equal(e.persistentStored()[DEVICE_KEY].token,SECRET);
});
test('ordinary replacement removes a prior remembered grant instead of reviving it next restart',async()=>{
  let claims=0;const e=await rememberedHarness({onFetch:async url=>url.endsWith('/claim')?response(200,++claims===1?deviceGrant():{token:'SIMULATED-session-token',remembered:false,expiresAt:new Date(NOW+86400000).toISOString()}):response()});
  await e.pair();assert.notDeepEqual(e.persistentStored(),{});await e.connector.pair('SIMULATED-session-only-code');assert.deepEqual(e.persistentStored(),{});
  await e.connector.browserStartup();assert.equal((await e.connector.status()).paired,false);
});
test('browser restart restores credentials but not stale tab IDs or successful timestamps, checks before source read',async()=>{
  const e=await rememberedHarness();await e.pair();await e.connector.requestRead();
  const after=await rememberedHarness({persistentStored:e.persistentStored(),tabs:[{id:88,url:sourcePage,active:true}]});
  const status=await after.connector.status();assert.equal(status.state,'reconnecting');assert.equal(status.lastSyncedAt,null);assert.equal(status.lastCapturedAt,null);assert.equal(status.sourceTabSelected,false);
  await after.connector.requestRead();assert.equal(after.calls[0].url,'http://127.0.0.1:8766/api/bridge/check');assert.deepEqual(after.calls[0].body,{});
  assert.equal(after.calls[0].config.headers.Authorization,'Bearer '+SECRET);assert.equal(after.reads[0].id,88);
});
test('worker wake preserves current session runtime; actual browser startup clears it',async()=>{
  const e=await rememberedHarness();await e.pair();await e.connector.requestRead();
  const wake=await rememberedHarness({stored:e.stored(),persistentStored:e.persistentStored()});
  assert.equal((await wake.connector.status()).lastSyncedAt,new Date(NOW).toISOString());assert.equal((await wake.connector.status()).sourceTabSelected,true);
  await wake.connector.browserStartup();assert.equal((await wake.connector.status()).state,'reconnecting');assert.equal((await wake.connector.status()).lastSyncedAt,null);assert.equal((await wake.connector.status()).sourceTabSelected,false);
});
test('restored local-offline credential is retained without opening or reading until check succeeds',async()=>{
  const {DEVICE_KEY}=await corePromise;const e=await rememberedHarness({persistentStored:{[DEVICE_KEY]:deviceGrant()},tabs:[]});
  e.localFailure='SIMULATED offline';await e.connector.requestRead();assert.equal((await e.connector.status()).state,'local_offline');assert.equal(e.createdTabs.length,0);assert.equal(e.reads.length,0);assert.equal(e.persistentStored()[DEVICE_KEY].token,SECRET);
  e.localFailure=null;await e.connector.requestRead();assert.equal(e.createdTabs.length,1);assert.equal(e.reads.length,1);
});
test('revoked check 401 or 403 clears both stores and never opens or reads a source tab',async()=>{
  const {DEVICE_KEY}=await corePromise;
  for(const status of [401,403]){
    const e=await rememberedHarness({persistentStored:{[DEVICE_KEY]:deviceGrant()},tabs:[],onCheck:async()=>response(status)});
    await e.connector.requestRead();assert.equal(e.reads.length,0);assert.equal(e.createdTabs.length,0);assert.deepEqual(e.persistentStored(),{});assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);
    const restart=await rememberedHarness({persistentStored:e.persistentStored(),stored:e.stored(),tabs:[]});await restart.connector.browserStartup();await restart.connector.requestRead();assert.equal(restart.calls.length,0);assert.equal(restart.reads.length,0);
  }
});
test('check 400, 500 or unaccepted response cannot read and do not pretend a confirmed revocation',async()=>{
  const {DEVICE_KEY}=await corePromise;
  for(const reply of [response(400),response(500),response(200,{accepted:false})]){
    const e=await rememberedHarness({persistentStored:{[DEVICE_KEY]:deviceGrant()},tabs:[],onCheck:async()=>reply});await e.connector.requestRead();
    assert.equal(e.reads.length,0);assert.equal(e.createdTabs.length,0);assert.equal(e.persistentStored()[DEVICE_KEY].token,SECRET);assert.equal((await e.connector.status()).state,reply.status===500?'local_offline':'local_rejected');
  }
});
test('auto-open creates one inactive fixed homepage across queued triggers and never loops after user closure',async()=>{
  const {DEVICE_KEY}=await corePromise;const e=await rememberedHarness({persistentStored:{[DEVICE_KEY]:deviceGrant()},tabs:[]});
  await Promise.all([e.connector.requestRead(),e.connector.requestRead(),e.connector.requestRead()]);assert.equal(e.createdTabs.length,1);assert.equal(e.createdTabs[0].url,sourcePage);assert.equal(e.createdTabs[0].active,false);
  const tab=e.tabs.shift();await e.connector.tabClosed(tab.id);await e.connector.requestRead();await e.connector.requestRead();assert.equal(e.createdTabs.length,1);assert.equal((await e.connector.status()).state,'source_closed');
  const wake=await rememberedHarness({stored:e.stored(),persistentStored:e.persistentStored(),tabs:[]});await wake.connector.requestRead();assert.equal(wake.createdTabs.length,0);
  await wake.connector.selectSource();await wake.connector.requestRead();assert.equal(wake.createdTabs.length,1);
});
test('failed auto-open is attempted only once per browser session and startup permits one fresh attempt',async()=>{
  const {DEVICE_KEY}=await corePromise;let attempts=0;
  const e=await rememberedHarness({persistentStored:{[DEVICE_KEY]:deviceGrant()},tabs:[],onCreate:async()=>{attempts++;throw Error('SIMULATED blocked create');}});
  await e.connector.requestRead();await e.connector.requestRead();assert.equal(attempts,1);
  const wake=await rememberedHarness({stored:e.stored(),persistentStored:e.persistentStored(),tabs:[],onCreate:async()=>{attempts++;throw Error('SIMULATED blocked create');}});await wake.connector.requestRead();assert.equal(attempts,1);
  await wake.connector.browserStartup();await wake.connector.requestRead();assert.equal(attempts,2);
});
test('forget with server available revokes once and prevents browser or worker credential resurrection',async()=>{
  const e=await rememberedHarness();await e.pair();await e.connector.requestRead();const result=await e.connector.forgetDevice();
  assert.equal(result.ok,true);assert.match(result.message,/已撤销/);assert.equal(e.calls.at(-1).url,'http://127.0.0.1:8766/api/bridge/revoke');assert.deepEqual(e.calls.at(-1).body,{});
  assert.deepEqual(e.persistentStored(),{});assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);
  const restart=await rememberedHarness({stored:e.stored(),persistentStored:e.persistentStored()});await restart.connector.requestRead();assert.equal(restart.calls.length,0);
});
test('offline forget deletes local credentials without retaining a revoke retry token and explains pending server cleanup',async()=>{
  const e=await rememberedHarness({onFetch:async url=>{if(url.endsWith('/claim'))return response(200,deviceGrant());if(url.endsWith('/revoke'))throw Error('SIMULATED offline '+SECRET);return response();}});
  await e.pair();const result=await e.connector.forgetDevice();assert.equal(result.ok,false);assert.match(result.error,/本机撤销尚未确认/);assert.deepEqual(e.persistentStored(),{});assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);assert.equal(JSON.stringify(result).includes(SECRET),false);
  const before=e.calls.length;await e.connector.requestRead();assert.equal(e.calls.length,before);
});
test('persistent remove failure is overwritten with a credential-free tombstone and still revokes the server',async()=>{
  const {DEVICE_KEY}=await corePromise;let fail=false;
  const e=await rememberedHarness({onPersistentRemove:async()=>{if(fail)throw Error('SIMULATED remove unavailable');}});await e.pair();fail=true;
  const result=await e.connector.forgetDevice();assert.equal(result.ok,true);assert.deepEqual(e.persistentStored()[DEVICE_KEY],{forgotten:true});assert.equal(e.calls.at(-1).url.endsWith('/revoke'),true);assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);
});
test('complete local storage failure does not skip available server revocation or claim successful local clearing',async()=>{
  let fail=false;
  const e=await rememberedHarness({onPersistentRemove:async()=>{if(fail)throw Error('SIMULATED remove failed');},onPersistentSet:async()=>{if(fail)throw Error('SIMULATED set failed');}});await e.pair();fail=true;
  const result=await e.connector.forgetDevice();assert.equal(result.ok,false);assert.match(result.error,/本机授权已撤销/);assert.match(result.error,/凭据清理未完成/);assert.equal(e.calls.at(-1).url.endsWith('/revoke'),true);assert.equal((await e.connector.status()).paired,false);
});
test('forget while persistent credential write is delayed prevents its late save from resurrecting authorization',async()=>{
  const entered=deferred(),hold=deferred();let gate=true;
  const e=await rememberedHarness({onPersistentSet:async value=>{if(gate && Object.values(value)[0].token){gate=false;entered.resolve();await hold.promise;}}});
  const pairing=e.pair();await entered.promise;const forget=e.connector.forgetDevice();await tick();hold.resolve();await forget;
  assert.equal((await pairing).stale,true);assert.deepEqual(e.persistentStored(),{});assert.equal(JSON.stringify(e.stored()).includes(SECRET),false);
});
test('newer ordinary pair wins over a delayed remembered write and cannot revive that remembered token',async()=>{
  const entered=deferred(),hold=deferred();let gate=true,claims=0;
  const e=await harness({onPersistentSet:async value=>{if(gate && Object.values(value)[0].token){gate=false;entered.resolve();await hold.promise;}},onFetch:async url=>url.endsWith('/claim')?response(200,++claims===1?deviceGrant():{token:'SIMULATED-new-session',remembered:false,expiresAt:new Date(NOW+86400000).toISOString()}):response()});
  const first=e.pair();await entered.promise;const second=e.connector.pair('SIMULATED-new-code');await tick();hold.resolve();assert.equal((await first).stale,true);assert.equal((await second).ok,true);assert.deepEqual(e.persistentStored(),{});
  await e.connector.browserStartup();assert.equal((await e.connector.status()).paired,false);
});
test('local grant and session cache are selected as intact records, never mixing different identity or token',async()=>{
  const {DEVICE_KEY,SESSION_KEY}=await corePromise;
  const saved={...deviceGrant('SIMULATED-new-grant'),sourceUserId:'SIMULATED-user-B'};
  const cached={...deviceGrant('SIMULATED-old-grant'),sourceUserId:'SIMULATED-user-A',tabId:99,lastSyncedAt:new Date(NOW).toISOString(),state:'synced'};
  const e=await rememberedHarness({persistentStored:{[DEVICE_KEY]:saved},stored:{[SESSION_KEY]:cached}});
  assert.equal((await e.connector.status()).state,'reconnecting');assert.equal((await e.connector.status()).lastSyncedAt,null);
  assert.equal(e.stored()[SESSION_KEY].token,saved.token);assert.equal(e.stored()[SESSION_KEY].sourceUserId,saved.sourceUserId);assert.equal(e.stored()[SESSION_KEY].tabId,undefined);
});
test('source login expiry in remembered mode preserves grant and requires a normal same-account login',async()=>{
  const e=await rememberedHarness();await e.pair();await e.connector.requestRead();const saved=e.persistentStored();e.sourceFailure='login_required';await e.connector.requestRead();
  assert.equal((await e.connector.status()).state,'login_required');assert.deepEqual(e.persistentStored(),saved);e.sourceFailure=null;await e.connector.requestRead();assert.equal((await e.connector.status()).state,'synced');
});
