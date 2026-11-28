"""Explicit local operational assessments, kept outside source/research ledgers.

This module never writes files. The server persists only the returned annotation
sidecar, after confirmation. No timestamp may be supplied by the caller.
"""
import copy
import re
from observer import digest, sgt_date, utc_now

ANGLES = {'job': 0, 'jd': 30, 'evidence': 330, 'study': 90,
          'creative': 180, 'life': 270, 'tools': 225}
REQUEST_FIELDS = {'mode', 'sourceId', 'sourceTaskId', 'expectedContentHash',
                  'expectedRevision', 'idempotencyKey', 'confirmed', 'assessment'}
ASSESSMENT_FIELDS = {'deliverable', 'sector', 'u', 'i', 'b', 'goal', 'blockedNextStep', 'notes'}
BASIS_FIELDS = ('title', 'project', 'dueDate', 'nextStep', 'notes', 'link')


def assessment_basis_hash(task):
    """Operational state changes change star illumination, not the assessment."""
    return digest({field: task.get(field) for field in BASIS_FIELDS})


class AnnotationError(ValueError):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status


def fail(message, status=400):
    raise AnnotationError(status, message)


def require_text(value, name, *, required=True, maximum=2000):
    if value is None and not required:
        return ''
    if not isinstance(value, str):
        fail(f'{name} 必须为文本。')
    value = value.strip()
    if (required and not value) or len(value) > maximum:
        fail(f'{name} 不能为空或超过 {maximum} 字。' if required else f'{name} 不能超过 {maximum} 字。')
    return value


def validate_ledger(ledger, state):
    if ledger is None:
        return {'schemaVersion': 1, 'sourceId': state['sourceId'], 'sourceKind': state['sourceKind'],
                'revision': 0, 'annotations': {}, 'idempotency': {}}
    if (not isinstance(ledger, dict) or ledger.get('schemaVersion') != 1
            or ledger.get('sourceId') != state['sourceId'] or ledger.get('sourceKind') != state['sourceKind']
            or type(ledger.get('revision')) is not int or ledger['revision'] < 0
            or not isinstance(ledger.get('annotations'), dict) or not isinstance(ledger.get('idempotency'), dict)):
        fail('本地评分文件与来源不匹配或已损坏；原始待办未改动。', 409)
    return ledger


def confirm_assessment(payload, state, ledger=None):
    """Return (new_ledger, response); originals are immutable on success/failure.

    expectedRevision is per task, annotationsRevision is sidecar-global. Exact
    idempotent retries return the original confirmation response and never append.
    """
    if not isinstance(payload, dict) or set(payload) - REQUEST_FIELDS:
        fail('确认请求包含不支持的字段；时间由本机服务生成，不能回填。')
    if payload.get('confirmed') is not True:
        fail('需要明确确认后才能保存评分。')
    mode = payload.get('mode', 'real')
    expected_kind = {'real': 'native_export', 'simulation': 'simulation'}.get(mode)
    if expected_kind is None:
        fail('只允许对本次真实快照或独立模拟记录确认；历史包不可评分。')
    if not isinstance(state, dict) or state.get('sourceKind') != expected_kind:
        fail('评分模式与待办来源不匹配。', 409)
    if mode == 'simulation' and not state.get('sourceId', '').startswith('demo:'):
        fail('模拟评分必须使用 demo: 来源。', 409)
    source_id = require_text(payload.get('sourceId'), '来源名称', maximum=200)
    task_id = require_text(payload.get('sourceTaskId'), '稳定任务 ID', maximum=300)
    if source_id != state.get('sourceId'):
        fail('来源名称发生变化，请重新读取待办。', 409)
    content_hash = payload.get('expectedContentHash')
    if not isinstance(content_hash, str) or not re.fullmatch('[0-9a-f]{64}', content_hash):
        fail('缺少有效的来源内容指纹，请刷新待办。')
    expected_revision = payload.get('expectedRevision')
    if type(expected_revision) is not int or expected_revision < 0:
        fail('expectedRevision 必须为非负整数。')
    request_key = require_text(payload.get('idempotencyKey'), '确认请求标识', maximum=200)
    raw = payload.get('assessment')
    if not isinstance(raw, dict) or set(raw) - ASSESSMENT_FIELDS:
        fail('评分字段无效；不接受历史评分或自填确认时间。')
    assessment = {'deliverable': require_text(raw.get('deliverable'), '预期交付物', maximum=1000),
                  'sector': raw.get('sector')}
    if assessment['sector'] not in ANGLES:
        fail('请选择明确的任务分类。')
    for field, maximum in (('u', 3), ('i', 3), ('b', 1)):
        value = raw.get(field)
        if type(value) is not int or not 0 <= value <= maximum:
            fail(f'{field.upper()} 必须由你选择 0–{maximum} 的整数，不能留空。')
        assessment[field] = value
    assessment['goal'] = require_text(raw.get('goal'), '关联目标', required=assessment['i'] > 0)
    assessment['blockedNextStep'] = require_text(raw.get('blockedNextStep'), '被阻塞的下一步', required=assessment['b'] == 1)
    assessment['notes'] = require_text(raw.get('notes'), '说明', required=False, maximum=4000)
    ledger = validate_ledger(ledger, state)
    request_hash = digest(payload)
    prior_request = ledger['idempotency'].get(request_key)
    if prior_request:
        if prior_request.get('requestHash') != request_hash:
            fail('同一确认标识对应不同内容；请刷新后重新确认。', 409)
        response = copy.deepcopy(prior_request['response'])
        response['duplicate'] = True
        response['message'] = '这次确认已保存；重复提交未产生新版本。'
        return copy.deepcopy(ledger), response
    matching = [task for task in state.get('tasks', []) if task.get('sourceTaskId') == task_id]
    if len(matching) != 1:
        fail('找不到唯一的来源任务，请重新同步。', 404 if not matching else 409)
    task = matching[0]
    if task.get('deletedAt') or task.get('status') == 'deleted' or task.get('presentInLatestSnapshot') is False:
        fail('该任务已删除或不在最新快照中，不能确认入轨。', 409)
    if task.get('contentHash') != content_hash:
        fail('待办内容已变化；请重新查看任务后再确认评分。', 409)
    key = source_id + '::' + task_id
    previous = ledger['annotations'].get(key)
    if (previous.get('revision') if previous else 0) != expected_revision:
        fail('评分已在另一处更新；请刷新后再确认。', 409)
    now = utc_now()
    revision = expected_revision + 1
    latest = {**assessment, 'revision': revision, 'sourceId': source_id, 'sourceTaskId': task_id,
              'sourceContentHash': content_hash, 'confirmedAt': now, 'confirmedDateSgt': sgt_date(now),
              'assessmentBasisHash': assessment_basis_hash(task),
              'sourceSnapshotAt': state.get('lastSnapshotAt'), 'sourceKind': expected_kind,
              'sectorAngle': ANGLES[assessment['sector']],
              'orbitA': 8 - (2 * assessment['u'] + assessment['b']),
              'orbitB': 8 - (assessment['u'] + assessment['i'] + assessment['b']),
              'purpose': 'operational_current', 'pairedResearchEligible': False, 'blindLabel': None}
    latest['displayOrbit'] = latest['orbitB']
    record = {'id': key, 'sourceId': source_id, 'sourceTaskId': task_id, 'revision': revision,
              'firstConfirmed': copy.deepcopy(previous['firstConfirmed']) if previous else copy.deepcopy(latest),
              'latest': latest, 'history': copy.deepcopy(previous['history']) if previous else []}
    record['history'].append(copy.deepcopy(latest))
    result = copy.deepcopy(ledger)
    result['annotations'][key] = record
    result['revision'] += 1
    response = {'message': '已保存本机人工确认；用于当前展示，未改写来源待办或历史科研评分。',
                'annotation': copy.deepcopy(record), 'annotationsRevision': result['revision'], 'duplicate': False}
    result['idempotency'][request_key] = {'requestHash': request_hash, 'response': copy.deepcopy(response)}
    return result, response


def enrich_view(view, ledger=None):
    """Add current visual assessments only; source and research fields stay exact."""
    ledger = validate_ledger(ledger, view)
    result = copy.deepcopy(view)
    result['annotationsRevision'] = ledger['revision']
    result['annotationPurpose'] = 'operational_current'
    result['annotations'] = copy.deepcopy(list(ledger['annotations'].values()))
    for task in result['tasks']:
        key = view['sourceId'] + '::' + task['sourceTaskId']
        record = ledger['annotations'].get(key)
        task['visualAssessment'] = None
        if record:
            latest = record['latest']
            reasons = []
            if latest['assessmentBasisHash'] != assessment_basis_hash(task):
                reasons.append('来源任务已变化，需要再次确认。')
            task['visualAssessment'] = {**copy.deepcopy(latest), 'stale': bool(reasons),
                'staleReason': ' '.join(reasons), 'annotationRevision': record['revision'],
                'sourceAvailable': not bool(task.get('deletedAt') or task.get('status') == 'deleted' or task.get('presentInLatestSnapshot') is False),
                'firstConfirmedAt': record['firstConfirmed']['confirmedAt']}
    return result
