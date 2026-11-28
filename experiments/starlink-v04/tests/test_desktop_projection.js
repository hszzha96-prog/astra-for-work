'use strict';
// The page-side projection must produce exactly what design-export.cjs writes.
const test = require('node:test');
const assert = require('node:assert/strict');
const {designView} = require('../design-export.cjs');
const page = require('../desktop/design-view.js');
const projection = require('../web/task-projection.js');

test('desktop page projection equals design-export for the same trimmed view', () => {
  const at = '2030-01-01T16:30:00.000Z', now = new Date(at);
  const a = (sector, u, i, b) => ({sector, u, i, b, revision: 1, confirmedAt: at, purpose: 'operational_current'});
  const view = {sourceKind: 'native_export', asOf: at, annotations: [{id: 'ns::2', firstConfirmed: a('job', 1, 1, 0)}], tasks: [
    {id: 'ns::1', title: 'SIMULATION 1', status: 'pending', completedAt: null, scheduledToday: true, visualAssessment: a('study', 1, 1, 0), displayDate: {taskDate: '2029-12-30'}},
    {id: 'ns::2', title: 'SIMULATION 2', status: 'completed', completedAt: at, visualAssessment: a('job', 3, 2, 1)},
    {id: 'ns::3', title: 'SIMULATION 3', status: 'pending', completedAt: null, visualAssessment: a('study', 1, 1, 0)},
    {id: 'ns::4', title: 'SIMULATION 4', status: 'pending', completedAt: null, visualAssessment: null},
  ]};
  assert.deepEqual(page.designView(view, now, projection), designView(view, now));
});
