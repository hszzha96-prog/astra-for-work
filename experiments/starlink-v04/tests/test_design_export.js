'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {designView} = require('../design-export.cjs');

test('local design export keeps the selection ID and first assessment while omitting private fields', () => {
  const id = 'demo:design::marker', at = '2030-01-01T16:30:00.000Z';
  const first = {sector:'tools', u:0, i:1, b:0, revision:1, confirmedAt:at};
  const latest = {...first, i:2, revision:2, purpose:'operational_current', notes:'SIMULATED_PRIVATE'};
  const view = {sourceKind:'native_export', tasks:[{id, title:'SIMULATION: marker', status:'pending',
    completedAt:null, visualAssessment:latest, raw:{userId:'SIMULATED_PRIVATE'}, link:'SIMULATED_PRIVATE'}],
    annotations:[{id, firstConfirmed:first}]};
  const encode = () => designView(view, new Date(at));
  const open = encode();
  assert.equal(open.todaySgt, '2030-01-02');
  assert.equal(open.tasks[0].firstAssessment.i, 1);
  assert.equal(open.tasks[0].assessment.i, 2);
  assert.equal(open.tasks[0].star.lit, false);
  assert(!JSON.stringify(open).includes('SIMULATED_PRIVATE'));
  view.tasks[0].completedAt=at; view.tasks[0].status='completed';
  const completed = encode().tasks[0];
  assert.equal(completed.star.lit, true);
  assert.deepEqual(completed.star.coordinates,open.tasks[0].star.coordinates);
  assert.deepEqual(completed.firstAssessment,open.tasks[0].firstAssessment);
  view.tasks[0].visualAssessment.stale = true;
  assert.equal(encode().tasks[0].star, null);
  view.tasks[0].visualAssessment=null; view.annotations=[];
  const unknown = encode().tasks[0];
  assert.equal(unknown.assessment, null); assert.equal(unknown.firstAssessment, null); assert.equal(unknown.star, null);
});
