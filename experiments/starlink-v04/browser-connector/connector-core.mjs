/* Network/scheduling core: dependencies are injected for offline contract tests.
   Tokens and source account IDs are never included in publicStatus(). */
export const SOURCE_ORIGIN = 'https://zzz-to-do.hszzha96.chatgpt.site';
export const SOURCE_URL = SOURCE_ORIGIN + '/api/tasks';
export const LOCAL_ORIGIN = 'http://127.0.0.1:8766';
export const DESKTOP_ORIGIN = 'http://127.0.0.1:8771';
export const WRITE_LIMIT_PER_MINUTE = 12;
const WRITE_STATES = new Set(['not_ready', 'busy', 'rate_limited', 'source_closed', 'source_error', 'login_required', 'task_missing', 'conflict', 'account_changed', 'invalid_request', 'unsupported']);
export const SESSION_KEY = 'starlinkReadonlySessionV1';
export const DEVICE_KEY = 'starlinkRememberedDeviceV1';
export const ALARM_NAME = 'starlink-readonly-poll';
export const FIXED_SOURCE_STATES = new Set(['source_closed', 'login_required', 'source_error']);
const PUBLIC_STATES = new Set(['pairing_required', 'pairing_rejected', 'paired', 'reconnecting', 'source_closed', 'login_required', 'source_error', 'local_offline', 'approval_required', 'synced', 'account_changed', 'local_rejected']);

export function isSourcePage(value) {
  try { const u = new URL(value); return u.origin === SOURCE_ORIGIN && u.pathname === '/' && !u.username && !u.password; }
  catch (_) { return false; }
}
export function isSourceSender(sender, extensionId) {
  return Boolean(sender && sender.id === extensionId && sender.frameId === 0 &&
    sender.tab && Number.isInteger(sender.tab.id) && isSourcePage(sender.url) && isSourcePage(sender.tab.url));
}
export function isPopupSender(sender, extensionId) {
  return Boolean(sender && sender.id === extensionId && !sender.tab && sender.url === `chrome-extension://${extensionId}/popup.html`);
}
// Only a top-level page served by the local desktop server may ask for a write.
export function isDesktopSender(sender) {
  try {
    return Boolean(sender && !sender.id && sender.origin === DESKTOP_ORIGIN && new URL(sender.url).origin === DESKTOP_ORIGIN &&
      (sender.frameId === undefined || sender.frameId === 0));
  } catch (_) { return false; }
}
// Starlink IDs look like "zzz-to-do:<namespace>::<source id>"; the source only knows the last part.
export function sourceTaskId(value) {
  if (typeof value !== 'string' || value.length > 300) return null;
  let raw = value;
  if (value.includes('::')) {
    if (!value.startsWith('zzz-to-do:')) return null;
    raw = value.slice(value.lastIndexOf('::') + 2);
  }
  return /^[A-Za-z0-9_-]{1,128}$/.test(raw) ? raw : null;
}
export function validateDesktopMessage(message) {
  if (!message || typeof message !== 'object' || Array.isArray(message)) return null;
  const keys = Object.keys(message).sort().join(',');
  if (message.type === 'STATUS' && keys === 'type') return {type: 'STATUS'};
  if (message.type === 'SET_COMPLETED' && keys === 'completed,taskId,type' && typeof message.completed === 'boolean') {
    const taskId = sourceTaskId(message.taskId);
    if (taskId) return {type: 'SET_COMPLETED', taskId, completed: message.completed};
  }
  return null;
}
export function desktopStatus(status) {
  return {state: status?.state || 'pairing_required', lastSyncedAt: status?.lastSyncedAt || null, writable: status?.state === 'synced'};
}
export function validateSnapshot(packet) {
  if (!packet || packet.sourceUrl !== SOURCE_URL || typeof packet.capturedAt !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(packet.capturedAt) || !Number.isFinite(Date.parse(packet.capturedAt)) ||
      !Array.isArray(packet.tasks) || !packet.tasks.length || packet.tasks.length > 10000) return null;
  const users = new Set(), ids = new Set();
  for (const row of packet.tasks) {
    if (!row || typeof row !== 'object' || Array.isArray(row) || typeof row.id !== 'string' || !row.id.trim() || ids.has(row.id) ||
        typeof row.userId !== 'string' || !row.userId.trim()) return null;
    ids.add(row.id); users.add(row.userId);
  }
  return users.size === 1 ? {userId: [...users][0]} : null;
}
export function createDebouncer(callback, {setTimer = setTimeout, clearTimer = clearTimeout} = {}) {
  let first = null, second = null;
  return {
    trigger() {
      if (first !== null) clearTimer(first);
      if (second !== null) clearTimer(second);
      first = setTimer(() => { first = null; callback('settled'); }, 1200);
      second = setTimer(() => { second = null; callback('followup'); }, 4000);
    },
    cancel() { if (first !== null) clearTimer(first); if (second !== null) clearTimer(second); first = second = null; },
  };
}

export function createConnector({session, persistent, fetchLocal, queryTabs, getTab, createSourceTab, sendRead, sendWrite, onStatus, now = () => Date.now(), randomId = () => crypto.randomUUID()}) {
  let state = {state: 'pairing_required'}, epoch = 0, running = null, queued = false, pairingEpoch = null;
  let writing = false, writeTimes = [];
  let openingTab = null;
  const localControllers = new Set();
  let saveChain = Promise.resolve();
  function validCredential(value) {
    return Boolean(value && typeof value.token === 'string' && value.token.length > 0 && value.token.length <= 4096 &&
      (value.remembered === true ? value.expiresAt === null : typeof value.expiresAt === 'string' && Date.parse(value.expiresAt) > now()));
  }
  function credentials(value) {
    const result = {token: value.token, expiresAt: value.expiresAt, remembered: value.remembered === true,
      deviceRemembered: value.remembered === true && value.deviceRemembered === true};
    if (typeof value.sourceUserId === 'string' && value.sourceUserId) result.sourceUserId = value.sourceUserId;
    return result;
  }
  function runtimeCopy(value) {
    const copy = validCredential(value) ? credentials(value) : {};
    copy.state = PUBLIC_STATES.has(value.state) ? value.state : 'pairing_required';
    for (const key of ['tabId', 'lastSyncedAt', 'lastCapturedAt', 'taskCount', 'autoOpenAttempted', 'autoOpenSuppressed', 'deviceRemembered']) {
      if (value[key] !== undefined) copy[key] = value[key];
    }
    return copy;
  }
  function recovered(value) {
    return {...credentials(value), state: 'reconnecting', autoOpenAttempted: false, autoOpenSuppressed: false};
  }
  const ready = (async () => {
    const [sessionValue, localValue] = await Promise.all([session.get(SESSION_KEY), persistent.get(DEVICE_KEY)]);
    const cached = sessionValue?.[SESSION_KEY], saved = localValue?.[DEVICE_KEY];
    if (validCredential(saved) && saved.remembered === true && saved.deviceRemembered === true) {
      state = validCredential(cached) && cached.remembered === true && cached.deviceRemembered === true &&
          cached.token === saved.token && cached.sourceUserId === saved.sourceUserId
        ? runtimeCopy(cached) : recovered(saved);
    } else if (validCredential(cached) && (cached.remembered !== true || cached.deviceRemembered !== true)) {
      state = runtimeCopy(cached);
    }
    // A remembered session without its local credential is never resurrected.
    await persist();
  })();
  function persist() {
    const copy = runtimeCopy(state), ownEpoch = epoch;
    saveChain = saveChain.catch(() => {}).then(async () => {
      if (ownEpoch !== epoch) return;
      let storageError;
      try {
        if (validCredential(copy) && copy.remembered === true && copy.deviceRemembered === true) await persistent.set({[DEVICE_KEY]: credentials(copy)});
        else try {await persistent.remove(DEVICE_KEY);}
          catch (_) {await persistent.set({[DEVICE_KEY]: {forgotten: true}});}
      } catch (error) {storageError = error;}
      if (ownEpoch !== epoch) return;
      try {await session.set({[SESSION_KEY]: copy});} catch (error) {storageError ||= error;}
      if (storageError) throw storageError;
    });
    return saveChain;
  }
  function paired() { return validCredential(state); }
  function publicStatus() {
    return {
      paired: paired(), state: PUBLIC_STATES.has(state.state) ? state.state : 'source_error',
      remembered: paired() && state.remembered === true,
      deviceRemembered: paired() && state.deviceRemembered === true,
      expiresAt: paired() ? state.expiresAt : null,
      sourceTabSelected: Number.isInteger(state.tabId),
      lastSyncedAt: state.lastSyncedAt || null, lastCapturedAt: state.lastCapturedAt || null,
      taskCount: Number.isInteger(state.taskCount) ? state.taskCount : null,
    };
  }
  async function reset(reason = 'pairing_required') {
    await ready; epoch++; queued = false;
    for (const controller of localControllers) controller.abort();
    state = {state: PUBLIC_STATES.has(reason) ? reason : 'pairing_required'};
    await persist(); return publicStatus();
  }
  async function localPost(endpoint, payload, token) {
    // No caller-provided destination, method, redirect or headers are accepted.
    if (!['claim', 'snapshot', 'status', 'check', 'revoke'].includes(endpoint)) throw new Error('fixed_endpoint_only');
    const headers = {'Content-Type': 'application/json', 'Accept': 'application/json'};
    if (token) headers.Authorization = 'Bearer ' + token;
    const controller = new AbortController(); localControllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      return await fetchLocal(LOCAL_ORIGIN + '/api/bridge/' + endpoint, {
        method: 'POST', headers, credentials: 'omit', cache: 'no-store', redirect: 'error', body: JSON.stringify(payload), signal: controller.signal,
      });
    } finally { clearTimeout(timeout); localControllers.delete(controller); }
  }
  async function pair(code) {
    await ready;
    if (typeof code !== 'string' || !code.trim() || code.trim().length > 128) return {ok: false, status: publicStatus(), error: '请输入本机页面显示的配对码。'};
    const ownEpoch = ++epoch; queued = false;
    pairingEpoch = ownEpoch;
    for (const controller of localControllers) controller.abort();
    // Treat replacement as a transaction: the previous valid session remains
    // intact until a complete successful claim is ready to commit. Reads pause
    // during the claim so an old-token 401 cannot cancel its replacement.
    const stale = () => ({ok: false, stale: true, status: publicStatus()});
    try {
      if (ownEpoch !== epoch) return stale();
      const response = await localPost('claim', {code: code.trim()});
      if (ownEpoch !== epoch) return stale();
      if (!response.ok) {
        const retained = paired();
        if (!retained) {state = {state: 'pairing_rejected'}; await persist();}
        if (ownEpoch !== epoch) return stale();
        return {ok: false, status: publicStatus(), error: retained
          ? '新配对未成功，原浏览器会话已保留。配对码只能使用一次；若正在等待确认，请回到本机确认来源账号。更换连接请先生成新码。'
          : '配对码已使用、过期或不可用。请回到本机生成新的配对码后重试。'};
      }
      const data = await response.json();
      if (ownEpoch !== epoch) return stale();
      if (!validCredential(data)) throw new Error('invalid_claim');
      state = {...credentials(data), state: 'paired', autoOpenAttempted: false, autoOpenSuppressed: false};
      await persist();
      if (ownEpoch !== epoch) return stale();
      // Returned status contains no token. Reading begins only after this claim.
      return {ok: true, status: publicStatus()};
    } catch (_) {
      if (ownEpoch !== epoch) return stale();
      const retained = paired();
      if (!retained) {state = {state: 'local_offline'}; await persist();}
      if (ownEpoch !== epoch) return stale();
      return {ok: false, status: publicStatus(), error: retained
        ? '未取得有效的新配对结果，原浏览器会话已保留，将继续尝试读取。请检查本机服务；更换连接需使用新配对码。'
        : '未取得有效配对结果。请检查本机 Starlink 服务，再生成新的配对码重试。'};
    } finally {
      if (pairingEpoch === ownEpoch) pairingEpoch = null;
    }
  }
  async function chooseTab(force = false) {
    const ownEpoch = epoch;
    if (Number.isInteger(state.tabId) && !force) {
      try { const tab = await getTab(state.tabId); return tab && isSourcePage(tab.url) ? tab : null; }
      catch (_) { return null; }
    }
    const tabs = (await queryTabs()).filter(tab => Number.isInteger(tab.id) && isSourcePage(tab.url) && !tab.incognito);
    if (ownEpoch !== epoch) return null;
    tabs.sort((a,b) => Number(Boolean(b.active)) - Number(Boolean(a.active)) || a.id - b.id);
    let tab = tabs[0];
    if (!tab && state.remembered === true && !state.autoOpenAttempted && !state.autoOpenSuppressed && createSourceTab) {
      // The attempt flag lives in session storage, so worker restarts cannot
      // reopen a page the user closed. Browser startup explicitly resets it.
      state.autoOpenAttempted = true; await persist();
      if (ownEpoch !== epoch || !paired()) return null;
      if (!openingTab) openingTab = Promise.resolve().then(() => createSourceTab()).finally(() => {openingTab = null;});
      try { tab = await openingTab; } catch (_) { return null; }
    }
    if (ownEpoch !== epoch || !tab || !Number.isInteger(tab.id) || !isSourcePage(tab.url) || tab.incognito) return null;
    state.tabId = tab.id; await persist(); return tab;
  }
  async function selectSource() {
    await ready;
    if (!paired()) return publicStatus();
    const ownEpoch = ++epoch; queued = false;
    for (const controller of localControllers) controller.abort();
    delete state.tabId; state.autoOpenAttempted = false; state.autoOpenSuppressed = false; state.state = 'paired';
    if (ownEpoch === epoch) await persist();
    return publicStatus();
  }
  async function forgetDevice() {
    await ready;
    const token = paired() ? state.token : null;
    const ownEpoch = ++epoch; queued = false;
    for (const controller of localControllers) controller.abort();
    state = {state: 'pairing_required'};
    let cleared = true;
    try {await persist();} catch (_) {cleared = false;}
    if (ownEpoch !== epoch) return {ok: false, stale: true, status: publicStatus()};
    if (!token) return cleared
      ? {ok: true, status: publicStatus(), message: '本 Chrome 已没有保存的连接授权。'}
      : {ok: false, status: publicStatus(), error: '连接已停止，但本 Chrome 凭据清理失败。请清除扩展数据，并在本机 Starlink 检查撤销授权。'};
    try {
      const response = await localPost('revoke', {}, token);
      if (ownEpoch !== epoch) return {ok: false, stale: true, status: publicStatus()};
      if (response.status === 200) {
        return cleared
          ? {ok: true, status: publicStatus(), message: '已忘记这台电脑并断开；本机授权已撤销。'}
          : {ok: false, status: publicStatus(), error: '本机授权已撤销，读取已停止；本 Chrome 凭据清理未完成，请清除扩展数据。'};
      }
    } catch (_) {}
    if (ownEpoch !== epoch) return {ok: false, stale: true, status: publicStatus()};
    return {ok: false, status: publicStatus(), error: cleared
      ? '本 Chrome 已删除连接凭据，不会自动恢复。本机撤销尚未确认；请在本机 Starlink 手动撤销授权。'
      : '读取已停止，但浏览器凭据清理与本机撤销都未完成。请清除扩展数据，并在本机 Starlink 撤销授权后再启动连接器。'};
  }
  async function disconnect() {return (await forgetDevice()).status;}
  async function browserStartup() {
    await ready; epoch++; queued = false;
    for (const controller of localControllers) controller.abort();
    state = paired() && state.remembered === true ? recovered(state) : {state: 'pairing_required'};
    await persist(); return publicStatus();
  }
  async function checkAuthorization(ownEpoch, token) {
    try {
      const response = await localPost('check', {}, token);
      if (ownEpoch !== epoch || state.token !== token) return false;
      if (response.status === 401 || response.status === 403) {await reset('pairing_required'); return false;}
      if (response.status !== 200) {state.state = response.status >= 500 ? 'local_offline' : 'local_rejected'; await persist(); return false;}
      const data = await response.json();
      if (ownEpoch !== epoch || state.token !== token) return false;
      if (!data || data.accepted !== true) {state.state = 'local_rejected'; await persist(); return false;}
      state.deviceRemembered = state.remembered === true && (data.deviceRemembered === true || data.status?.deviceRemembered === true);
      await persist(); return ownEpoch === epoch && state.token === token && paired();
    } catch (_) {if (ownEpoch === epoch) {state.state = 'local_offline'; await persist();} return false;}
  }
  async function reportSource(fixedState, ownEpoch, token) {
    if (ownEpoch !== epoch || !FIXED_SOURCE_STATES.has(fixedState)) return;
    state.state = fixedState; await persist();
    try {
      if (ownEpoch !== epoch || state.token !== token || !paired()) return;
      const response = await localPost('status', {state: fixedState}, token);
      if (ownEpoch !== epoch) return;
      if (response.status === 401 || response.status === 403) { await reset('pairing_required'); return; }
      if (!response.ok) { state.state = 'local_offline'; await persist(); }
    } catch (_) { if (ownEpoch === epoch) { state.state = 'local_offline'; await persist(); } }
  }
  async function cycle() {
    await ready;
    if (pairingEpoch !== null) return;
    if (!paired()) { if (state.token) await reset('pairing_required'); return; }
    const ownEpoch = epoch, token = state.token;
    if (!await checkAuthorization(ownEpoch, token)) return;
    let tab;
    try { tab = await chooseTab(); } catch (_) { tab = null; }
    if (ownEpoch !== epoch) return;
    if (!tab) { await reportSource('source_closed', ownEpoch, token); return; }
    const requestId = randomId();
    let result;
    try { result = await sendRead(tab.id, {type: 'STARLINK_READ_SOURCE', requestId}); }
    catch (_) { if (ownEpoch === epoch) await reportSource('source_error', ownEpoch, token); return; }
    if (ownEpoch !== epoch || state.tabId !== tab.id) return;
    // A navigation can occur without a response event reaching this worker yet.
    try { const current = await getTab(tab.id); if (!current || !isSourcePage(current.url)) return await reportSource('source_closed', ownEpoch, token); }
    catch (_) { return await reportSource('source_closed', ownEpoch, token); }
    if (ownEpoch !== epoch || !result || result.requestId !== requestId) return;
    if (!result.ok) {
      const errorState = result.state === 'login_required' ? 'login_required' : 'source_error';
      await reportSource(errorState, ownEpoch, token);
      return;
    }
    const packet = result.snapshot, identity = validateSnapshot(packet);
    if (!identity || Date.parse(packet.capturedAt) > now() + 60000 ||
        (state.lastCapturedAt && Date.parse(packet.capturedAt) < Date.parse(state.lastCapturedAt))) {
      await reportSource('source_error', ownEpoch, token); return;
    }
    if (state.sourceUserId && state.sourceUserId !== identity.userId) {
      await reportSource('source_error', ownEpoch, token);
      if (ownEpoch === epoch) await reset('account_changed');
      return;
    }
    if (ownEpoch !== epoch) return;
    state.sourceUserId = identity.userId; await persist();
    try {
      if (ownEpoch !== epoch || state.token !== token || !paired()) return;
      const response = await localPost('snapshot', {sourceUrl: SOURCE_URL, capturedAt: packet.capturedAt, tasks: packet.tasks}, token);
      if (ownEpoch !== epoch) return;
      if (response.status === 401 || response.status === 403) { await reset('pairing_required'); return; }
      if (response.status === 200 || response.status === 202) {
        const data = await response.json();
        if (ownEpoch !== epoch || state.token !== token) return;
        if (state.remembered === true && (data?.deviceRemembered === true || data?.status?.deviceRemembered === true)) state.deviceRemembered = true;
      }
      if (response.status === 202) {
        state.state = 'approval_required'; state.lastCapturedAt = packet.capturedAt;
      } else if (response.status === 200) {
        state.state = 'synced'; state.lastCapturedAt = packet.capturedAt;
        state.lastSyncedAt = new Date(now()).toISOString(); state.taskCount = packet.tasks.length;
      } else { state.state = response.status === 409 ? 'local_rejected' : 'local_offline'; }
      await persist();
    } catch (_) { if (ownEpoch === epoch) { state.state = 'local_offline'; await persist(); } }
  }
  function requestRead() {
    if (running) { queued = true; return running; }
    running = (async () => {
      do { queued = false; await cycle(); } while (queued);
      return publicStatus();
    })().finally(() => { running = null; });
    if (onStatus) void running.then(status => { try { onStatus(status); } catch (_) {} }, () => {});
    return running;
  }
  // Completion write: only after pairing, account approval and a successful
  // sync; re-checks the local grant first and always names the approved
  // account so the tab refuses to write into a different one.
  async function requestCompletion({taskId, completed} = {}) {
    await ready;
    const fail = error => ({ok: false, error: WRITE_STATES.has(error) ? error : 'source_error', status: publicStatus()});
    if (!sendWrite) return fail('unsupported');
    if (typeof taskId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(taskId) || typeof completed !== 'boolean') return fail('invalid_request');
    if (pairingEpoch !== null || writing) return fail('busy');
    if (!paired() || !state.sourceUserId || state.state !== 'synced') return fail('not_ready');
    const t = now(); writeTimes = writeTimes.filter(x => t - x < 60000);
    if (writeTimes.length >= WRITE_LIMIT_PER_MINUTE) return fail('rate_limited');
    writing = true; writeTimes.push(t);
    try {
      const ownEpoch = epoch, token = state.token, expectedUserId = state.sourceUserId;
      if (!await checkAuthorization(ownEpoch, token)) return fail('not_ready');
      let tab;
      try { tab = await chooseTab(); } catch (_) { tab = null; }
      if (ownEpoch !== epoch || !paired()) return fail('not_ready');
      if (!tab) return fail('source_closed');
      const requestId = randomId();
      let result;
      try { result = await sendWrite(tab.id, {type: 'STARLINK_WRITE_COMPLETION', requestId, taskId, completed, expectedUserId}); }
      catch (_) { return fail('source_error'); }
      if (!result || result.requestId !== requestId) return fail('source_error');
      if (!result.ok) {
        if (result.state === 'account_changed' && ownEpoch === epoch) await reset('account_changed');
        return fail(result.state);
      }
      // The source has changed (or already matched). Read it back right away so
      // the local ledger, not this reply, stays the record of what happened.
      void requestRead();
      return {ok: true, unchanged: result.unchanged === true, completed, status: publicStatus()};
    } finally { writing = false; }
  }
  async function sourceHint(sender, extensionId) {
    await ready;
    if (!isSourceSender(sender, extensionId) || !paired() ||
        (Number.isInteger(state.tabId) && state.tabId !== sender.tab.id)) return false;
    return true;
  }
  async function tabChanged(tabId) {
    await ready;
    if (state.tabId === tabId) { epoch++; queued = false; for (const controller of localControllers) controller.abort(); return true; }
    return false;
  }
  async function tabClosed(tabId) {
    await ready;
    if (state.tabId !== tabId) return false;
    epoch++; queued = false; state.autoOpenSuppressed = true;
    for (const controller of localControllers) controller.abort();
    await persist(); return true;
  }
  return Object.freeze({ready, pair, reset, disconnect, forgetDevice, browserStartup, requestRead, requestCompletion, selectSource, sourceHint, tabChanged, tabClosed,
    status: async () => { await ready; return publicStatus(); }});
}
