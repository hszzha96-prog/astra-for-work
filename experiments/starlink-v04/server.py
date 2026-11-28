#!/usr/bin/env python3
"""Loopback-only reader. This process never contacts zzz to do or any cloud API."""
import argparse
import hashlib
import json
import mimetypes
import os
import webbrowser
from http.server import HTTPServer, BaseHTTPRequestHandler
from pathlib import Path
from urllib.parse import urlparse, parse_qs
from observer import import_snapshot, make_view, ObserverError, parse_json_bytes, StateFileLock
from annotations import confirm_assessment, enrich_view, AnnotationError
from display_dates import enrich_display_dates, DisplayDateError
from bridge import BrowserBridge, BridgeError

ROOT = Path(__file__).resolve().parent
DATA = ROOT / 'data'
WEB = ROOT / 'web'
MODES = {'real', 'legacy', 'simulation'}
SOURCE_KINDS = {'real': 'native_export', 'legacy': 'legacy_export_unverified', 'simulation': 'simulation'}

def atomic_json(path, data):
    path.parent.mkdir(parents=True, exist_ok=True)
    temp = path.with_suffix('.tmp')
    temp.write_text(json.dumps(data, ensure_ascii=False, indent=2), encoding='utf-8')
    os.replace(temp, path)

class Handler(BaseHTTPRequestHandler):
    # Chrome can pre-open a socket without sending a request. Keep this server
    # serial for ledger safety, but do not let an idle/partial client block it.
    timeout = 2.0

    def log_message(self, fmt, *args):
        pass  # Do not log private payloads or task titles.

    def valid_host(self):
        return self.headers.get('Host') in {f'127.0.0.1:{self.server.server_port}', f'localhost:{self.server.server_port}'}

    def bridge(self):
        if not hasattr(self.server, 'browser_bridge'):
            self.server.browser_bridge = BrowserBridge(DATA)
        return self.server.browser_bridge

    def send(self, status, body, content_type='application/json; charset=utf-8'):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('Content-Type', content_type)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'no-store')
        self.send_header('X-Content-Type-Options', 'nosniff')
        self.send_header('Referrer-Policy', 'no-referrer')
        self.send_header('Content-Security-Policy', "default-src 'self'; connect-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
        if getattr(self, 'cors_origin', None):
            self.send_header('Access-Control-Allow-Origin', self.cors_origin)
            self.send_header('Vary', 'Origin')
            if self.command == 'OPTIONS':
                self.send_header('Access-Control-Allow-Methods', 'POST')
                self.send_header('Access-Control-Allow-Headers', 'Content-Type, Authorization')
                self.send_header('Access-Control-Max-Age', '0')
                if self.headers.get('Access-Control-Request-Private-Network') == 'true':
                    self.send_header('Access-Control-Allow-Private-Network', 'true')
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        self.cors_origin = None
        endpoint = urlparse(self.path).path
        origin = self.headers.get('Origin')
        requested = {part.strip().lower() for part in self.headers.get('Access-Control-Request-Headers', '').split(',') if part.strip()}
        if (not self.valid_host() or endpoint not in {'/api/bridge/claim', '/api/bridge/snapshot', '/api/bridge/status', '/api/bridge/check', '/api/bridge/revoke'}
                or self.headers.get('Access-Control-Request-Method') != 'POST'
                or requested - {'authorization', 'content-type'} or not self.bridge().can_cors(origin, endpoint)):
            return self.send(403, {'error': '不允许该跨来源请求。'})
        self.cors_origin = origin
        return self.send(200, {'allowed': True})

    def do_GET(self):
        if not self.valid_host():
            return self.send(403, {'error': '仅允许本机访问。'})
        url = urlparse(self.path)
        if url.path == '/api/bridge/status':
            try:
                return self.send(200, self.bridge().status())
            except (BridgeError, ValueError, OSError) as exc:
                return self.send(409, {'error': str(exc)})
        if url.path == '/api/rules':
            try:
                rules = (ROOT / 'SCORING_AND_LEARNING_RULES.txt').read_bytes()
            except FileNotFoundError:
                return self.send(404, {'error': '本地评分与学习规则文件尚未提供。'})
            except OSError:
                return self.send(500, {'error': '本地评分与学习规则文件暂时无法读取。'})
            return self.send(200, rules, 'text/plain; charset=utf-8')
        if url.path == '/api/view':
            mode = parse_qs(url.query).get('mode', ['real'])[0]
            if mode not in MODES:
                return self.send(400, {'error': '未知数据来源。'})
            path = DATA / f'{mode}-state.json'
            if not path.exists():
                return self.send(200, {'schemaVersion': 1, 'tasks': [], 'events': [], 'limitations': [], 'sourceKind': SOURCE_KINDS[mode], 'sourceId': None, 'asOf': None, 'annotationsRevision': 0, 'annotations': [], 'displayDatesRevision': 0, 'displayDateWarnings': []})
            try:
                state = json.loads(path.read_text(encoding='utf-8'))
                expected = SOURCE_KINDS[mode]
                if state.get('sourceKind') != expected:
                    return self.send(409, {'error': '数据来源标签不匹配，已阻止展示。请检查本地文件位置。'})
                view = make_view(state)
                if mode in {'real', 'simulation'}:
                    annotation_path = DATA / f'{mode}-annotations.json'
                    ledger = parse_json_bytes(annotation_path.read_bytes()) if annotation_path.exists() else None
                    view = enrich_view(view, ledger)
                else:
                    view['annotationsRevision'] = 0
                    view['annotations'] = []
                    for task in view['tasks']:
                        task['visualAssessment'] = None
                dates_path = DATA / f'{mode}-display-dates.json'
                dates = parse_json_bytes(dates_path.read_bytes()) if dates_path.exists() else None
                view = enrich_display_dates(view, dates)
                return self.send(200, view)
            except (AnnotationError, DisplayDateError) as exc:
                return self.send(exc.status, {'error': str(exc)})
            except (ValueError, OSError, KeyError):
                return self.send(500, {'error': '本地观测文件无法读取，请检查 data 文件夹，原文件未改动。'})
        name = 'index.html' if url.path == '/' else url.path.lstrip('/')
        if name not in {'index.html', 'style.css', 'app.js', 'original-model.js', 'original-scene.js', 'confirmed-scene.js', 'task-projection.js', 'assessment.js', 'assessment.css', 'bridge-ui.js'}:
            return self.send(404, {'error': '未找到此资源。'})
        path = WEB / name
        return self.send(200, path.read_bytes(), (mimetypes.guess_type(path.name)[0] or 'text/plain') + '; charset=utf-8')

    def do_POST(self):
        self.cors_origin = None
        origin = self.headers.get('Origin')
        endpoint = urlparse(self.path).path
        if endpoint.startswith('/api/bridge/'):
            return self.bridge_post(endpoint, origin)
        if not self.valid_host() or self.headers.get('X-Starlink-Local') != '1' or origin != f"http://{self.headers.get('Host')}":
            return self.send(403, {'error': '仅接受同源本机实验页面的确认或导入。'})
        if endpoint not in {'/api/import', '/api/annotations'}:
            return self.send(404, {'error': '不支持此操作。'})
        try:
            size = int(self.headers.get('Content-Length', '0'))
            if size <= 0 or size > 20 * 1024 * 1024:
                raise ValueError('请选择不超过 20MB 的 JSON 文件。')
            if self.headers.get('Content-Type', '').split(';')[0] != 'application/json':
                raise ValueError('只接受 JSON。')
            body = parse_json_bytes(self.rfile.read(size))
            if endpoint == '/api/annotations':
                if not isinstance(body, dict):
                    raise ValueError('评分确认请求必须为对象。')
                mode = body.get('mode', 'real')
                if mode not in {'real', 'simulation'}:
                    raise AnnotationError(400, '只允许本次真实快照或独立模拟记录评分。')
                state_path = DATA / f'{mode}-state.json'
                if not state_path.exists():
                    raise AnnotationError(409, '尚无来源任务，请先导入快照。')
                state = parse_json_bytes(state_path.read_bytes())
                ledger_path = DATA / f'{mode}-annotations.json'
                ledger = parse_json_bytes(ledger_path.read_bytes()) if ledger_path.exists() else None
                updated, response = confirm_assessment(body, state, ledger)
                if updated != ledger:
                    atomic_json(ledger_path, updated)
                return self.send(200, response)
            if not isinstance(body, dict) or not isinstance(body.get('sourceId'), str):
                raise ValueError('来源名称必须是文本。')
            source_id = body['sourceId'].strip()
            if not source_id.startswith('zzz-to-do:') or len(source_id) > 100:
                raise ValueError('来源名称需以 zzz-to-do: 开头，并保持与首次导入一致。')
            if self.bridge().binding:
                raise BridgeError(409, '本连接版已绑定账号，拒绝无账号身份的 JSON 导入；原只读实验版仍可使用文件导入。')
            source_text = body.get('sourceText')
            if not isinstance(source_text, str):
                raise ValueError('缺少原始 JSON 文件内容。')
            source_bytes = source_text.encode('utf-8')
            payload = parse_json_bytes(source_bytes)
            state_path = DATA / 'real-state.json'
            previous = json.loads(state_path.read_text()) if state_path.exists() else None
            sha = hashlib.sha256(source_bytes).hexdigest()
            name = Path(str(body.get('sourceName', 'native-export.json'))).name
            state = import_snapshot(payload, previous, source_id=source_id, source_name=name, source_sha256=sha, source_kind='native_export')
            if previous != state:
                source_path = DATA / 'source' / (sha + '.json')
                source_path.parent.mkdir(parents=True, exist_ok=True)
                source_path.write_bytes(source_bytes)
                atomic_json(state_path, state)
            return self.send(200, {'message': '只读同步完成。'+str(len(state['tasks']))+' 条来源任务已保存在本机；未修改原站。'})
        except (AnnotationError, BridgeError) as exc:
            return self.send(exc.status, {'error': str(exc)})
        except (ObserverError, ValueError, TypeError, KeyError) as exc:
            return self.send(400, {'error': str(exc)})
        except OSError:
            return self.send(500, {'error': '本机写入失败，请检查文件权限或可用空间。'})

    def bridge_post(self, endpoint, origin):
        try:
            if not self.valid_host():
                raise BridgeError(403, '仅允许本机访问。')
            bridge = self.bridge()
            local_paths = {'/api/bridge/pairing', '/api/bridge/approve', '/api/bridge/disconnect'}
            extension_paths = {'/api/bridge/claim', '/api/bridge/snapshot', '/api/bridge/status', '/api/bridge/check', '/api/bridge/revoke'}
            if endpoint in local_paths:
                if origin != f"http://{self.headers.get('Host')}" or self.headers.get('X-Starlink-Local') != '1':
                    raise BridgeError(403, '该操作只能由同源本机页面发起。')
            elif endpoint in extension_paths:
                if not bridge.can_cors(origin, endpoint):
                    raise BridgeError(403, '扩展来源与已配对连接不匹配。')
                self.cors_origin = origin
            else:
                raise BridgeError(404, '不支持此连接操作。')
            size = int(self.headers.get('Content-Length', '0'))
            if self.headers.get('Content-Type', '').split(';')[0] != 'application/json' or size < 2 or size > 20 * 1024 * 1024:
                raise BridgeError(400, '只接受不超过 20MB 的 JSON 请求。')
            body = parse_json_bytes(self.rfile.read(size))
            if endpoint == '/api/bridge/pairing':
                if not isinstance(body, dict) or set(body) - {'rememberDevice'} or type(body.get('rememberDevice', False)) is not bool:
                    raise BridgeError(400, '配对请求仅接受记住此电脑开关。')
                return self.send(200, bridge.start_pairing(body.get('rememberDevice', False)))
            if endpoint == '/api/bridge/claim':
                return self.send(200, bridge.claim(origin, body))
            if endpoint == '/api/bridge/approve':
                return self.send(200, bridge.approve(body))
            if endpoint == '/api/bridge/disconnect':
                if body != {}: raise BridgeError(400, '断开请求不接受附加参数。')
                return self.send(200, bridge.disconnect())
            authorization = self.headers.get('Authorization', '')
            token = authorization[7:] if authorization.startswith('Bearer ') else None
            if endpoint == '/api/bridge/check':
                return self.send(200, bridge.check(origin, token, body))
            if endpoint == '/api/bridge/revoke':
                return self.send(200, bridge.revoke(origin, token, body))
            if endpoint == '/api/bridge/snapshot':
                status, response = bridge.snapshot(origin, token, body)
                return self.send(status, response)
            return self.send(200, bridge.report(origin, token, body))
        except BridgeError as exc:
            return self.send(exc.status, {'error': str(exc)})
        except (ObserverError, ValueError, TypeError, KeyError):
            return self.send(400, {'error': '连接请求结构或时间字段无效，旧数据保持不变。'})
        except OSError:
            if hasattr(self.server, 'browser_bridge'):
                self.server.browser_bridge.state = 'source_error'
            return self.send(500, {'error': '本机保存失败，连接未标记为成功。'})

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--port', type=int, default=8766)
    parser.add_argument('--open', action='store_true')
    args = parser.parse_args()
    lock = StateFileLock(DATA)
    try:
        lock.__enter__()
        server = HTTPServer(('127.0.0.1', args.port), Handler)
    except (ObserverError, OSError) as exc:
        lock.__exit__()
        parser.exit(2, str(exc) + '\n')
    print(f'Starlink 本地实验：http://127.0.0.1:{server.server_port}', flush=True)
    if args.open:
        webbrowser.open(f'http://127.0.0.1:{args.port}')
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        server.server_close()
        lock.__exit__()

if __name__ == '__main__':
    main()
