"""Read-only display-date enrichment, separate from source and score ledgers.

Dates are explicit local references agreed with the user, never inferred from
task titles, createdAt, dueDate, or completion timestamps by this module.
"""
import copy
from observer import ObserverError, parse_date, parse_time, sgt_date

DATE_BASIS = 'user_referenced_task_date'
DATE_BASIS_LABEL = '任务标注日期（用户明确确认）'
# Accept prior local ledgers without rewriting their recorded reference label.
ACCEPTED_DATE_LABELS = {DATE_BASIS_LABEL, '任务标注日期（本轮对话约定）'}
PURPOSE = 'display_date_reference'


class DisplayDateError(ValueError):
    def __init__(self, message, status=409):
        super().__init__(message)
        self.status = status


def validate_display_dates(view, ledger):
    if ledger is None:
        return {}, 0
    if (not isinstance(ledger, dict) or type(ledger.get('schemaVersion')) is not int or ledger['schemaVersion'] != 1
            or type(ledger.get('revision')) is not int or ledger['revision'] < 1
            or not isinstance(ledger.get('sourceId'), str) or not ledger['sourceId'].strip()
            or ledger.get('purpose') != PURPOSE or not isinstance(ledger.get('entries'), list)):
        raise DisplayDateError('任务标注日期文件格式无效；原始日期与科研记录未改动。')
    if (ledger.get('sourceId') != view.get('sourceId')
            or ledger.get('sourceKind') != view.get('sourceKind')
            or ledger.get('sourceKind') not in ('native_export', 'simulation')):
        raise DisplayDateError('任务标注日期与当前来源不匹配，不能跨来源合并。')
    if ledger['sourceKind'] == 'simulation' and not ledger.get('sourceId', '').startswith('demo:'):
        raise DisplayDateError('模拟标注日期必须使用独立 demo: 来源。')
    by_id = {}
    for entry in ledger['entries']:
        if not isinstance(entry, dict):
            raise DisplayDateError('每条任务标注日期必须是对象。')
        task_id = entry.get('sourceTaskId')
        title = entry.get('titleAtAssignment')
        if not isinstance(task_id, str) or not task_id.strip() or task_id != task_id.strip():
            raise DisplayDateError('任务标注日期缺少明确的稳定任务 ID。')
        if task_id in by_id:
            raise DisplayDateError('任务标注日期含重复任务 ID，已拒绝合并。')
        if not isinstance(title, str) or not title.strip():
            raise DisplayDateError('任务标注日期缺少登记时的原始标题。')
        if entry.get('dateBasis') != DATE_BASIS or entry.get('dateBasisLabel') not in ACCEPTED_DATE_LABELS:
            raise DisplayDateError('任务标注日期必须明确标记为用户确认的日期，不能冒充截止或创建日期。')
        if not isinstance(entry.get('note'), str) or not entry['note'].strip():
            raise DisplayDateError('任务标注日期需要保留约定说明。')
        try:
            parse_date(entry.get('taskDate'), 'taskDate')
            parse_time(entry.get('assignedAt'), 'assignedAt')
            parse_date(entry.get('assignedDateSgt'), 'assignedDateSgt')
        except ObserverError as exc:
            raise DisplayDateError(str(exc)) from exc
        if entry['assignedDateSgt'] != sgt_date(entry['assignedAt']):
            raise DisplayDateError('标注日期登记时间与新加坡日期不一致。')
        by_id[task_id] = entry
    return by_id, ledger['revision']


def enrich_display_dates(view, ledger=None):
    """Return a deep copy with task.displayDate; never mutate either input.

    A missing reference stays null. A changed title retains the reference as
    evidence but marks it stale, so clients can exclude it from date weighting.
    Status/priority/creation/deadline fields are not changed or used as dates.
    """
    entries, revision = validate_display_dates(view, ledger)
    result = copy.deepcopy(view)
    result['displayDatesRevision'] = revision
    result['displayDateWarnings'] = []
    present = set()
    for task in result.get('tasks', []):
        task_id = task['sourceTaskId']
        present.add(task_id)
        entry = entries.get(task_id)
        task['displayDate'] = None
        if entry:
            stale = task.get('title') != entry['titleAtAssignment']
            task['displayDate'] = {**copy.deepcopy(entry), 'stale': stale,
                'staleReason': '任务标题已变化，请再次确认任务标注日期。' if stale else ''}
            if stale:
                result['displayDateWarnings'].append(f'任务 {task_id} 的标题已变化，原标注日期暂不参与日期显示加权。')
    for task_id in entries.keys() - present:
        result['displayDateWarnings'].append(f'标注日期对应的任务 {task_id} 不在本次来源中，未创建占位任务。')
    return result
