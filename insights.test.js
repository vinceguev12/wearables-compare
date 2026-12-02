const test = require('node:test');
const assert = require('node:assert');
const { computeImprovements, currentStreak, bestStreak } = require('./insights');

const HOURS = 3600;
const goal = (s) => s >= 7 * HOURS;
const mapOf = (entries) => new Map(Object.entries(entries));

test('improvement treats lower resting HR as better', () => {
  const [r] = computeImprovements([
    { user_id: 1, display_name: 'A', provider: 'whoop',
      r_hrv: 66, b_hrv: 60,          // +10%
      r_rhr: 57, b_rhr: 60,          // lower is better: +5%
      r_slp: 27000, b_slp: 27000 },  // 0%
  ]);
  assert.ok(Math.abs(r.parts.hrv - 10) < 1e-9);
  assert.ok(Math.abs(r.parts.rhr - 5) < 1e-9);
  assert.ok(Math.abs(r.score - 5) < 1e-9);
});

test('most improved ranks the biggest improvement first', () => {
  const rows = [
    { user_id: 1, display_name: 'Low', provider: 'oura', r_hrv: 61, b_hrv: 60, r_rhr: null, b_rhr: null, r_slp: null, b_slp: null },
    { user_id: 2, display_name: 'High', provider: 'whoop', r_hrv: 72, b_hrv: 60, r_rhr: null, b_rhr: null, r_slp: null, b_slp: null },
  ];
  assert.deepStrictEqual(computeImprovements(rows).map((r) => r.name), ['High', 'Low']);
});

test('current streak counts back from the latest night', () => {
  const days = mapOf({ '2026-11-30': 8 * HOURS, '2026-12-01': 8 * HOURS, '2026-12-02': 8 * HOURS });
  assert.strictEqual(currentStreak(days, '2026-12-02', goal), 3);
});

test('a short night breaks the streak', () => {
  const days = mapOf({ '2026-11-30': 8 * HOURS, '2026-12-01': 6 * HOURS, '2026-12-02': 8 * HOURS });
  assert.strictEqual(currentStreak(days, '2026-12-02', goal), 1);
});

test('a stale streak is not current', () => {
  const days = mapOf({ '2026-11-18': 8 * HOURS, '2026-11-19': 8 * HOURS });
  assert.strictEqual(currentStreak(days, '2026-12-02', goal), 0);
});

test('best streak finds the longest run and respects gaps', () => {
  const days = mapOf({
    '2026-11-01': 8 * HOURS, '2026-11-02': 8 * HOURS, '2026-11-03': 8 * HOURS,
    '2026-11-05': 8 * HOURS, '2026-11-06': 8 * HOURS,
  });
  assert.strictEqual(bestStreak(days, goal), 3);
});