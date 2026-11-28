/* Static ISOLATED-world reader. No cookie API, identity-header extraction, DOM
   task scraping, page messaging, or source mutation exists in this file. */
(function (root) {
  'use strict';
  const SOURCE_ORIGIN = 'https://zzz-to-do.hszzha96.chatgpt.site';
  const SOURCE_URL = SOURCE_ORIGIN + '/api/tasks';
  function isSourcePage(value) {
    try {
      const url = new URL(value);
      return url.origin === SOURCE_ORIGIN && url.pathname === '/' && !url.username && !url.password;
    } catch (_) { return false; }
  }
  function validateTasks(tasks) {
    if (!Array.isArray(tasks) || tasks.length === 0 || tasks.length > 10000) return null;
    const users = new Set(), ids = new Set();
    for (const row of tasks) {
      if (!row || typeof row !== 'object' || Array.isArray(row) ||
          typeof row.id !== 'string' || !row.id.trim() || ids.has(row.id) ||
          typeof row.userId !== 'string' || !row.userId.trim()) return null;
      users.add(row.userId); ids.add(row.id);
    }
    return users.size === 1 ? {userId: [...users][0], tasks} : null;
  }
  async function readSource({fetchImpl = fetch, pageUrl, now = () => Date.now(), signal} = {}) {
    if (!isSourcePage(pageUrl)) return {ok: false, state: 'source_closed'};
    try {
      const response = await fetchImpl(SOURCE_URL, {
        method: 'GET', credentials: 'same-origin', cache: 'no-store', redirect: 'error',
        headers: {'Accept': 'application/json'}, signal,
      });
      if (response.status === 401 || response.status === 403) return {ok: false, state: 'login_required'};
      if (!response.ok || response.redirected || (response.url && response.url !== SOURCE_URL)) return {ok: false, state: 'source_error'};
      const type = response.headers.get('content-type') || '';
      if (!/^application\/json(?:\s*;|$)/i.test(type)) return {ok: false, state: 'source_error'};
      const raw = await response.text();
      if (raw.length > 10 * 1024 * 1024) return {ok: false, state: 'source_error'};
      const payload = JSON.parse(raw);
      const valid = payload && validateTasks(payload.tasks);
      if (!valid) return {ok: false, state: 'source_error'};
      // Preserve every source task field. The userId is checked, never forged.
      return {ok: true, snapshot: {sourceUrl: SOURCE_URL, capturedAt: new Date(now()).toISOString(), tasks: valid.tasks}};
    } catch (_) { return {ok: false, state: 'source_error'}; }
  }
  const api = Object.freeze({SOURCE_ORIGIN, SOURCE_URL, isSourcePage, validateTasks, readSource});
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.StarlinkSourceReader = api;
})(globalThis);
