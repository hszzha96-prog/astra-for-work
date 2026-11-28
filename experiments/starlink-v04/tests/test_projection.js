'use strict';

// All records in this file are synthetic; these tests contain no real task data.
// Run: node --test tests/test_projection.js
const test = require('node:test');
const assert = require('node:assert/strict');
const { projection, layout, angles } = require('../web/task-projection.js');

function task(changes = {}) {
  return {
    id: 'simulation::projection-task-1',
    title: 'SIMULATION: projection behavior',
    completedAt: null,
    deletedAt: null,
    presentInLatestSnapshot: true,
    firstResearchScore: null,
    blindLabel: null,
    researchEligible: false,
    visualAssessment: {
      purpose: 'operational_current',
      confirmedAt: '2030-11-27T10:00:00.000Z',
      sector: 'study', u: 1, i: 2, b: 0,
      stale: false
    },
    ...changes
  };
}

function assessment(changes = {}) {
  const record = task();
  record.visualAssessment = { ...record.visualAssessment, ...changes };
  return record;
}

function approx(actual, expected, message) {
  assert.ok(Math.abs(actual - expected) < 1e-10, message || `${actual} != ${expected}`);
}

test('unconfirmed tasks do not project, even when source research scores exist', () => {
  for (const visualAssessment of [undefined, null]) {
    const record = task({
      visualAssessment,
      firstResearchScore: { u: 3, i: 3, b: 1 },
      baselineInputs: { u: 3, i: 3, b: 1 },
      u: 3, i: 3, b: 1,
      todayPriority: 1
    });
    const before = structuredClone(record);
    assert.equal(projection(record), null);
    assert.deepEqual(record, before, 'projection must not mutate source or research fields');
  }
});

test('source research values never fill missing operational inputs or overwrite first scores', () => {
  for (const key of ['u', 'i', 'b']) {
    const record = assessment({ [key]: null });
    record.firstResearchScore = { u: 3, i: 3, b: 1 };
    record.baselineInputs = { u: 3, i: 3, b: 1 };
    record[key] = 3;
    const before = structuredClone(record);
    assert.equal(projection(record), null, `missing ${key} stays missing`);
    assert.deepEqual(record, before);
  }
  const confirmed = task({ firstResearchScore: { u: 0, i: 0, b: 0 } });
  const before = structuredClone(confirmed);
  const result = projection(confirmed);
  assert.equal(result.orbitA, 6);
  assert.equal(result.orbit, 5);
  assert.deepEqual(confirmed, before);
  assert.equal(confirmed.researchEligible, false);
  assert.equal(confirmed.blindLabel, null);
});

test('all 32 legal U/I/B combinations preserve original A/B formulas, including explicit zero', () => {
  let count = 0;
  for (const u of [0, 1, 2, 3]) {
    for (const i of [0, 1, 2, 3]) {
      for (const b of [0, 1]) {
        const result = projection(assessment({ u, i, b }));
        assert.ok(result);
        assert.equal(result.orbitA, 8 - (2 * u + b));
        assert.equal(result.orbit, 8 - (u + i + b));
        assert.ok(result.orbit >= 1 && result.orbit <= 8);
        assert.equal(result.coordinates.y, 0);
        approx(Math.hypot(result.coordinates.x, result.coordinates.z), result.orbit);
        count++;
      }
    }
  }
  assert.equal(count, 32);
  assert.equal(projection(assessment({ u: 0, i: 0, b: 0 })).orbit, 8);
  assert.equal(projection(assessment({ u: 3, i: 3, b: 1 })).orbit, 1);
});

test('seven confirmed sectors use the original Earth-relative business coordinate frame', () => {
  assert.deepEqual(angles, { job: 0, jd: 30, evidence: 330, study: 90, creative: 180, life: 270, tools: 225 });
  for (const [sector, angle] of Object.entries(angles)) {
    const result = projection(assessment({ sector }));
    const theta = angle * Math.PI / 180;
    assert.equal(result.angle, angle);
    approx(result.coordinates.x, result.orbit * Math.cos(theta));
    approx(result.coordinates.z, -result.orbit * Math.sin(theta));
  }
});

test('complete and reopen keep the stable ID, radius, sector and business coordinates', () => {
  const pending = task();
  const completed = { ...pending, status: 'completed', completedAt: '2030-11-27T10:12:00.000Z' };
  const reopened = { ...completed, status: 'pending', completedAt: null };
  const [a, b, c] = [pending, completed, reopened].map(projection);
  for (const result of [b, c]) {
    assert.equal(result.id, a.id);
    assert.equal(result.orbit, a.orbit);
    assert.equal(result.orbitA, a.orbitA);
    assert.equal(result.angle, a.angle);
    assert.deepEqual(result.coordinates, a.coordinates);
  }
  assert.deepEqual([a.lit, b.lit, c.lit], [false, true, false]);
  assert.deepEqual([a.status, b.status, c.status], ['pending', 'completed', 'pending']);
});

test('stale assessments, deleted tasks and tasks absent from the latest snapshot do not project', () => {
  assert.equal(projection(assessment({ stale: true })), null);
  assert.equal(projection(assessment({ sourceAvailable: false })), null);
  assert.equal(projection(task({ deletedAt: '2030-11-27T10:00:00.000Z' })), null);
  assert.equal(projection(task({ status: 'deleted', deletedAt: null })), null);
  assert.equal(projection(task({ presentInLatestSnapshot: false })), null);
  assert.equal(projection(task({ presentInLatestSnapshot: false, completedAt: '2030-11-27T10:00:00.000Z' })), null);
});

test('invalid sectors, missing confirmation and non-operational assessments do not project', () => {
  for (const sector of ['unclear', '', 'unknown', null, undefined, 'constructor', '__proto__']) {
    assert.equal(projection(assessment({ sector })), null, `sector ${String(sector)}`);
  }
  for (const purpose of [undefined, null, '', 'research', 'historical']) {
    assert.equal(projection(assessment({ purpose })), null);
  }
  for (const confirmedAt of [undefined, null, '', 'not-a-time', '2030-11-27', '2030-11-27T10:00:00']) {
    assert.equal(projection(assessment({ confirmedAt })), null);
  }
});

test('invalid U/I/B values are rejected without coercion', () => {
  const bad = [undefined, null, '', '0', '1', true, false, [], {}, NaN, Infinity, -Infinity, -1, 0.5];
  for (const key of ['u', 'i', 'b']) {
    for (const value of [...bad, key === 'b' ? 2 : 4]) {
      assert.equal(projection(assessment({ [key]: value })), null, `reject ${key}=${String(value)}`);
    }
  }
});

test('invalid task containers fail closed instead of crashing the whole view', () => {
  for (const value of [null, undefined, false, 0, '', []]) {
    assert.doesNotThrow(() => projection(value));
    assert.equal(projection(value), null);
  }
});

test('missing, blank and non-string IDs cannot create an unaddressable star', () => {
  for (const id of [undefined, null, '', '   ', 0, 1, {}, []]) {
    assert.equal(projection(task({ id })), null, `reject ID ${String(id)}`);
  }
});

test('impossible calendar confirmation dates are not treated as a valid confirmation', () => {
  assert.equal(projection(assessment({ confirmedAt: '2030-02-30T10:00:00.000Z' })), null);
});

function dated(date, changes = {}) {
  return task({
    displayDate: {
      taskDate: date, dateBasis: 'user_confirmed', dateBasisLabel: '用户确认',
      titleAtAssignment: 'SIMULATION: projection behavior',
      assignedAt: '2030-11-27T10:00:00.000Z', assignedDateSgt: '2030-11-27', stale: false
    },
    ...changes
  });
}
const NOW = { todaySgt: '2030-11-27' };

test('date layout never infers task dates from titles, created dates, due dates or completion', () => {
  const raw = task({ title: 'SIMULATED 11.22 learning A', createdAt: '2030-11-20T03:00:00Z', dueDate: '2030-11-22', completedAt: '2030-11-22T04:00:00Z' });
  const [point] = layout([raw], NOW);
  assert.equal(point.temporal.taskDate, null);
  assert.equal(point.temporal.dateBasis, null);
  assert.equal(point.temporal.dateBasisLabel, null);
  assert.equal(point.temporal.ageDays, null);
  assert.equal(point.temporal.dateState, 'missing');
  assert.equal(point.displayRadius, point.orbit);
  assert.match(point.shortLabel, /日期待确认/);
  const [assigned] = layout([dated('2030-11-25', { title: 'SIMULATED 11.22 learning A' })], NOW);
  assert.equal(assigned.temporal.taskDate, '2030-11-25');
  assert.equal(assigned.dateLabel, '11.25');
});

test('default age offset is bounded, inward for older dates and outward for future dates', () => {
  const [old] = layout([dated('2030-11-20')], NOW);
  approx(old.temporal.radialOffset, -0.2665579545845177);
  assert.equal(old.temporal.ageDays, 7);
  assert.equal(old.temporal.dateEffect, 'inward');
  assert.equal(old.temporal.dateBasis, 'user_confirmed');
  assert.equal(old.temporal.dateBasisLabel, '用户确认');
  assert.match(old.temporal.dateLabel, /7 天前/);
  const [future] = layout([dated('2030-12-04')], NOW);
  assert.equal(future.temporal.ageDays, -7);
  approx(future.temporal.radialOffset, 0.2665579545845177);
  assert.equal(future.temporal.dateEffect, 'outward');
  assert.match(future.temporal.dateLabel, /7 天后/);
  const [today] = layout([dated('2030-11-27')], NOW);
  assert.equal(today.temporal.ageDays, 0);
  assert.equal(today.displayRadius, today.orbit);
  assert.equal(today.temporal.relativeLabel, '今天');
});

test('Singapore midnight changes age once at 16:00 UTC while base scores stay fixed', () => {
  const formatter = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Singapore', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  function singaporeDay(instant) {
    const p = Object.fromEntries(formatter.formatToParts(new Date(instant)).map(x => [x.type, x.value]));
    return `${p.year}-${p.month}-${p.day}`;
  }
  const record = dated('2030-11-27');
  const [before] = layout([record], { todaySgt: singaporeDay('2030-11-27T15:59:59.999Z') });
  const [after] = layout([record], { todaySgt: singaporeDay('2030-11-27T16:00:00.000Z') });
  assert.equal(before.temporal.ageDays, 0);
  assert.equal(after.temporal.ageDays, 1);
  assert.ok(after.displayRadius < before.displayRadius);
  assert.equal(after.orbit, before.orbit);
  assert.deepEqual(after.coordinates, before.coordinates);
  assert.equal(after.displayAngle, before.displayAngle);
});

test('missing, stale and invalid dates stay neutral; invalid reference dates cannot invent age', () => {
  const missing = dated(null);
  const invalid = dated('2030-02-30');
  const stale = dated('2030-11-20'); stale.displayDate.stale = true;
  for (const [record, state] of [[missing, 'missing'], [invalid, 'invalid'], [stale, 'stale']]) {
    const [point] = layout([record], NOW);
    assert.equal(point.temporal.dateState, state);
    assert.equal(point.temporal.ageDays, null);
    assert.equal(point.temporal.radialOffset, 0);
    assert.equal(point.displayRadius, point.orbit);
  }
  for (const todaySgt of [undefined, null, '', '2030-02-30', '2030-11-27T10:00:00Z']) {
    const [point] = layout([dated('2030-11-20')], { todaySgt });
    assert.equal(point.temporal.todaySgt, null);
    assert.equal(point.temporal.referenceDateValid, false);
    assert.equal(point.temporal.ageDays, null);
    assert.equal(point.temporal.radialOffset, 0);
  }
});

test('zero or invalid date weight changes no radius; excessive weights cannot cross an adjacent orbit', () => {
  for (const dateWeight of [0, -1, null, '', '0.35', Infinity, NaN]) {
    const [point] = layout([dated('2030-11-20')], { ...NOW, dateWeight });
    assert.equal(point.temporal.dateWeight, 0);
    assert.equal(point.temporal.radialOffset, 0);
    assert.equal(point.displayRadius, point.orbit);
    assert.equal(point.temporal.dateEffect, 'neutral');
  }
  for (const date of ['1900-01-01', '2400-01-01']) {
    const [point] = layout([dated(date)], { ...NOW, dateWeight: 999 });
    assert.equal(point.temporal.dateWeight, 0.45);
    assert.ok(Math.abs(point.displayRadius - point.orbit) <= 0.450000001);
    assert.ok(Math.abs(point.displayRadius - point.orbit) < 0.5);
  }
});

test('date layout preserves all 32 base scoring combinations and every research field', () => {
  const records = [];
  for (const u of [0, 1, 2, 3]) for (const i of [0, 1, 2, 3]) for (const b of [0, 1]) {
    const record = dated('2030-11-20', { id: `simulation::${u}-${i}-${b}`, firstResearchScore: { u: 0, i: 0, b: 0 }, baselineInputs: { u: 0, i: 0, b: 0 } });
    Object.assign(record.visualAssessment, { u, i, b });
    records.push(record);
  }
  const before = structuredClone(records);
  const points = layout(records, NOW);
  assert.equal(points.length, 32);
  for (const record of records) {
    const point = points.find(p => p.id === record.id), base = projection(record);
    for (const key of ['id', 'orbit', 'orbitA', 'angle']) assert.equal(point[key], base[key]);
    assert.deepEqual(point.coordinates, base.coordinates);
    approx(Math.hypot(point.displayCoordinates.x, point.displayCoordinates.z), point.displayRadius);
    assert.equal(point.displayCoordinates.y, 0);
  }
  layout(records, { todaySgt: '2030-11-28' });
  assert.deepEqual(records, before, 'age changes never mutate source, business or research records');
});

test('five same-date tasks in one orbit and sector all have distinct selectable positions', () => {
  const titles = ['SIMULATED 11.22 learning A', 'SIMULATED 11.22 archive B', 'SIMULATED 11.22 reading C', 'SIMULATED 11.22 review D', 'SIMULATED 11.22 writing E'];
  const records = titles.map((title, i) => dated('2030-11-22', { id: `simulation::same-date-${i}`, title }));
  const points = layout(records, NOW);
  assert.equal(new Set(points.map(p => p.displayAngle)).size, 5);
  assert.equal(new Set(points.map(p => JSON.stringify(p.displayCoordinates))).size, 5);
  assert.ok(points.every(p => Math.abs(p.temporal.angularOffset) <= 30));
  assert.ok(points.every(p => p.temporal.groupSize === 5));
  assert.ok(points[0].shortLabel.includes('learning A'));
  assert.ok(points[1].shortLabel.includes('archive B'));
  assert.deepEqual(layout([...records].reverse(), NOW), points, 'input order cannot move stars');
});

test('fan ordering uses explicit task date then stable ID, with unknown dates last', () => {
  const records = [
    dated('2030-11-22', { id: 'simulation::b' }),
    dated(null, { id: 'simulation::unknown' }),
    dated('2030-11-21', { id: 'simulation::early' }),
    dated('2030-11-22', { id: 'simulation::a' })
  ];
  const group = layout(records, NOW).sort((a, b) => a.temporal.groupIndex - b.temporal.groupIndex);
  assert.deepEqual(group.map(p => p.id), ['simulation::early', 'simulation::a', 'simulation::b', 'simulation::unknown']);
});

test('each category fan stays inside neighboring category midpoints', () => {
  const records = Object.keys(angles).flatMap(sector => Array.from({ length: 12 }, (_, i) => {
    const record = dated('2030-11-22', { id: `simulation::${sector}-${i}` });
    record.visualAssessment.sector = sector;
    return record;
  }));
  const points = layout(records, NOW);
  for (const p of points) {
    assert.ok(Math.abs(p.temporal.angularOffset) <= 30);
    for (const other of Object.values(angles).filter(angle => angle !== p.angle)) {
      const distance = Math.abs(other - p.angle);
      const separation = Math.min(distance, 360 - distance);
      assert.ok(Math.abs(p.temporal.angularOffset) < separation / 2);
    }
  }
});

test('completion and reopening preserve date layout positions and labels for the same membership', () => {
  const records = ['a', 'b', 'c', 'd', 'e'].map(id => dated('2030-11-22', { id: `simulation::${id}` }));
  const original = layout(records, NOW);
  records[2].completedAt = '2030-11-27T12:00:00Z'; records[2].status = 'completed';
  const completed = layout(records, NOW);
  records[2].completedAt = null; records[2].status = 'pending';
  const reopened = layout(records, NOW);
  for (let index = 0; index < original.length; index++) {
    for (const comparison of [completed[index], reopened[index]]) {
      assert.equal(comparison.id, original[index].id);
      assert.equal(comparison.displayRadius, original[index].displayRadius);
      assert.equal(comparison.displayAngle, original[index].displayAngle);
      assert.deepEqual(comparison.displayCoordinates, original[index].displayCoordinates);
      assert.equal(comparison.shortLabel, original[index].shortLabel);
    }
  }
  assert.equal(completed.find(p => p.id === records[2].id).lit, true);
  assert.equal(reopened.find(p => p.id === records[2].id).lit, false);
});

test('layout retains projection exclusions and rejects duplicate IDs without inventing tasks', () => {
  const invalid = [task({ visualAssessment: null }), assessment({ stale: true }), task({ deletedAt: '2030-11-27T12:00:00Z' }), task({ presentInLatestSnapshot: false })];
  assert.deepEqual(layout(invalid, NOW), []);
  assert.deepEqual(layout([task(), task()], NOW), []);
  assert.deepEqual(layout(null, NOW), []);
  assert.deepEqual(layout([], NOW), []);
});
