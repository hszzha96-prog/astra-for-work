(function () {
  'use strict';
  const reader = globalThis.StarlinkSourceReader;
  if (!reader || !reader.isSourcePage(location.href) || window.top !== window) return;
  let activeRead = false, generation = 0, activeController = null, firstTimer = null, followupTimer = null;
  function hint() {
    if (!reader.isSourcePage(location.href)) return;
    chrome.runtime.sendMessage({type: 'STARLINK_SOURCE_HINT'}).catch(() => {});
  }
  function schedule() {
    clearTimeout(firstTimer); clearTimeout(followupTimer);
    firstTimer = setTimeout(hint, 1200);
    followupTimer = setTimeout(hint, 4000);
  }
  // Only trusted user gestures trigger a reread hint; no DOM text is extracted.
  for (const eventName of ['click', 'change', 'keydown']) document.addEventListener(eventName, event => {
    if (event.isTrusted) schedule();
  }, {capture: true, passive: true});
  window.addEventListener('focus', schedule, {passive: true});
  window.addEventListener('online', schedule, {passive: true});
  window.addEventListener('pageshow', schedule, {passive: true});
  document.addEventListener('visibilitychange', () => { if (!document.hidden) schedule(); });
  window.addEventListener('pagehide', () => {
    generation++; activeController?.abort(); clearTimeout(firstTimer); clearTimeout(followupTimer);
  });
  const writer = globalThis.StarlinkSourceWriter;
  let activeWrite = false;
  const WRITE_KEYS = ['type', 'requestId', 'taskId', 'completed', 'expectedUserId'];
  // Completion writes come only from this extension's background worker, never
  // from the page. One write at a time; the writer itself fixes URL and body.
  function handleWrite(message, sendResponse) {
    if (!writer || typeof message.requestId !== 'string' || message.requestId.length > 100 ||
        Object.keys(message).some(key => !WRITE_KEYS.includes(key))) return false;
    if (activeWrite || !reader.isSourcePage(location.href)) {
      sendResponse({ok: false, state: 'busy', requestId: message.requestId}); return false;
    }
    activeWrite = true; const ownGeneration = generation, controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);
    writer.setCompleted({taskId: message.taskId, completed: message.completed, expectedUserId: message.expectedUserId,
      pageUrl: location.href, signal: controller.signal}).then(result => {
      // A write may already have reached the source; report its real outcome.
      sendResponse({...result, navigated: ownGeneration !== generation, requestId: message.requestId});
    }).catch(() => sendResponse({ok: false, state: 'source_error', requestId: message.requestId}))
      .finally(() => {clearTimeout(timeout); activeWrite = false;});
    return true;
  }
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (sender.id === chrome.runtime.id && !sender.tab && message && message.type === 'STARLINK_WRITE_COMPLETION') return handleWrite(message, sendResponse);
    if (sender.id !== chrome.runtime.id || sender.tab || !message || message.type !== 'STARLINK_READ_SOURCE' ||
        typeof message.requestId !== 'string' || message.requestId.length > 100 ||
        Object.keys(message).some(key => !['type', 'requestId'].includes(key))) return false;
    if (activeRead || !reader.isSourcePage(location.href)) {
      sendResponse({ok: false, state: 'source_error', requestId: message.requestId}); return false;
    }
    activeRead = true; const ownGeneration = generation;
    activeController = new AbortController();
    const timeout = setTimeout(() => activeController?.abort(), 10000);
    reader.readSource({pageUrl: location.href, signal: activeController.signal}).then(result => {
      if (ownGeneration !== generation || !reader.isSourcePage(location.href)) {
        sendResponse({ok: false, state: 'source_error', requestId: message.requestId});
      } else sendResponse({...result, requestId: message.requestId});
    }).catch(() => sendResponse({ok: false, state: 'source_error', requestId: message.requestId}))
      .finally(() => {clearTimeout(timeout); activeRead = false; activeController = null;});
    return true;
  });
  // Readiness wakes the background only. An unpaired installation never fetches.
  hint();
})();
