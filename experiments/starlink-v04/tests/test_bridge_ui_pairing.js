'use strict';
// Targeted browser-UI regression using synthetic status/code values only.
// VM DOM/fetch mocks: no real server, source tasks, browser profile, or credentials.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const vm=require('node:vm');
const path=require('node:path');
const START=Date.parse('2030-11-29T02:00:00Z');
const expires=new Date(START+300000).toISOString();
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function harness(){
 const elements=new Map(),requests=[],intervals=[];let clock=START;
 const el=id=>{if(!elements.has(id))elements.set(id,{hidden:false,checked:false,disabled:false,value:'',textContent:'',focus(){},scrollIntoView(){},replaceChildren(){},append(){},select(){}});return elements.get(id);};
 const document={hidden:false,getElementById:el,createElement:()=>({textContent:''}),addEventListener(){}};
 const window={};
 class TestDate extends Date{static now(){return clock;}}
 vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../web/bridge-ui.js'),'utf8'),{
  window,document,Date:TestDate,Intl,AbortSignal:{timeout:()=>({})},setInterval:fn=>{intervals.push(fn);return intervals.length;},
  navigator:{clipboard:{writeText:async()=>{}}},
  fetch:(url,options)=>new Promise((resolve,reject)=>requests.push({url,options,resolve:value=>resolve({ok:true,json:async()=>value}),reject})),
 });
 window.BridgeUI.init({onChange(){},onData:async()=>true});
 return {el,requests,ui:window.BridgeUI,poll:()=>intervals[0](),advance:ms=>{clock+=ms;},
  answer:async(index,value)=>{requests[index].resolve(value);await flush();},
  fail:async(index)=>{requests[index].reject(Error('SIMULATED stale request failed'));await flush();}};
}
const paired={state:'paired',paired:true,remembered:true,deviceRemembered:true};
const pairing={state:'pairing',paired:false,remembered:false,deviceRemembered:false};

test('first generation from auto-checked remembered device keeps its new code before fresh poll',async()=>{
 const h=harness();await h.answer(0,paired);assert.equal(h.el('bridge-remember').checked,true);
 const action=h.el('bridge-pair').onclick();
 assert.deepEqual(JSON.parse(h.requests[1].options.body),{rememberDevice:true});assert.equal(h.el('bridge-remember').disabled,true);
 await h.answer(1,{code:'SIMULATED-CODE-ONE',expiresAt:expires});
 assert.equal(h.el('bridge-code').value,'SIMULATED-CODE-ONE');assert.equal(h.el('bridge-code-box').hidden,false);assert.equal(h.ui.state().paired,false);
 await h.answer(2,pairing);await action;
 assert.equal(h.el('bridge-remember').checked,true);assert.equal(h.el('bridge-code').value,'SIMULATED-CODE-ONE');assert.match(h.el('bridge-code-note').textContent,/记住/);
});
test('late pre-generation paired poll cannot erase new code or change the remembered choice',async()=>{
 const h=harness();await h.answer(0,paired);h.poll(); // old status request #1 remains pending
 const action=h.el('bridge-pair').onclick();assert.deepEqual(JSON.parse(h.requests[2].options.body),{rememberDevice:true});
 await h.answer(2,{code:'SIMULATED-NEW-CODE',expiresAt:expires});await action;
 await h.answer(1,paired); // must be ignored and followed by one current poll
 assert.equal(h.el('bridge-code').value,'SIMULATED-NEW-CODE');assert.equal(h.el('bridge-code-box').hidden,false);assert.equal(h.el('bridge-remember').checked,true);
 assert.equal(h.requests[3].url,'/api/bridge/status');await h.answer(3,pairing);
 assert.equal(h.el('bridge-remember').checked,true);assert.equal(h.el('bridge-code').value,'SIMULATED-NEW-CODE');
});
test('second generation captures the same remember choice and rejects a poll from the previous generation',async()=>{
 const h=harness();await h.answer(0,paired);
 const first=h.el('bridge-pair').onclick();await h.answer(1,{code:'SIMULATED-FIRST',expiresAt:expires});
 // Post-generation poll #2 is in flight. The UI action has completed its write.
 const second=h.el('bridge-pair').onclick();assert.deepEqual(JSON.parse(h.requests[3].options.body),{rememberDevice:true});
 await h.answer(3,{code:'SIMULATED-SECOND',expiresAt:expires});await second;
 await h.answer(2,{...paired,remembered:false,deviceRemembered:false});await first;
 assert.equal(h.el('bridge-code').value,'SIMULATED-SECOND');assert.equal(h.el('bridge-code-box').hidden,false);assert.equal(h.el('bridge-remember').checked,true);
 await h.answer(4,pairing);assert.equal(h.el('bridge-code').value,'SIMULATED-SECOND');assert.equal(h.el('bridge-remember').checked,true);
});
test('late failed poll is discarded while fresh claim or expiry really clears the current code',async()=>{
 const h=harness();await h.answer(0,paired);h.poll();const action=h.el('bridge-pair').onclick();
 await h.answer(2,{code:'SIMULATED-CURRENT',expiresAt:expires});await action;await h.fail(1);
 assert.equal(h.ui.state().state,'pairing');assert.equal(h.el('bridge-code').value,'SIMULATED-CURRENT');
 await h.answer(3,{...paired,state:'awaiting_approval'});assert.equal(h.el('bridge-code').value,'');assert.equal(h.el('bridge-code-box').hidden,true);
 h.el('bridge-remember').checked=false;h.el('bridge-remember').onchange();const next=h.el('bridge-pair').onclick();
 assert.deepEqual(JSON.parse(h.requests[4].options.body),{rememberDevice:false});await h.answer(4,{code:'SIMULATED-EXPIRING',expiresAt:expires});
 h.advance(300001);await h.answer(5,pairing);await next;assert.equal(h.el('bridge-code').value,'');assert.equal(h.el('bridge-code-box').hidden,true);assert.equal(h.el('bridge-remember').checked,false);
});
