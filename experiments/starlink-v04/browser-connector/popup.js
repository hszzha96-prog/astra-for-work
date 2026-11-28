'use strict';
const $ = id => document.getElementById(id);
const labels = {
  pairing_required: '尚未配对，未读取源站', pairing_rejected: '配对未成功', paired: '已配对，正在等待工作台快照',
  reconnecting: '正在验证本机授权，尚未读取原站',
  source_closed: '请打开已选定的 zzz to do 主工作台', login_required: '请在 Chrome 重新登录原站，将自动重试',
  source_error: '来源读取未成功，保留本机已有记录', local_offline: '本机 Starlink 暂时不可达',
  approval_required: '等待你在 Starlink 确认来源账号', synced: '最近一次快照已同步到本机',
  account_changed: '检测到来源账号变化，请重新配对',
  local_rejected: '本机拒绝了此快照，请回到 Starlink 查看来源账号或读取时间问题',
};
let busy = false, paired = false, replacing = false, remembered = false, deviceRemembered = false;
function setBusy(value) {
  busy = value; $('pair').disabled = value || (paired && !replacing);
  $('pair-code').disabled = value;
  $('pair-form').hidden = paired && !replacing;
  if ($('get-code')) $('get-code').hidden = paired && !replacing;
  $('replace-pair').hidden = !paired || replacing;
  $('replace-pair').disabled = value;
  $('cancel-replace').hidden = !paired || !replacing;
  $('cancel-replace').disabled = value;
  $('pair-title').textContent = paired ? (replacing ? '使用新配对码更换连接' : deviceRemembered ? '已记住本 Chrome 个人资料' : '这次浏览器已配对') : '配对这次浏览器会话';
  for (const id of ['read','select','disconnect']) $(id).disabled = value || !paired;
}
function render(status) {
  if (!status) return;
  paired = status.paired === true;
  remembered = paired && status.remembered === true;
  deviceRemembered = remembered && status.deviceRemembered === true;
  if (!paired) replacing = false;
  const isOld = status.state === 'synced' && Date.now() - Date.parse(status.lastSyncedAt || '') > 75000;
  $('state').textContent = isOld ? '等待下一次读取；当前显示上次成功快照' : labels[status.state] || '连接状态暂不可用';
  $('state').dataset.alert = String(['pairing_rejected','source_closed','login_required','source_error','local_offline','account_changed','local_rejected'].includes(status.state));
  $('detail').textContent = status.state === 'approval_required' ? '返回本机 Starlink 确认来源账号。这一步完成前，不会显示为已同步，也不会持久保存恢复凭据。' :
    status.state === 'login_required' ? '请在 Chrome 工作台正常登录原账号。连接器不复制登录信息，同账号登录后会自动重试。' :
    status.state === 'source_closed' ? '你关闭工作台后不会反复重开。可点击“重新选择工作台标签”继续；下次浏览器启动可再次尝试。' :
    paired ? '仅使用一个已选定的 Chrome 主工作台标签。保持原站登录，通常每 30 秒检查一次。' :
      '扩展未取得有效本机配对；不会请求源站待办。';
  $('remember-status').textContent = deviceRemembered
    ? '恢复凭据只保存在本 Chrome 个人资料；重启先验证本机授权，通过后再读取。不会同步到其他设备。'
    : remembered ? '已选择记住，尚待本机确认来源账号；目前仅保存在这次浏览器会话。'
    : '本次会话模式：浏览器重启后需重新配对。需要自动恢复时，请在本机生成配对码前选择“记住这台电脑”。';
  if (status.lastSyncedAt) {
    const time = new Intl.DateTimeFormat('zh-CN',{timeZone:'Asia/Singapore',dateStyle:'short',timeStyle:'medium'}).format(new Date(status.lastSyncedAt));
    $('last-sync').textContent = '上次成功：' + time + '（新加坡）' + (Number.isInteger(status.taskCount) ? '，' + status.taskCount + ' 条任务。' : '。');
  } else $('last-sync').textContent = '尚无成功同步记录。';
  setBusy(busy);
}
async function message(type, extra) {
  try {
    const result = await chrome.runtime.sendMessage({type,...extra});
    if (result && result.stale) return result;
    if (result && result.status) render(result.status);
    if (result && result.error) $('message').textContent = result.error;
    else if (result && result.message) $('message').textContent = result.message;
    return result;
  } catch (_) { $('message').textContent = '连接器暂时不可用，请关闭弹窗后重试。'; return null; }
}
async function action(type, extra) {
  if (busy) return; setBusy(true); $('message').textContent = '';
  try { const result = await message(type, extra); if (type === 'PAIR' && result?.ok) replacing = false; }
  finally {setBusy(false);}
}
$('replace-pair').addEventListener('click', () => {
  if (busy || !paired) return;
  replacing = true; setBusy(false);
  $('message').textContent = '只有更换连接时才需重新配对。请先在本机生成新的配对码；刚才已使用的码不能再次使用。';
  $('pair-code').focus();
});
$('cancel-replace').addEventListener('click', () => {
  if (busy) return;
  replacing = false; $('pair-code').value = ''; $('message').textContent = ''; setBusy(false);
});
$('pair').addEventListener('click', () => {
  if (busy || (paired && !replacing)) return;
  const code = $('pair-code').value.trim();
  $('pair-code').value = '';
  if (!code) {$('message').textContent = '请输入本机 Starlink 提供的配对码。'; return;}
  void action('PAIR',{code});
});
$('read').addEventListener('click', () => {void action('READ_NOW');});
$('select').addEventListener('click', () => {void action('SELECT_SOURCE');});
$('disconnect').addEventListener('click', () => {void action('DISCONNECT');});
$('extension-id').value = chrome.runtime.id;
setBusy(false); void message('STATUS');
const timer = setInterval(() => {if (!busy) void message('STATUS');}, 2000);
window.addEventListener('pagehide', () => {clearInterval(timer); $('pair-code').value = '';});
