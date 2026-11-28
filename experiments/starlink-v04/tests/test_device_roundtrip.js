'use strict';
// SYNTHETIC TEST ONLY: actual loopback Python receiver, simulated Chrome storage/tabs/source tasks.
// The Origin below is a test sender only; never sent to any production endpoint.
const test = require('node:test');
const assert = require('node:assert/strict');
const {spawn} = require('node:child_process');
const {createInterface} = require('node:readline');
const path = require('node:path');
const {pathToFileURL} = require('node:url');
const ROOT = path.resolve(__dirname, '..');
const EXTENSION_ORIGIN = 'chrome-extension://' + 'a'.repeat(32);
const SOURCE_PAGE = 'https://zzz-to-do.hszzha96.chatgpt.site/';

function storage() {
  const values = {};
  return {values,
    get: async key => ({[key]: structuredClone(values[key])}),
    set: async value => {Object.assign(values, structuredClone(value));},
    remove: async key => {delete values[key];},
  };
}

test('SYNTHETIC fixture: local receiver process restart and simulated Chrome restart preserve readonly round trip and revocation', {timeout:30000}, async () => {
  const fixture = spawn('python3', [path.join(__dirname, 'device_recovery_fixture.py')], {cwd:ROOT, stdio:['pipe','pipe','pipe']});
  const lines = [], waiting = [];
  let errors = '';
  fixture.stderr.on('data', data => {errors += data;});
  const reader = createInterface({input:fixture.stdout});
  reader.on('line', line => {const value=JSON.parse(line); if(waiting.length)waiting.shift()(value);else lines.push(value);});
  const next = () => lines.length ? Promise.resolve(lines.shift()) : new Promise(resolve => waiting.push(resolve));
  const command = async name => {fixture.stdin.write(JSON.stringify({command:name})+'\n');return next();};
  try {
    const seed = await next();
    assert.equal(seed.simulation, true);
    let base = `http://127.0.0.1:${seed.port}`;
    const tasks = seed.tasks;
    const local = async (endpoint, body) => {
      const response = await fetch(base+'/api/bridge/'+endpoint, {method:'POST', headers:{Origin:base,'Content-Type':'application/json','X-Starlink-Local':'1'},body:JSON.stringify(body)});
      assert.equal(response.status,200);
      return response.json();
    };
    const core = await import(pathToFileURL(path.join(ROOT,'browser-connector/connector-core.mjs')).href);
    const persistent = storage();
    let sourceReads=0, tabId=1;
    const makeConnector = () => core.createConnector({
      session:storage(), persistent,
      queryTabs:async()=>[{id:tabId,url:SOURCE_PAGE}],
      getTab:async id=>{if(id!==tabId)throw Error('old browser tab');return {id,url:SOURCE_PAGE};},
      createSourceTab:async()=>{throw Error('existing source tab should be reused');},
      fetchLocal:async(url,options)=>{
        assert.match(url,/^http:\/\/127\.0\.0\.1:8766\/api\/bridge\/(claim|check|snapshot|status|revoke)$/);
        return fetch(base+new URL(url).pathname,{...options,headers:{...options.headers,Origin:EXTENSION_ORIGIN}});
      },
      sendRead:async(id,message)=>{sourceReads++;assert.equal(id,tabId);return {ok:true,requestId:message.requestId,snapshot:{sourceUrl:SOURCE_PAGE+'api/tasks',capturedAt:new Date().toISOString(),tasks:structuredClone(tasks)}};},
    });
    const before = await command('inspect');
    let connector = makeConnector();
    await connector.ready;
    const code = await local('pairing',{rememberDevice:true});
    assert.equal((await connector.pair(code.code)).ok,true);
    assert.equal(persistent.values[core.DEVICE_KEY],undefined,'unapproved source must not persist browser credential');
    await connector.requestRead();
    let status = await (await fetch(base+'/api/bridge/status')).json();
    assert.equal(status.state,'awaiting_approval');
    await local('approve',{candidateId:status.candidate.id});
    await connector.requestRead();
    assert.ok(persistent.values[core.DEVICE_KEY]);
    assert.equal((await command('inspect')).grantPermissions,'0o600');

    // Actual receiver subprocess restarts, empty browser session storage, new tab ID.
    base = `http://127.0.0.1:${(await command('restart')).port}`;
    tabId=42;
    connector=makeConnector(); await connector.ready;
    assert.notEqual((await connector.status()).state,'synced','a stored success time is not current connectivity');
    await connector.requestRead();
    assert.equal((await connector.status()).state,'synced');
    tasks[0].completedAt=new Date().toISOString();tasks[0].scheduledToday=false;
    await connector.requestRead(); assert.equal((await command('inspect')).status,'completed');

    base = `http://127.0.0.1:${(await command('restart')).port}`;
    tabId=73;connector=makeConnector();await connector.ready;
    tasks[0].completedAt=null;tasks[0].scheduledToday=true;
    await connector.requestRead();
    const after = await command('inspect');
    assert.equal(after.status,'pending');
    assert.equal(after.researchScore,null);
    assert.equal(after.annotationsSha256,before.annotationsSha256);

    // A revoked device never reappears after another server/browser restart.
    await local('disconnect',{});
    base = `http://127.0.0.1:${(await command('restart')).port}`;
    const readsBeforeRevoked=sourceReads;
    connector=makeConnector();await connector.ready;await connector.requestRead();
    assert.equal(sourceReads,readsBeforeRevoked,'local authorization rejection must precede source read');
    assert.equal((await connector.status()).paired,false);
    assert.equal(persistent.values[core.DEVICE_KEY],undefined);
    assert.equal((await command('inspect')).annotationsSha256,before.annotationsSha256);
    assert.equal(errors,'');
  } finally {
    fixture.stdin.write(JSON.stringify({command:'quit'})+'\n');
    fixture.stdin.end();
    await new Promise(resolve=>fixture.once('exit',resolve));
    reader.close();
  }
});
