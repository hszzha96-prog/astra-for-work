'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');
const {randomUUID} = require('node:crypto');
const {setTimeout: delay} = require('node:timers/promises');
const {layout} = require('./web/task-projection.js');

// Reuse the same projector as the on-screen star map. Only the fields below
// cross the boundary between the private task ledger and a local design tool.
function score(record) {
  if (!record) return null;
  const {sector, u, i, b, revision, confirmedAt} = record;
  return {sector, u, i, b, revision, confirmedAt};
}
function designView(view, now = new Date()) {
  if (view?.sourceKind !== 'native_export' || !Array.isArray(view.tasks)) {
    throw new Error('本机未返回真实待办视图。');
  }
  const todaySgt = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Singapore'}).format(now);
  const stars = new Map(layout(view.tasks, {todaySgt}).map(p => [p.id, p]));
  const annotations = new Map((view.annotations || []).map(a => [a.id, a]));
  const tasks = view.tasks.map(t => {
    const p = stars.get(t.id), a = t.visualAssessment;
    return {
      id: t.id, title: t.title, status: t.status, present: t.presentInLatestSnapshot !== false,
      scheduledToday: t.scheduledToday === true, completedAt: t.completedAt ?? null,
      updatedAt: t.updatedAt ?? null, displayDate: t.displayDate?.taskDate ?? null,
      displayDateNeedsReview: t.displayDate?.stale === true,
      assessment: score(a), firstAssessment: score(annotations.get(t.id)?.firstConfirmed),
      assessmentNeedsReview: a?.stale === true,
      star: p ? {orbit: p.orbit, categoryAngle: p.angle, displayRadius: p.displayRadius,
        displayAngle: p.displayAngle, coordinates: p.displayCoordinates, lit: p.lit} : null,
    };
  });
  return {schemaVersion: 1, source: 'zzz-to-do', timezone: 'Asia/Singapore', todaySgt,
    exportedAt: now.toISOString(), snapshotAt: view.asOf ?? null, taskCount: tasks.length,
    starCount: stars.size, tasks};
}
async function exportOnce() {
  const response = await fetch('http://127.0.0.1:8766/api/view?mode=real',
    {redirect: 'error', signal: AbortSignal.timeout(10000)});
  if (!response.ok) throw new Error('本机读取失败 (HTTP ' + response.status + ')。');
  const view = await response.json();
  const result = designView(view);
  const dir = path.join(__dirname, 'data'), dest = path.join(dir, 'design-view.json');
  await fs.mkdir(dir, {recursive: true, mode: 0o700});
  if (!view.sourceId && result.taskCount === 0) {
    try {await fs.access(dest); return '当前实例尚未导入真实来源，已保留原设计文件。';}
    catch (error) {if (error.code !== 'ENOENT') throw error;}
  }
  const tmp = path.join(dir, '.design-' + randomUUID() + '.tmp');
  try {
    await fs.writeFile(tmp, JSON.stringify(result, null, 2) + '\n', {flag: 'wx', mode: 0o600});
    await fs.rename(tmp, dest);
  } finally {await fs.rm(tmp, {force: true});}
  return `已写入 data/design-view.json（${result.taskCount} 条待办，${result.starCount} 颗星）。`;
}
async function main(args) {
  const watch = args.length === 1 && args[0] === '--watch';
  if (args.length && !watch) throw new Error('用法：node design-export.cjs [--watch]');
  do {
    try {console.log(await exportOnce());}
    catch (error) {if (!watch) throw error; console.error('读取失败，保留上次文件。30 秒后重试。');}
    if (watch) await delay(30000);
  } while (watch);
}
module.exports = {designView};
if (require.main === module) main(process.argv.slice(2)).catch(error => {console.error(error.message); process.exitCode = 1;});
