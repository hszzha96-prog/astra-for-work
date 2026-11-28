'use strict';
// Offline contract tests for the completion write path. Every task, account and
// token is SIMULATED; fetch, tabs and storage are mocks. No live endpoint is used.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const reader = require('../browser-connector/source-reader.js');
const writer = require('../browser-connector/source-writer.js');
const corePromise = import('../browser-connector/connector-core.mjs');
const DIR = path.join(__dirname, '../browser-connector');
const NOW = Date.parse('2030-11-29T02:00:00.000Z');
const EXT = 'a'.repeat(32);
const USER = 'SIMULATED-user-A';
const page = reader.SOURCE_ORIGIN + '/';
const clone = v => JSON.parse(JSON.stringify(v));

function response(status, payload, url) {
  return {status, ok: status >= 200 && status < 300, url, redirected: false,
    headers: {get: () => 'application/json; charset=utf-8'}, text: async () => JSON.stringify(payload), json: async () => clone(payload)};
}
// A tiny simulated workbench: GET /api/tasks and PATCH /api/tasks/{id}.
function source(rows, {patchStatus = 200, patchBody} = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({url, options: clone({...options, signal: undefined})});
    if (options.method === 'GET') return response(200, {tasks: rows}, url);
    const id = decodeURIComponent(url.split('/').pop()), body = JSON.parse(options.body);
    const row = rows.find(r => r.id === id);
    if (patchBody) return response(patchStatus, patchBody(row, body), url);
    if (patchStatus !== 200) return response(patchStatus, {error: 'SIMULATED'}, url);
    row.completedAt = body.completed ? new Date(NOW).toISOString() : null;
    return response(200, {task: row}, url);
  };
  return {calls, fetchImpl, patches: () => calls.filter(c => c.options.method === 'PATCH')};
}
const rows = () => [
  {id: 'SIMULATED-1', userId: USER, title: 'SIMULATED open', completedAt: null, deletedAt: null},
  {id: 'SIMULATED-2', userId: USER, title: 'SIMULATED done', completedAt: '2030-11-28T01:00:00.000Z', deletedAt: null},
  {id: 'SIMULATED-3', userId: USER, title: 'SIMULATED deleted', completedAt: null, deletedAt: '2030-11-28T01:00:00.000Z'},
];

test('completion write is one fixed same-origin PATCH carrying only {completed}', async () => {
  const s = source(rows());
  const result = await writer.setCompleted({taskId: 'SIMULATED-1', completed: true, expectedUserId: USER, pageUrl: page,
    fetchImpl: s.fetchImpl, url: 'https://evil.example/', method: 'DELETE', body: {title: 'x'}});
  assert.equal(result.ok, true); assert.equal(result.unchanged, false);
  assert.deepEqual(Object.keys(result.task).sort(), ['completedAt', 'id']);
  assert.equal(s.calls[0].options.method, 'GET'); assert.equal(s.calls[0].url, reader.SOURCE_URL);
  const [p] = s.patches();
  assert.equal(p.url, reader.SOURCE_ORIGIN + '/api/tasks/SIMULATED-1');
  assert.deepEqual(p.options, {method: 'PATCH', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
    headers: {'Content-Type': 'application/json', 'Accept': 'application/json'}, body: '{"completed":true}'});
  assert.equal(s.calls.length, 2);
});

test('undo sends completed:false and verifies the returned row', async () => {
  const s = source(rows());
  const result = await writer.setCompleted({taskId: 'SIMULATED-2', completed: false, expectedUserId: USER, pageUrl: page, fetchImpl: s.fetchImpl});
  assert.equal(result.ok, true); assert.equal(result.task.completedAt, null);
  assert.equal(s.patches()[0].options.body, '{"completed":false}');
});

test('bad IDs, non-home pages and wrong types never reach the network', async () => {
  for (const taskId of ['', '../tasks', 'a/b', 'a?b', 'a b', 'x'.repeat(129), 42, null]) {
    const s = source(rows());
    assert.equal((await writer.setCompleted({taskId, completed: true, expectedUserId: USER, pageUrl: page, fetchImpl: s.fetchImpl})).state, 'invalid_request');
    assert.equal(s.calls.length, 0);
  }
  for (const pageUrl of [page + 'town', 'https://evil.example/', 'http://zzz-to-do.hszzha96.chatgpt.site/']) {
    const s = source(rows());
    assert.equal((await writer.setCompleted({taskId: 'SIMULATED-1', completed: true, expectedUserId: USER, pageUrl, fetchImpl: s.fetchImpl})).state, 'source_closed');
    assert.equal(s.calls.length, 0);
  }
  const s = source(rows());
  assert.equal((await writer.setCompleted({taskId: 'SIMULATED-1', completed: 'yes', expectedUserId: USER, pageUrl: page, fetchImpl: s.fetchImpl})).state, 'invalid_request');
  assert.equal((await writer.setCompleted({taskId: 'SIMULATED-1', completed: true, expectedUserId: '', pageUrl: page, fetchImpl: s.fetchImpl})).state, 'invalid_request');
  assert.equal(s.calls.length, 0);
});

test('different account, missing or deleted task and already-matching state never PATCH', async () => {
  const cases = [
    [{taskId: 'SIMULATED-1', expectedUserId: 'SIMULATED-user-B'}, 'account_changed'],
    [{taskId: 'SIMULATED-404'}, 'task_missing'],
    [{taskId: 'SIMULATED-3'}, 'task_missing'],
  ];
  for (const [extra, state] of cases) {
    const s = source(rows());
    const r = await writer.setCompleted({completed: true, expectedUserId: USER, pageUrl: page, fetchImpl: s.fetchImpl, ...extra});
    assert.equal(r.ok, false); assert.equal(r.state, state); assert.equal(s.patches().length, 0);
  }
  const s = source(rows());
  const same = await writer.setCompleted({taskId: 'SIMULATED-2', completed: true, expectedUserId: USER, pageUrl: page, fetchImpl: s.fetchImpl});
  assert.equal(same.ok, true); assert.equal(same.unchanged, true); assert.equal(s.patches().length, 0);
});

test('PATCH failures map to fixed states; an unverifiable reply is never reported as success', async () => {
  for (const [status, state] of [[401, 'login_required'], [403, 'login_required'], [404, 'task_missing'], [409, 'conflict'], [500, 'source_error']]) {
    const s = source(rows(), {patchStatus: status});
    assert.equal((await writer.setCompleted({taskId: 'SIMULATED-1', completed: true, expectedUserId: USER, pageUrl: page, fetchImpl: s.fetchImpl})).state, state);
  }
  const bodies = [
    row => ({task: {...row, id: 'SIMULATED-2', completedAt: 'x'}}),
    row => ({task: {...row, userId: 'SIMULATED-user-B', completedAt: 'x'}}),
    row => ({task: {...row, completedAt: null}}),
    () => ({ok: true}),
  ];
  for (const patchBody of bodies) {
    const s = source(rows(), {patchBody});
    assert.equal((await writer.setCompleted({taskId: 'SIMULATED-1', completed: true, expectedUserId: USER, pageUrl: page, fetchImpl: s.fetchImpl})).state, 'source_error');
  }
});

test('desktop sender and message validation accept only the local desktop and two message shapes', async () => {
  const {isDesktopSender, validateDesktopMessage, sourceTaskId, desktopStatus} = await corePromise;
  const ok = {origin: 'http://127.0.0.1:8771', url: 'http://127.0.0.1:8771/', frameId: 0, tab: {id: 3}};
  assert.equal(isDesktopSender(ok), true);
  for (const bad of [{...ok, origin: 'http://localhost:8771'}, {...ok, url: 'https://evil.example/'}, {...ok, origin: 'http://127.0.0.1:8766', url: 'http://127.0.0.1:8766/'},
    {...ok, id: EXT}, {...ok, frameId: 2}, {...ok, url: 'not a url'}, null]) assert.equal(isDesktopSender(bad), false);
  assert.deepEqual(validateDesktopMessage({type: 'STATUS'}), {type: 'STATUS'});
  assert.deepEqual(validateDesktopMessage({type: 'SET_COMPLETED', taskId: 'zzz-to-do:owner::SIMULATED-1', completed: true}),
    {type: 'SET_COMPLETED', taskId: 'SIMULATED-1', completed: true});
  for (const bad of [{type: 'SET_COMPLETED', taskId: 'SIMULATED-1', completed: 'true'}, {type: 'SET_COMPLETED', taskId: 'SIMULATED-1', completed: true, title: 'x'},
    {type: 'SET_COMPLETED', taskId: 'other:ns::SIMULATED-1', completed: true}, {type: 'SET_COMPLETED', taskId: 'zzz-to-do:o::../x', completed: true},
    {type: 'DELETE', taskId: 'SIMULATED-1'}, {type: 'STATUS', x: 1}, [], 'STATUS']) assert.equal(validateDesktopMessage(bad), null);
  assert.equal(sourceTaskId('SIMULATED-1'), 'SIMULATED-1');
  assert.deepEqual(desktopStatus({state: 'synced', lastSyncedAt: 't', token: 'SIMULATED_SECRET', expiresAt: 'x'}), {state: 'synced', lastSyncedAt: 't', writable: true});
  assert.equal(desktopStatus({state: 'approval_required'}).writable, false);
});

// Connector-level harness: a paired, approved, synced connector with mocks.
async function connectorHarness({state = 'synced', checkStatus = 200, writeReply} = {}) {
  const core = await corePromise;
  const token = 'SIMULATED_TOKEN';
  let stored = {[core.SESSION_KEY]: {token, expiresAt: new Date(NOW + 86400000).toISOString(), remembered: false, state, sourceUserId: USER, tabId: 1}};
  const env = {writes: [], reads: [], local: [], statuses: [], time: NOW, tabs: [{id: 1, url: page, active: true}]};
  env.connector = core.createConnector({
    session: {get: async () => clone(stored), set: async v => {stored = {...stored, ...clone(v)};}, remove: async k => {delete stored[k];}},
    persistent: {get: async () => ({}), set: async () => {}, remove: async () => {}},
    now: () => env.time, randomId: () => 'SIMULATED-req-' + (env.writes.length + env.reads.length),
    queryTabs: async () => clone(env.tabs), getTab: async id => clone(env.tabs.find(t => t.id === id)),
    sendRead: async (id, m) => {env.reads.push(m); return {ok: true, requestId: m.requestId, snapshot: {sourceUrl: core.SOURCE_URL, capturedAt: new Date(env.time).toISOString(), tasks: rows()}};},
    sendWrite: async (id, m) => {env.writes.push({id, m: clone(m)}); return writeReply ? writeReply(m) : {ok: true, unchanged: false, requestId: m.requestId, task: {id: m.taskId, completedAt: 'x'}};},
    fetchLocal: async (url, config) => {env.local.push(url); if (url.endsWith('/check')) return response(checkStatus, {accepted: true}, url); return response(200, {}, url);},
    onStatus: s => env.statuses.push(s),
  });
  await env.connector.ready;
  env.stored = () => clone(stored);
  return env;
}
const settle = () => new Promise(r => setTimeout(r, 20));

test('a synced connector checks the local grant, writes with the approved account, then reads back', async () => {
  const env = await connectorHarness();
  const r = await env.connector.requestCompletion({taskId: 'SIMULATED-1', completed: true});
  assert.equal(r.ok, true);
  assert.equal(env.local[0], 'http://127.0.0.1:8766/api/bridge/check');
  assert.deepEqual(env.writes[0].m, {type: 'STARLINK_WRITE_COMPLETION', requestId: env.writes[0].m.requestId, taskId: 'SIMULATED-1', completed: true, expectedUserId: USER});
  assert.equal(JSON.stringify(r).includes('SIMULATED_TOKEN'), false);
  await settle();
  assert.equal(env.reads.length, 1, 'a fresh snapshot is read right after the write');
  assert.ok(env.local.some(u => u.endsWith('/snapshot')));
  assert.ok(env.statuses.length >= 1);
});

test('unpaired, unapproved or locally revoked connectors never send a write', async () => {
  for (const state of ['approval_required', 'source_error', 'pairing_required']) {
    const env = await connectorHarness({state});
    const r = await env.connector.requestCompletion({taskId: 'SIMULATED-1', completed: true});
    assert.equal(r.ok, false); assert.equal(r.error, 'not_ready'); assert.equal(env.writes.length, 0);
  }
  const env = await connectorHarness({checkStatus: 401});
  const r = await env.connector.requestCompletion({taskId: 'SIMULATED-1', completed: true});
  assert.equal(r.error, 'not_ready'); assert.equal(env.writes.length, 0);
  assert.equal((await env.connector.status()).paired, false, 'a revoked grant clears the pairing');
});

test('writes are serialized and rate limited; bad input is refused before the tab', async () => {
  let release;
  const env = await connectorHarness({writeReply: m => new Promise(r => {release = () => r({ok: true, requestId: m.requestId});})});
  const first = env.connector.requestCompletion({taskId: 'SIMULATED-1', completed: true});
  await settle();
  assert.equal((await env.connector.requestCompletion({taskId: 'SIMULATED-2', completed: false})).error, 'busy');
  release(); assert.equal((await first).ok, true);
  assert.equal((await env.connector.requestCompletion({taskId: '../x', completed: true})).error, 'invalid_request');
  const fast = await connectorHarness();
  const results = [];
  for (let i = 0; i < 14; i++) results.push((await fast.connector.requestCompletion({taskId: 'SIMULATED-1', completed: i % 2 === 0})).error || 'ok');
  assert.equal(results.filter(x => x === 'ok').length, 12); assert.equal(results.at(-1), 'rate_limited');
  fast.time += 61000;
  assert.equal((await fast.connector.requestCompletion({taskId: 'SIMULATED-1', completed: true})).ok, true);
});

test('tab-side failures surface as fixed errors; account change stops the connection', async () => {
  for (const state of ['login_required', 'task_missing', 'conflict', 'source_closed', 'weird_state']) {
    const env = await connectorHarness({writeReply: m => ({ok: false, state, requestId: m.requestId})});
    const r = await env.connector.requestCompletion({taskId: 'SIMULATED-1', completed: true});
    assert.equal(r.error, state === 'weird_state' ? 'source_error' : state);
  }
  const wrongId = await connectorHarness({writeReply: () => ({ok: true, requestId: 'other'})});
  assert.equal((await wrongId.connector.requestCompletion({taskId: 'SIMULATED-1', completed: true})).error, 'source_error');
  const changed = await connectorHarness({writeReply: m => ({ok: false, state: 'account_changed', requestId: m.requestId})});
  assert.equal((await changed.connector.requestCompletion({taskId: 'SIMULATED-1', completed: true})).error, 'account_changed');
  assert.equal((await changed.connector.status()).state, 'account_changed');
});

test('content script runs writes only for its own background, one at a time, never from the page', async () => {
  const listeners = {}; let writes = 0, release;
  const win = {addEventListener: (n, fn) => {listeners['window:' + n] = fn;}}; win.top = win;
  vm.runInNewContext(fs.readFileSync(path.join(DIR, 'content-script.js'), 'utf8'), {
    StarlinkSourceReader: {isSourcePage: reader.isSourcePage, readSource: async () => ({ok: false})},
    StarlinkSourceWriter: {setCompleted: () => {writes++; return new Promise(r => {release = r;});}},
    location: {href: page}, window: win, document: {addEventListener: () => {}}, setTimeout, clearTimeout, AbortController,
    chrome: {runtime: {id: EXT, sendMessage: async () => {}, onMessage: {addListener: fn => {listeners.runtime = fn;}}}},
  });
  const msg = {type: 'STARLINK_WRITE_COMPLETION', requestId: 'r1', taskId: 'SIMULATED-1', completed: true, expectedUserId: USER};
  assert.equal(listeners['window:message'], undefined, 'no page postMessage bridge');
  assert.equal(listeners.runtime(msg, {id: 'b'.repeat(32)}, () => {}), false);
  assert.equal(listeners.runtime(msg, {id: EXT, tab: {id: 1}}, () => {}), false);
  assert.equal(listeners.runtime({...msg, url: 'https://evil.example/'}, {id: EXT}, () => {}), false);
  assert.equal(writes, 0);
  let reply = null;
  assert.equal(listeners.runtime(msg, {id: EXT}, r => {reply = r;}), true);
  let busy = null; listeners.runtime({...msg, requestId: 'r2'}, {id: EXT}, r => {busy = r;});
  assert.equal(busy.state, 'busy'); assert.equal(writes, 1);
  release({ok: true, unchanged: false, task: {id: 'SIMULATED-1', completedAt: 'x'}}); await settle();
  assert.equal(reply.ok, true); assert.equal(reply.requestId, 'r1');
});

test('manifest exposes the extension only to the local desktop origin; background validates external senders', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(DIR, 'manifest.json')));
  assert.deepEqual(manifest.externally_connectable, {matches: ['http://127.0.0.1:8771/*']});
  assert.deepEqual(manifest.permissions, ['storage', 'alarms']);
  assert.deepEqual(manifest.content_scripts[0].js, ['source-reader.js', 'source-writer.js', 'content-script.js']);
  const bg = fs.readFileSync(path.join(DIR, 'background.mjs'), 'utf8');
  assert.match(bg, /onMessageExternal\.addListener\(\(message, sender, sendResponse\) => \{\n  if \(!isDesktopSender\(sender\)\) return false;/);
  assert.match(bg, /onConnectExternal\.addListener\(port => \{\n  if \(!isDesktopSender\(port\.sender\)\) \{ port\.disconnect\(\); return; \}/);
  const src = fs.readFileSync(path.join(DIR, 'source-writer.js'), 'utf8');
  assert.equal((src.match(/fetchImpl\(/g) || []).length, 1, 'exactly one write call site');
  assert.doesNotMatch(src, /document\.cookie|DELETE|deleted:|title:/);
});
