'use strict';
/* Starlink 桌面服务。只监听 127.0.0.1:8771，只提供三样东西：
   - 页面本身（/ 或 /index.html）
   - /design-view.json：每次请求时从本机 Starlink（8766）读取并投影成设计字段；
     Starlink 未运行时退回 data/design-view.json 文件
   - /extension.json：已配对扩展的 ID（不是密钥），供页面连接扩展
   data/ 下的配对、账号和快照文件不会被读取或暴露。 */
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const {designView} = require('../design-export.cjs');

const HERE = __dirname;
const DATA_FILE = path.join(HERE, '..', 'data', 'design-view.json');
const PAGE = path.join(HERE, 'index.html');
const EXT_ORIGIN = /^chrome-extension:\/\/([a-p]{32})$/;
const CSP = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

function createServer({port = 8771, upstream = 'http://127.0.0.1:8766', dataFile = DATA_FILE, fetchImpl = fetch} = {}) {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(upstream)) throw new Error('upstream must be a 127.0.0.1 origin');
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);
  async function upstreamJson(pathname) {
    const response = await fetchImpl(upstream + pathname, {redirect: 'error', signal: AbortSignal.timeout(5000)});
    if (!response.ok) throw new Error('upstream ' + response.status);
    return response.json();
  }
  function send(res, status, body, type = 'application/json; charset=utf-8', extra = {}) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, {'Content-Type': type, 'Content-Length': bytes.length, 'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': CSP, ...extra});
    res.end(bytes);
  }
  const server = http.createServer(async (req, res) => {
    try {
      // Host check blocks DNS-rebinding pages from reading the private view.
      if (!hosts.has(req.headers.host || '')) return send(res, 403, {error: '仅允许本机访问。'});
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, {error: '只读服务。'}, undefined, {Allow: 'GET'});
      const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
      if (pathname === '/' || pathname === '/index.html') return send(res, 200, await fs.readFile(PAGE), 'text/html; charset=utf-8');
      if (pathname === '/design-view.json') {
        try {
          return send(res, 200, designView(await upstreamJson('/api/view?mode=real')), undefined, {'X-Starlink-Source': 'live'});
        } catch (_) {
          try { return send(res, 200, await fs.readFile(dataFile), undefined, {'X-Starlink-Source': 'file'}); }
          catch (_) { return send(res, 503, {error: '本机 Starlink 未运行，也没有 data/design-view.json。'}); }
        }
      }
      if (pathname === '/extension.json') {
        try {
          const status = await upstreamJson('/api/bridge/status');
          const match = EXT_ORIGIN.exec(status?.extensionOrigin || '');
          return send(res, 200, {extensionId: match ? match[1] : null});
        } catch (_) { return send(res, 200, {extensionId: null}); }
      }
      return send(res, 404, {error: '未找到此资源。'});
    } catch (_) { return send(res, 500, {error: '服务暂时不可用。'}); }
  });
  return server;
}
module.exports = {createServer};

if (require.main === module) {
  const args = process.argv.slice(2), port = 8771;
  if (args.some(a => a !== '--open')) { console.error('用法：node desktop/serve.cjs [--open]'); process.exit(1); }
  createServer({port}).listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}/`;
    console.log('Starlink 桌面：' + url + '　（Control-C 结束）');
    if (!args.includes('--open')) return;
    // 写入要经过 Chrome 里的连接器扩展，所以 macOS 上优先用 Chrome 打开。
    const {spawn} = require('node:child_process');
    const fallback = () => spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], {stdio: 'ignore', detached: true}).unref();
    if (process.platform !== 'darwin') return fallback();
    const chrome = spawn('open', ['-a', 'Google Chrome', url], {stdio: 'ignore'});
    chrome.on('exit', code => { if (code !== 0) fallback(); });
    chrome.on('error', fallback);
  });
}
