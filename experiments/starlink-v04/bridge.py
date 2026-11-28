"""Local authenticated-browser receiver. No outbound network or source writes.

The paired extension is a user-authorized transport, not a cryptographic proof
of source-server identity. Raw userId consistency + explicit account approval
bind the local ledger. Pairing codes and session tokens are held as hashes only.
"""
import copy
import hashlib
import hmac
import json
import os
import re
import secrets
import stat
import tempfile
from datetime import datetime, timedelta, timezone
from pathlib import Path

from observer import (ObserverError, atomic_json, digest, import_snapshot,
                      parse_json_bytes, parse_time, read_json, validate_task)

SOURCE_URL = 'https://zzz-to-do.hszzha96.chatgpt.site/api/tasks'
EXTENSION_ORIGIN = re.compile(r'chrome-extension://[a-p]{32}\Z')
DEVICE_FORMAT = 'starlink-remembered-device'
INVALID_DEVICE_WARNING = '已保存的设备授权无法验证，自动恢复已停用；请在本机重新配对。'
DEVICE_IO_WARNING = '设备授权保存或撤销失败；尚未确认撤销，请检查本机文件权限后重试。'
MESSAGES = {
    'disconnected': '尚未连接浏览器；保留已有本机数据。',
    'pairing': '配对码五分钟内有效，请在专用连接器中粘贴。',
    'paired': '连接器已配对，等待已登录工作台的只读快照。',
    'awaiting_approval': '已读取候选账号快照，请先在本机页面核对并确认账号。',
    'connected': '正在接收已配对浏览器的只读轮询；读取间隔内的短暂变化可能遗漏。',
    'source_closed': '原工作台页面已关闭或暂停；保留最后一次成功读取的数据。',
    'login_required': '原工作台需要正常登录；未复制登录凭证，保留旧数据。',
    'source_error': '原工作台读取或本机接收失败；保留最后一次有效数据。',
    'account_mismatch': '检测到其他账号，已拒绝覆盖本机绑定账号的数据。',
    'session_expired': '本机连接会话已过期，请重新配对；原数据仍保留。',
}


class BridgeError(ValueError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def iso(value):
    return value.astimezone(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def secret_hash(value):
    return hashlib.sha256(value.encode('utf-8')).hexdigest()


def bound_token_hash(token_hash, origin, binding):
    """Bind the verifier to its origin and approved source without a raw token."""
    return secret_hash(json.dumps([token_hash, origin, SOURCE_URL,
        binding['accountHash'], binding['sourceId']], separators=(',', ':')))


class BrowserBridge:
    def __init__(self, data_directory, clock=None):
        self.data = Path(data_directory)
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.pair = None
        self.session = None
        self.pending = None
        self.state = 'disconnected'
        self.last_captured = self.last_received = self.last_changed = None
        self.last_contact = None
        self.last_content_hash = None
        self.task_count = None
        self.device_remembered = False
        self.device_warning = None
        self.device_path = self.data / 'bridge-device.json'
        binding_path = self.data / 'bridge-account.json'
        self.binding = read_json(binding_path) if binding_path.exists() else None
        if self.binding is not None and (not isinstance(self.binding, dict)
                or self.binding.get('sourceUrl') != SOURCE_URL
                or not isinstance(self.binding.get('accountHash'), str)
                or not re.fullmatch('[0-9a-f]{64}', self.binding['accountHash'])
                or not isinstance(self.binding.get('sourceId'), str)
                or not self.binding['sourceId'].startswith('zzz-to-do:')
                or not len('zzz-to-do:') < len(self.binding['sourceId']) <= 100):
            raise BridgeError(409, '本地账号绑定文件无效；请先检查连接目录。')
        self._restore_device()

    def _read_device(self):
        """Only a private, regular, same-user file can restore authorization."""
        try:
            fd = os.open(self.device_path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            # A dangling symlink is invalid, not a missing grant.
            if self.device_path.is_symlink():
                raise ValueError('invalid device file')
            return None
        try:
            info = os.fstat(fd)
            if (not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o600
                    or info.st_uid != os.getuid() or info.st_nlink != 1 or info.st_size > 8192):
                raise ValueError('unsafe device file')
            with os.fdopen(fd, 'rb', closefd=False) as stream:
                record = parse_json_bytes(stream.read(8193))
        finally:
            os.close(fd)
        if (not isinstance(record, dict) or record.get('format') != DEVICE_FORMAT
                or type(record.get('version')) is not int or record['version'] != 1):
            raise ValueError('invalid device schema')
        if record.get('state') == 'revoked':
            if set(record) != {'format', 'version', 'state', 'revokedAt'}:
                raise ValueError('invalid revoked schema')
            parse_time(record['revokedAt'], 'revokedAt')
            return record
        if set(record) != {'format', 'version', 'state', 'sourceUrl', 'sourceId',
                           'accountHash', 'extensionOrigin', 'tokenHash', 'createdAt'}:
            raise ValueError('invalid active schema')
        if (record['state'] != 'active' or not self.binding
                or record['sourceUrl'] != SOURCE_URL
                or record['accountHash'] != self.binding['accountHash']
                or record['sourceId'] != self.binding['sourceId']
                or not isinstance(record['sourceId'], str)
                or not record['sourceId'].startswith('zzz-to-do:')
                or not isinstance(record['extensionOrigin'], str)
                or not EXTENSION_ORIGIN.fullmatch(record['extensionOrigin'])
                or not isinstance(record['tokenHash'], str)
                or not re.fullmatch('[0-9a-f]{64}', record['tokenHash'])):
            raise ValueError('device does not match approved source')
        parse_time(record['createdAt'], 'createdAt')
        self._current()  # Enforce the existing ledger/source isolation on restore.
        return record

    def _restore_device(self):
        try:
            record = self._read_device()
        except (OSError, ValueError, TypeError, KeyError):
            self.device_warning = INVALID_DEVICE_WARNING
            return
        if not record or record['state'] == 'revoked':
            return
        self.session = {'hash': record['tokenHash'], 'origin': record['extensionOrigin'],
            'expires': None, 'remembered': True, 'createdAt': record['createdAt'],
            'boundTo': {'accountHash': record['accountHash'], 'sourceId': record['sourceId']}}
        self.device_remembered = True
        # A recovered credential proves authorization, not a fresh source read.
        self.state = 'paired'

    def _write_device(self, record):
        """Atomic 0600 replacement; no fallible operation follows the commit.

        A revoked tombstone is used instead of deletion so a successful revoke
        cannot leave an older active grant available for the next process.
        """
        name = None
        try:
            self.data.mkdir(parents=True, exist_ok=True)
            fd, name = tempfile.mkstemp(prefix='.bridge-device-', suffix='.tmp', dir=self.data)
            with os.fdopen(fd, 'w', encoding='utf-8') as stream:
                os.fchmod(stream.fileno(), 0o600)
                json.dump(record, stream, ensure_ascii=False, indent=2, allow_nan=False)
                stream.write('\n')
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(name, self.device_path)
        except OSError:
            self.device_warning = DEVICE_IO_WARNING
            raise
        finally:
            if name is not None:
                try:
                    os.unlink(name)
                except OSError:
                    pass  # Cleanup cannot change the committed grant result.

    def _persist_session(self, session=None):
        session = self.session if session is None else session
        if not session or not session.get('remembered') or not self.binding:
            return
        bound_to = {key: self.binding[key] for key in ('accountHash', 'sourceId')}
        if session.get('boundTo') and session['boundTo'] != bound_to:
            raise BridgeError(409, '记住的会话与已批准账号不匹配。')
        verifier = session['hash'] if session.get('boundTo') else bound_token_hash(session['hash'], session['origin'], bound_to)
        self._write_device({'format': DEVICE_FORMAT, 'version': 1, 'state': 'active',
            'sourceUrl': SOURCE_URL, 'sourceId': self.binding['sourceId'],
            'accountHash': self.binding['accountHash'], 'extensionOrigin': session['origin'],
            'tokenHash': verifier, 'createdAt': session['createdAt']})
        session.update(hash=verifier, boundTo=bound_to)
        self.device_remembered = True
        self.device_warning = None

    def _revoke_device(self):
        # Complete the disk transition first. On failure the current session and
        # deviceRemembered stay unchanged; the caller must not report success.
        if self.device_remembered or self.device_warning or os.path.lexists(self.device_path):
            self._write_device({'format': DEVICE_FORMAT, 'version': 1,
                'state': 'revoked', 'revokedAt': iso(self.clock())})
        self.device_remembered = False
        self.device_warning = None

    def _expire(self):
        now = self.clock()
        if self.pair and now >= self.pair['expires']:
            self.pair = None
            if self.state == 'pairing':
                self.state = 'disconnected'
        if self.session and self.session['expires'] is not None and now >= self.session['expires']:
            self.session = self.pending = None
            self.state = 'session_expired'
        if self.pending and now >= self.pending['expires']:
            self.pending = None
            self.state = 'paired' if self.session else 'disconnected'
        if self.state == 'connected' and self.last_contact and now - parse_time(self.last_contact) > timedelta(seconds=90):
            self.state = 'source_error'

    def status(self):
        self._expire()
        candidate = None
        if self.pending:
            candidate = {key: copy.deepcopy(self.pending[key]) for key in
                ('id', 'overlapCount', 'taskCount', 'accountFingerprint', 'sampleTitles')}
            candidate['expiresAt'] = iso(self.pending['expires'])
        return {'state': self.state, 'message': MESSAGES[self.state],
            'paired': self.session is not None, 'boundAccount': self.binding is not None,
            'remembered': bool(self.session and self.session.get('remembered')),
            'deviceRemembered': self.device_remembered, 'deviceWarning': self.device_warning,
            'accountFingerprint': self.binding['accountHash'][:12] if self.binding else None,
            'extensionOrigin': self.session['origin'] if self.session else None,
            'pairingExpiresAt': iso(self.pair['expires']) if self.pair else None,
            'tokenExpiresAt': iso(self.session['expires']) if self.session and self.session['expires'] else None,
            'lastCapturedAt': self.last_captured, 'lastReceivedAt': self.last_received,
            'lastContactAt': self.last_contact,
            'lastChangedAt': self.last_changed, 'taskCount': self.task_count,
            'candidate': candidate, 'realtime': False,
            'transport': 'authenticated_browser_polling'}

    def start_pairing(self, remember_device=False):
        if type(remember_device) is not bool:
            raise BridgeError(400, '记住此电脑必须为明确的开关。')
        self._revoke_device()
        code = secrets.token_urlsafe(18)
        self.session = self.pending = None
        self.pair = {'hash': secret_hash(code), 'expires': self.clock() + timedelta(minutes=5),
                     'attempts': 0, 'remembered': remember_device}
        self.state = 'pairing'
        return {'code': code, 'expiresAt': iso(self.pair['expires'])}

    def claim(self, origin, body):
        self._expire()
        if not isinstance(origin, str) or not EXTENSION_ORIGIN.fullmatch(origin):
            raise BridgeError(403, '仅接受专用浏览器扩展来源。')
        if not isinstance(body, dict) or set(body) != {'code'} or not isinstance(body['code'], str):
            raise BridgeError(400, '需要一次性配对码。')
        if not self.pair:
            raise BridgeError(401, '配对码不存在、已使用或已过期。')
        self.pair['attempts'] += 1
        if not hmac.compare_digest(secret_hash(body['code']), self.pair['hash']):
            if self.pair['attempts'] >= 8:
                self.pair = None
                self.state = 'disconnected'
            raise BridgeError(401, '配对码无效。')
        token = secrets.token_urlsafe(32)
        remembered = self.pair['remembered']
        session = {'hash': secret_hash(token), 'origin': origin,
                   'expires': None if remembered else self.clock() + timedelta(hours=24),
                   'remembered': remembered, 'createdAt': iso(self.clock())}
        # First account confirmation must happen before any persistent grant.
        # For an already approved account, complete persistence before claiming
        # success or returning the plaintext token to the extension.
        self._persist_session(session)
        self.session = session
        self.pair = None
        self.state = 'paired'
        return {'token': token, 'expiresAt': iso(session['expires']) if session['expires'] else None,
                'remembered': remembered, 'deviceRemembered': self.device_remembered}

    def can_cors(self, origin, endpoint):
        self._expire()
        if not isinstance(origin, str) or not EXTENSION_ORIGIN.fullmatch(origin):
            return False
        return endpoint == '/api/bridge/claim' or bool(self.session and origin == self.session['origin'])

    def authorize(self, origin, token):
        self._expire()
        if not self.session or not isinstance(token, str):
            raise BridgeError(401, '连接会话不存在、已断开或已过期。')
        if origin != self.session['origin']:
            raise BridgeError(403, '扩展来源与配对会话不匹配。')
        verifier = secret_hash(token)
        if self.session.get('boundTo'):
            verifier = bound_token_hash(verifier, origin, self.session['boundTo'])
        if not hmac.compare_digest(verifier, self.session['hash']):
            raise BridgeError(401, '连接会话无效。')

    def disconnect(self):
        self._revoke_device()
        self.pair = self.session = self.pending = None
        self.state = 'disconnected'
        return {'disconnected': True, 'status': self.status()}

    def check(self, origin, token, body):
        self.authorize(origin, token)
        if body != {}:
            raise BridgeError(400, '会话检查不接受附加参数。')
        status = self.status()
        return {'accepted': True, 'remembered': status['remembered'],
                'deviceRemembered': status['deviceRemembered'], 'status': status}

    def revoke(self, origin, token, body):
        self.authorize(origin, token)
        if body != {}:
            raise BridgeError(400, '撤销请求不接受附加参数。')
        return self.disconnect()

    def report(self, origin, token, body):
        self.authorize(origin, token)
        if not isinstance(body, dict) or set(body) - {'state', 'message'} or body.get('state') not in ('source_closed', 'login_required', 'source_error'):
            raise BridgeError(400, '不支持的来源状态。')
        self.state = body['state']
        self.pending = None
        self.last_contact = iso(self.clock())
        return {'accepted': True, 'status': self.status()}

    def _current(self):
        path = self.data / 'real-state.json'
        state = read_json(path) if path.exists() else None
        if state and (state.get('sourceKind') != 'native_export' or not state.get('sourceId', '').startswith('zzz-to-do:')):
            raise BridgeError(409, '本机真实来源文件不匹配。')
        if state and self.binding and state['sourceId'] != self.binding['sourceId']:
            raise BridgeError(409, '本机来源名称与绑定账号不匹配。')
        return state

    def _validate_snapshot(self, body):
        if not isinstance(body, dict) or set(body) != {'sourceUrl', 'capturedAt', 'tasks'} or body.get('sourceUrl') != SOURCE_URL:
            raise BridgeError(400, '仅接受固定工作台待办只读接口的快照。')
        try:
            captured = parse_time(body.get('capturedAt'), 'capturedAt')
        except ObserverError as exc:
            raise BridgeError(400, str(exc)) from exc
        if captured > self.clock() + timedelta(seconds=60) or captured < self.clock() - timedelta(minutes=5):
            raise BridgeError(409, '读取时间过旧或超前，请从工作台重新读取。')
        if self.last_captured and captured < parse_time(self.last_captured):
            raise BridgeError(409, '已拒绝较旧的浏览器读取结果。')
        rows = body.get('tasks')
        if not isinstance(rows, list) or not rows or len(rows) > 10000:
            raise BridgeError(400, '需要非空待办数组才能核对账号身份；未创建占位任务。')
        seen = set()
        accounts = set()
        for row in rows:
            try:
                task = validate_task(row)
            except ObserverError as exc:
                raise BridgeError(400, str(exc)) from exc
            if task['id'] in seen:
                raise BridgeError(400, '快照含重复稳定任务 ID。')
            seen.add(task['id'])
            uid = row.get('userId')
            if not isinstance(uid, str) or not uid.strip() or len(uid) > 500:
                raise BridgeError(400, '快照缺少明确账号身份。')
            accounts.add(uid)
        if len(accounts) != 1:
            raise BridgeError(409, '同一快照出现多个账号，已拒绝导入。')
        account_hash = secret_hash(SOURCE_URL + '\0' + next(iter(accounts)))
        content_hash = digest(sorted(rows, key=lambda row: row['id']))
        if self.last_captured and captured == parse_time(self.last_captured) and self.last_content_hash != content_hash:
            raise BridgeError(409, '同一读取时刻出现不同内容，请重新读取。')
        if self.pending:
            pending_time = parse_time(self.pending['wrapper']['capturedAt'])
            if captured < pending_time or (captured == pending_time and self.pending['contentHash'] != content_hash):
                raise BridgeError(409, '候选账号快照读取时间倒退或冲突，请重新读取。')
        return account_hash, content_hash

    def snapshot(self, origin, token, body):
        self.authorize(origin, token)
        account_hash, content_hash = self._validate_snapshot(body)
        if self.binding and account_hash != self.binding['accountHash']:
            self.state = 'account_mismatch'
            self.pending = None
            raise BridgeError(409, MESSAGES[self.state])
        previous = self._current()
        # Validate the whole prospective import before presenting or writing it.
        wrapper = {'format': 'authenticated_browser_snapshot', 'version': 1,
            'timezone': 'Asia/Singapore', 'sourceUrl': SOURCE_URL,
            'capturedAt': body['capturedAt'], 'tasks': copy.deepcopy(body['tasks']), 'accountHash': account_hash}
        source_id = self.binding['sourceId'] if self.binding else previous['sourceId'] if previous else 'zzz-to-do:owner'
        try:
            updated = import_snapshot(wrapper, previous, source_id=source_id,
                observed_at=iso(self.clock()), source_name='authenticated-browser-api-tasks.json',
                allow_browser_snapshot=True)
        except ObserverError as exc:
            raise BridgeError(409, str(exc)) from exc
        if not self.binding:
            prior_ids = {task['sourceTaskId'] for task in previous['tasks']} if previous else set()
            same_candidate = self.pending and self.pending['contentHash'] == content_hash and self.pending['accountHash'] == account_hash and self.pending['baseStateHash'] == digest(previous)
            self.pending = {'id': self.pending['id'] if same_candidate else secrets.token_urlsafe(18),
                'accountHash': account_hash, 'accountFingerprint': account_hash[:12],
                'contentHash': content_hash, 'sourceId': source_id, 'wrapper': wrapper,
                'baseStateHash': digest(previous), 'expires': self.clock() + timedelta(minutes=5),
                'taskCount': len(body['tasks']), 'overlapCount': len(prior_ids & {r['id'] for r in body['tasks']}),
                'sampleTitles': [r['title'] for r in body['tasks'][:3]]}
            self.state = 'awaiting_approval'
            self.last_received = iso(self.clock())
            self.last_contact = self.last_received
            return 202, {'accepted': True, 'changed': False, 'approvalRequired': True, 'status': self.status()}
        changed = self._commit(wrapper, previous, updated)
        return 200, {'accepted': True, 'changed': changed, 'approvalRequired': False, 'status': self.status()}

    def _commit(self, wrapper, previous, updated):
        changed = previous != updated
        if changed:
            atomic_json(self.data / 'source' / (digest(wrapper) + '.json'), wrapper)
            atomic_json(self.data / 'real-state.json', updated)
            self.last_changed = iso(self.clock())
        if self.session and self.session.get('remembered') and not self.device_remembered:
            self._persist_session()
        self.last_captured = wrapper['capturedAt']
        self.last_content_hash = digest(sorted(wrapper['tasks'], key=lambda row: row['id']))
        self.last_received = iso(self.clock())
        self.last_contact = self.last_received
        self.task_count = len(wrapper['tasks'])
        # Approval may have persisted the account binding before a failed state
        # write. A later same-account commit completes that approval, so an old
        # in-memory candidate must not survive and expire the recovered session.
        self.pending = None
        self.state = 'connected'
        return changed

    def approve(self, body):
        self._expire()
        if not isinstance(body, dict) or set(body) != {'candidateId'} or not isinstance(body['candidateId'], str):
            raise BridgeError(400, '需要待确认账号快照标识。')
        if not self.session or not self.pending or body['candidateId'] != self.pending['id']:
            raise BridgeError(409, '待确认快照已变化或过期，请重新读取。')
        previous = self._current()
        if digest(previous) != self.pending['baseStateHash']:
            self.pending = None
            raise BridgeError(409, '本机数据已变化，请重新核对候选账号。')
        candidate = self.pending
        if previous and previous.get('tasks') and candidate['overlapCount'] == 0:
            raise BridgeError(409, '候选账号与已有任务没有任何稳定 ID 重合；请使用独立数据目录，不能覆盖当前已评分来源。')
        try:
            updated = import_snapshot(candidate['wrapper'], previous, source_id=candidate['sourceId'],
                observed_at=iso(self.clock()), source_name='authenticated-browser-api-tasks.json', allow_browser_snapshot=True)
        except ObserverError as exc:
            raise BridgeError(409, str(exc)) from exc
        binding = {'sourceUrl': SOURCE_URL, 'accountHash': candidate['accountHash'],
                   'sourceId': candidate['sourceId'], 'boundAt': iso(self.clock())}
        atomic_json(self.data / 'bridge-account.json', binding)
        self.binding = binding
        changed = self._commit(candidate['wrapper'], previous, updated)
        self.pending = None
        return {'state': 'connected', 'imported': changed, 'status': self.status()}
