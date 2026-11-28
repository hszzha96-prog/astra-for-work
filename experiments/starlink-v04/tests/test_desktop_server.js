'use strict';
// Desktop server contract: SIMULATED upstream on a temporary loopback port.
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {createServer} = require('../desktop/serve.cjs');

const listen = server => new Promise(r => server.listen(0, '127.0.0.1', () => r(server.address().port)));
function get(port, pathname, host = `127.0.0.1:${port}`, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({host: '127.0.0.1', port, path: pathname, method, headers: {Host: host}}, res => {
      let body = ''; res.on('data', c => {body += c;}); res.on('end', () => resolve({status: res.statusCode, headers: res.headers, body}));
    });
    req.on('error', reject); req.end();
  });
}
const at = '2030-01-01T16:30:00.000Z';
const view = {sourceKind: 'native_export', asOf: at, tasks: [{id: 'zzz-to-do:owner::SIMULATED-1', title: 'SIMULATION task', status: 'pending',
  completedAt: null, notes: 'SIMULATED_PRIVATE', link: 'SIMULATED_PRIVATE',
  visualAssessment: {sector: 'study', u: 1, i: 1, b: 0, revision: 1, confirmedAt: at, purpose: 'operational_current'}}], annotations: []};

async function setup({upstreamUp = true, file = true} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'starlink-desk-'));
  const dataFile = path.join(dir, 'design-view.json');
  if (file) fs.writeFileSync(dataFile, JSON.stringify({schemaVersion: 1, tasks: [], fromFile: true}));
  const upstream = http.createServer((req, res) => {
    const body = req.url === '/api/view?mode=real' ? view
      : req.url === '/api/bridge/status' ? {extensionOrigin: 'chrome-extension://' + 'b'.repeat(32), tokenExpiresAt: 'SIMULATED_PRIVATE'} : null;
    res.writeHead(body ? 200 : 404, {'Content-Type': 'application/json'}); res.end(JSON.stringify(body || {}));
  });
  const upPort = await listen(upstream);
  if (!upstreamUp) await new Promise(r => upstream.close(r));
  const server = createServer({port: 0, upstream: `http://127.0.0.1:${upPort}`, dataFile});
  const port = await listen(server);
  // The real server pins its Host allow-list to the listening port; rebuild with it.
  server.close();
  const real = createServer({port, upstream: `http://127.0.0.1:${upPort}`, dataFile});
  await new Promise(r => real.listen(port, '127.0.0.1', r));
  return {port, close: () => {real.close(); if (upstreamUp) upstream.close();}};
}

test('serves the page, a live projected view and the extension ID only', async () => {
  const s = await setup();
  try {
    const page = await get(s.port, '/');
    assert.equal(page.status, 200); assert.match(page.headers['content-type'], /text\/html/);
    assert.match(page.headers['content-security-policy'], /frame-ancestors 'none'/);
    const v = await get(s.port, '/design-view.json');
    assert.equal(v.status, 200); assert.equal(v.headers['x-starlink-source'], 'live');
    const json = JSON.parse(v.body);
    assert.equal(json.tasks[0].id, 'zzz-to-do:owner::SIMULATED-1'); assert.ok(json.tasks[0].star);
    assert.equal(v.body.includes('SIMULATED_PRIVATE'), false);
    const e = await get(s.port, '/extension.json');
    assert.deepEqual(JSON.parse(e.body), {extensionId: 'b'.repeat(32)});
  } finally { s.close(); }
});

test('private data files, other paths, other hosts and writes are refused', async () => {
  const s = await setup();
  try {
    for (const p of ['/data/bridge-account.json', '/../data/bridge-device.json', '/serve.cjs', '/api/view?mode=real', '/%2e%2e/data/real-state.json'])
      assert.equal((await get(s.port, p)).status, 404, p);
    assert.equal((await get(s.port, '/design-view.json', 'evil.example')).status, 403);
    assert.equal((await get(s.port, '/design-view.json', `evil.example:${s.port}`)).status, 403);
    assert.equal((await get(s.port, '/design-view.json', `127.0.0.1:${s.port}`, 'POST')).status, 405);
  } finally { s.close(); }
});

test('falls back to the exported file when Starlink is not running', async () => {
  const s = await setup({upstreamUp: false});
  try {
    const v = await get(s.port, '/design-view.json');
    assert.equal(v.headers['x-starlink-source'], 'file'); assert.equal(JSON.parse(v.body).fromFile, true);
    assert.deepEqual(JSON.parse((await get(s.port, '/extension.json')).body), {extensionId: null});
  } finally { s.close(); }
  const none = await setup({upstreamUp: false, file: false});
  try { assert.equal((await get(none.port, '/design-view.json')).status, 503); } finally { none.close(); }
});

test('upstream must stay on loopback', () => {
  assert.throws(() => createServer({upstream: 'http://evil.example:8766'}));
  assert.throws(() => createServer({upstream: 'http://localhost:8766'}));
});
