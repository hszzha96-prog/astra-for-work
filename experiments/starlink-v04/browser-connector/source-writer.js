/* Static ISOLATED-world writer. It can change exactly one field of one task:
   the completion state, through the workbench's own PATCH /api/tasks/{id}.
   No caller-provided URL, method, header or body field is accepted. It never
   reads cookies or identity headers; the browser's existing sign-in is used. */
(function (root) {
  'use strict';
  const reader = root.StarlinkSourceReader || (typeof require === 'function' ? require('./source-reader.js') : null);
  const SOURCE_ORIGIN = 'https://zzz-to-do.hszzha96.chatgpt.site';
  const TASK_ID = /^[A-Za-z0-9_-]{1,128}$/;
  const isDone = row => Boolean(row && typeof row.completedAt === 'string' && row.completedAt);

  function taskUrl(taskId) { return SOURCE_ORIGIN + '/api/tasks/' + encodeURIComponent(taskId); }

  async function setCompleted({taskId, completed, expectedUserId, pageUrl, fetchImpl = fetch, signal} = {}) {
    if (!reader || !reader.isSourcePage(pageUrl)) return {ok: false, state: 'source_closed'};
    if (typeof taskId !== 'string' || !TASK_ID.test(taskId) || typeof completed !== 'boolean' ||
        typeof expectedUserId !== 'string' || !expectedUserId) return {ok: false, state: 'invalid_request'};
    // Preflight with the fixed reader: the task must exist, belong to the
    // approved account and not be deleted. Nothing is written otherwise.
    const before = await reader.readSource({fetchImpl, pageUrl, signal});
    if (!before.ok) return {ok: false, state: before.state === 'login_required' ? 'login_required' : 'source_error'};
    const rows = before.snapshot.tasks;
    if (rows[0].userId !== expectedUserId) return {ok: false, state: 'account_changed'};
    const row = rows.find(r => r.id === taskId);
    if (!row || row.deletedAt) return {ok: false, state: 'task_missing'};
    if (isDone(row) === completed) return {ok: true, unchanged: true, task: {id: row.id, completedAt: row.completedAt || null}};
    const url = taskUrl(taskId);
    try {
      const response = await fetchImpl(url, {
        method: 'PATCH', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: {'Content-Type': 'application/json', 'Accept': 'application/json'},
        body: JSON.stringify({completed}), signal,
      });
      if (response.status === 401 || response.status === 403) return {ok: false, state: 'login_required'};
      if (response.status === 404) return {ok: false, state: 'task_missing'};
      if (response.status === 409) return {ok: false, state: 'conflict'};
      if (!response.ok || response.redirected || (response.url && response.url !== url)) return {ok: false, state: 'source_error'};
      const type = response.headers.get('content-type') || '';
      if (!/^application\/json(?:\s*;|$)/i.test(type)) return {ok: false, state: 'source_error'};
      const raw = await response.text();
      if (raw.length > 1024 * 1024) return {ok: false, state: 'source_error'};
      const task = JSON.parse(raw)?.task;
      // The written row must be the same task, same account, in the requested state.
      if (!task || task.id !== taskId || task.userId !== expectedUserId || isDone(task) !== completed) return {ok: false, state: 'source_error'};
      return {ok: true, unchanged: false, task: {id: task.id, completedAt: task.completedAt || null}};
    } catch (_) { return {ok: false, state: 'source_error'}; }
  }
  const api = Object.freeze({TASK_ID, taskUrl, setCompleted});
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StarlinkSourceWriter = api;
})(globalThis);
