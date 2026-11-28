import {createConnector, isPopupSender, isSourcePage, isDesktopSender, validateDesktopMessage, desktopStatus, ALARM_NAME, SOURCE_ORIGIN} from './connector-core.mjs';

// Explicitly keep token storage out of all content-script contexts.
const storageReady = Promise.all([
  chrome.storage.session.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}),
  chrome.storage.local.setAccessLevel({accessLevel: 'TRUSTED_CONTEXTS'}),
]);
const session = {
  get: async key => {await storageReady; return chrome.storage.session.get(key);},
  set: async value => {await storageReady; return chrome.storage.session.set(value);},
  remove: async key => {await storageReady; return chrome.storage.session.remove(key);},
};
const persistent = {
  get: async key => {await storageReady; return chrome.storage.local.get(key);},
  set: async value => {await storageReady; return chrome.storage.local.set(value);},
  remove: async key => {await storageReady; return chrome.storage.local.remove(key);},
};
// Open desktop pages (http://127.0.0.1:8771 only) get a "synced" ping so they
// can reload the projected view; no task data travels over this port.
const desktopPorts = new Set();
let lastPushed = null;
function pushStatus(status) {
  if (!status || !status.lastSyncedAt || status.lastSyncedAt === lastPushed) return;
  lastPushed = status.lastSyncedAt;
  for (const port of desktopPorts) { try { port.postMessage({type: 'STARLINK_SYNCED', ...desktopStatus(status)}); } catch (_) { desktopPorts.delete(port); } }
}
const connector = createConnector({
  session, persistent,
  fetchLocal: (url, options) => fetch(url, options),
  queryTabs: () => chrome.tabs.query({url: SOURCE_ORIGIN + '/*'}),
  getTab: id => chrome.tabs.get(id),
  createSourceTab: () => chrome.tabs.create({url: SOURCE_ORIGIN + '/', active: false}),
  sendRead: (id, message) => chrome.tabs.sendMessage(id, message, {frameId: 0}),
  sendWrite: (id, message) => chrome.tabs.sendMessage(id, message, {frameId: 0}),
  onStatus: pushStatus,
});
const run = () => connector.requestRead().catch(() => {});
async function ensureAlarm() {
  const alarm = await chrome.alarms.get(ALARM_NAME);
  if (!alarm || alarm.periodInMinutes !== 0.5) await chrome.alarms.create(ALARM_NAME, {periodInMinutes: 0.5});
}
// Register listeners at the worker's top level; do not depend on global timers
// surviving suspension. Every worker start restores a missing periodic alarm.
chrome.alarms.onAlarm.addListener(alarm => {if (alarm.name === ALARM_NAME) void run();});
chrome.runtime.onInstalled.addListener(() => {void ensureAlarm();});
chrome.runtime.onStartup.addListener(() => {void connector.browserStartup().then(run).catch(() => {}); void ensureAlarm();});
chrome.tabs.onRemoved.addListener(tabId => {void connector.tabClosed(tabId).then(changed => {if (changed) void run();});});
chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.url || change.status === 'loading') void connector.tabChanged(tabId);
  if (change.status === 'complete' && isSourcePage(tab.url)) {
    void connector.sourceHint({id: chrome.runtime.id, frameId: 0, tab, url: tab.url}, chrome.runtime.id)
      .then(allowed => {if (allowed) void run();});
  }
});
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message !== 'object') return false;
  if (message.type === 'STARLINK_SOURCE_HINT' && Object.keys(message).length === 1) {
    connector.sourceHint(sender, chrome.runtime.id).then(allowed => {
      sendResponse({accepted: allowed}); if (allowed) void run();
    }).catch(() => sendResponse({accepted: false}));
    return true;
  }
  if (!isPopupSender(sender, chrome.runtime.id)) return false;
  const allowedKeys = message.type === 'PAIR' ? ['type', 'code'] : ['type'];
  if (Object.keys(message).some(key => !allowedKeys.includes(key))) return false;
  const action = async () => {
    if (message.type === 'STATUS') return {ok: true, status: await connector.status()};
    if (message.type === 'PAIR') {const result = await connector.pair(message.code); if (result.ok) void run(); return result;}
    if (message.type === 'DISCONNECT') return connector.forgetDevice();
    if (message.type === 'READ_NOW') return {ok: true, status: await connector.requestRead()};
    if (message.type === 'SELECT_SOURCE') {await connector.selectSource(); return {ok: true, status: await connector.requestRead()};}
    return {ok: false, error: '不支持此操作。'};
  };
  action().then(sendResponse).catch(() => sendResponse({ok: false, error: '连接器暂时不可用，请关闭弹窗后重试。'}));
  return true;
});
chrome.runtime.onMessageExternal.addListener((message, sender, sendResponse) => {
  if (!isDesktopSender(sender)) return false;
  const request = validateDesktopMessage(message);
  if (!request) { sendResponse({ok: false, error: 'invalid_request'}); return false; }
  const action = request.type === 'STATUS'
    ? connector.status().then(status => ({ok: true, status: desktopStatus(status)}))
    : connector.requestCompletion(request).then(result => ({ok: result.ok, unchanged: result.unchanged === true, error: result.error, status: desktopStatus(result.status)}));
  action.then(sendResponse).catch(() => sendResponse({ok: false, error: 'source_error'}));
  return true;
});
chrome.runtime.onConnectExternal.addListener(port => {
  if (!isDesktopSender(port.sender)) { port.disconnect(); return; }
  desktopPorts.add(port);
  port.onDisconnect.addListener(() => desktopPorts.delete(port));
  void connector.status().then(status => { try { port.postMessage({type: 'STARLINK_STATUS', ...desktopStatus(status)}); } catch (_) {} });
});
void ensureAlarm().catch(() => {});
void connector.ready.then(run).catch(() => {});
// External messages: only the local desktop origin, only STATUS and SET_COMPLETED.
// No cookie, webRequest, scripting, or generic fetch proxy.
