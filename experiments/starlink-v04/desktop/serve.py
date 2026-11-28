#!/usr/bin/env python3
"""Starlink 桌面服务（只用 macOS 自带的 Python 3，无需 Node.js）。

只监听 127.0.0.1:8771，并校验 Host，只提供：
  /  或 /index.html     页面本身
  /task-projection.js    与星图共用的坐标算法（web/task-projection.js）
  /design-view.js        页面端的字段投影
  /design-view.json      本机 Starlink（8766）的待办视图，裁剪到桌面需要的字段；
                         Starlink 未运行时退回 data/design-view.json
  /extension.json        已配对连接器的扩展 ID（不是密钥）
data/ 里的配对、账号、快照和备注不会被读取或暴露。
"""
import argparse
import json
import re
import subprocess
import sys
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
CSP = ("default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; "
       "connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'")
TASK_FIELDS = ('id', 'title', 'status', 'presentInLatestSnapshot', 'scheduledToday', 'completedAt',
               'updatedAt', 'deletedAt', 'displayDate', 'visualAssessment')
EXT_ORIGIN = re.compile(r'^chrome-extension://([a-p]{32})$')


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


_opener = urllib.request.build_opener(_NoRedirect)


def trim_view(view):
    """Keep only what the desktop projection reads; notes, links and raw source fields stay out."""
    if not isinstance(view, dict) or view.get('sourceKind') != 'native_export' or not isinstance(view.get('tasks'), list):
        raise ValueError('not a real view')
    tasks = [{k: t.get(k) for k in TASK_FIELDS if k in t} for t in view['tasks'] if isinstance(t, dict)]
    annotations = [{'id': a.get('id'), 'firstConfirmed': a.get('firstConfirmed')}
                   for a in view.get('annotations') or [] if isinstance(a, dict)]
    return {'sourceKind': 'native_export', 'asOf': view.get('asOf'), 'tasks': tasks, 'annotations': annotations}


def make_handler(port, upstream, data_file):
    hosts = {'127.0.0.1:%d' % port, 'localhost:%d' % port}

    def upstream_json(path):
        with _opener.open(upstream + path, timeout=5) as response:
            if response.status != 200:
                raise OSError('upstream %d' % response.status)
            return json.loads(response.read().decode('utf-8'))

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def send(self, status, body, ctype='application/json; charset=utf-8', extra=None):
            if not isinstance(body, bytes):
                body = json.dumps(body, ensure_ascii=False).encode('utf-8')
            self.send_response(status)
            self.send_header('Content-Type', ctype)
            self.send_header('Content-Length', str(len(body)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            self.send_header('Content-Security-Policy', CSP)
            for key, value in (extra or {}).items():
                self.send_header(key, value)
            self.end_headers()
            if self.command != 'HEAD':
                self.wfile.write(body)

        def do_POST(self):
            self.send(405, {'error': '只读服务。'}, extra={'Allow': 'GET'})

        do_PUT = do_PATCH = do_DELETE = do_POST

        def do_HEAD(self):
            self.do_GET()

        def do_GET(self):
            # Host check blocks DNS-rebinding pages from reading the private view.
            if self.headers.get('Host') not in hosts:
                return self.send(403, {'error': '仅允许本机访问。'})
            path = self.path.split('?', 1)[0]
            try:
                if path in ('/', '/index.html'):
                    return self.send(200, (HERE / 'index.html').read_bytes(), 'text/html; charset=utf-8')
                if path == '/task-projection.js':
                    return self.send(200, (ROOT / 'web' / 'task-projection.js').read_bytes(), 'text/javascript; charset=utf-8')
                if path == '/design-view.js':
                    return self.send(200, (HERE / 'design-view.js').read_bytes(), 'text/javascript; charset=utf-8')
                if path == '/design-view.json':
                    try:
                        view = trim_view(upstream_json('/api/view?mode=real'))
                        return self.send(200, view, extra={'X-Starlink-Source': 'live'})
                    except Exception:
                        try:
                            return self.send(200, data_file.read_bytes(), extra={'X-Starlink-Source': 'file'})
                        except OSError:
                            return self.send(503, {'error': '本机 Starlink 未运行，也没有 data/design-view.json。'})
                if path == '/extension.json':
                    try:
                        match = EXT_ORIGIN.match(upstream_json('/api/bridge/status').get('extensionOrigin') or '')
                    except Exception:
                        match = None
                    return self.send(200, {'extensionId': match.group(1) if match else None})
                return self.send(404, {'error': '未找到此资源。'})
            except Exception:
                return self.send(500, {'error': '服务暂时不可用。'})

    return Handler


def create_server(port=8771, upstream='http://127.0.0.1:8766', data_file=None):
    if not re.match(r'^http://127\.0\.0\.1:\d+$', upstream):
        raise ValueError('upstream must be a 127.0.0.1 origin')
    data_file = Path(data_file) if data_file else ROOT / 'data' / 'design-view.json'
    server = ThreadingHTTPServer(('127.0.0.1', port), make_handler(port, upstream, data_file))
    server.daemon_threads = True
    return server


def open_in_chrome(url):
    # 写入要经过 Chrome 里的连接器扩展，所以 macOS 上优先用 Chrome 打开。
    if sys.platform == 'darwin':
        if subprocess.call(['open', '-a', 'Google Chrome', url], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) != 0:
            subprocess.call(['open', url])
    else:
        import webbrowser
        webbrowser.open(url)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description='Starlink 桌面（127.0.0.1:8771）')
    parser.add_argument('--open', action='store_true', help='启动后用 Chrome 打开')
    args = parser.parse_args()
    try:
        server = create_server()
    except OSError:
        print('8771 端口已被占用：桌面可能已经在运行。直接打开 http://127.0.0.1:8771/ 即可。')
        if args.open:
            open_in_chrome('http://127.0.0.1:8771/')
        sys.exit(0)
    print('Starlink 桌面：http://127.0.0.1:8771/　（Control-C 结束）')
    if args.open:
        open_in_chrome('http://127.0.0.1:8771/')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
