/* 浏览器端的设计视图投影：与 design-export.cjs 的 designView() 输出相同的字段。
   桌面服务（serve.py）只转交裁剪后的本机视图，坐标在页面里用 web/task-projection.js 计算。 */
(function (root) {
  'use strict';
  function score(record) {
    if (!record) return null;
    return {sector: record.sector, u: record.u, i: record.i, b: record.b, revision: record.revision, confirmedAt: record.confirmedAt};
  }
  function designView(view, now, projection) {
    now = now || new Date();
    projection = projection || root.TaskProjection;
    if (!view || view.sourceKind !== 'native_export' || !Array.isArray(view.tasks)) throw new Error('本机未返回真实待办视图。');
    const todaySgt = new Intl.DateTimeFormat('sv-SE', {timeZone: 'Asia/Singapore'}).format(now);
    const stars = new Map(projection.layout(view.tasks, {todaySgt}).map(p => [p.id, p]));
    const annotations = new Map((view.annotations || []).map(a => [a.id, a]));
    const tasks = view.tasks.map(t => {
      const p = stars.get(t.id), a = t.visualAssessment, ann = annotations.get(t.id);
      return {
        id: t.id, title: t.title, status: t.status, present: t.presentInLatestSnapshot !== false,
        scheduledToday: t.scheduledToday === true, completedAt: t.completedAt == null ? null : t.completedAt,
        updatedAt: t.updatedAt == null ? null : t.updatedAt,
        displayDate: t.displayDate && t.displayDate.taskDate != null ? t.displayDate.taskDate : null,
        displayDateNeedsReview: !!(t.displayDate && t.displayDate.stale === true),
        assessment: score(a), firstAssessment: score(ann && ann.firstConfirmed),
        assessmentNeedsReview: !!(a && a.stale === true),
        star: p ? {orbit: p.orbit, categoryAngle: p.angle, displayRadius: p.displayRadius,
          displayAngle: p.displayAngle, coordinates: p.displayCoordinates, lit: p.lit} : null,
      };
    });
    return {schemaVersion: 1, source: 'zzz-to-do', timezone: 'Asia/Singapore', todaySgt,
      exportedAt: now.toISOString(), snapshotAt: view.asOf == null ? null : view.asOf, taskCount: tasks.length,
      starCount: stars.size, tasks};
  }
  const api = {designView};
  root.StarlinkDesignView = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window === 'undefined' ? globalThis : window);
