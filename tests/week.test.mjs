import { addDays, days, occurrence, unmarked, kept, nextDate, whenText, openRefills } from '../docs/week.js';
import assert from 'node:assert/strict';
const T = '2026-12-22';   // a Tuesday
const wk = { id: 'w', title: 'Visit', weekly: true, on_date: '2026-12-01', at_time: '09:00', taken_by: 'n', taken_from: '2026-12-01' };
const one = { id: 'o', title: 'Doctor', weekly: false, on_date: '2026-12-24', at_time: '14:30', taken_by: null };
assert.equal(addDays('2026-12-31', 1), '2027-01-01');
assert.equal(addDays('2026-03-07', 1), '2026-03-08'); assert.equal(addDays('2026-03-08', 1), '2026-03-09');   // clocks change
let w = days([wk, one, { id: 'x', title: 'Any time', on_date: null }], [], T);
assert.equal(w.length, 7);
assert.deepEqual(w.map(d => d.items.length), [1, 0, 1, 0, 0, 0, 0]);
assert.equal(w[0].items[0].who, 'n'); assert.equal(w[2].items[0].who, null);
// The usual person can't make one week; someone else takes just that one
assert.equal(occurrence(wk, [{ ask_id: 'w', on_date: T, user_id: null }], T).who, null);
assert.equal(occurrence(wk, [{ ask_id: 'w', on_date: T, user_id: 'm' }], T).who, 'm');
assert.equal(occurrence(wk, [{ ask_id: 'w', on_date: T, user_id: 'm' }], '2026-12-29').who, 'n');
// Missed weeks count as missed
assert.deepEqual(kept(wk, [{ ask_id: 'w', on_date: '2026-12-01', user_id: 'n', done_at: 'x' }, { ask_id: 'w', on_date: '2026-12-15', user_id: 'n', done_at: 'x' }], T), { done: 2, of: 3 });
assert.deepEqual(kept({ ...wk, on_date: '2026-01-06' }, [], T), { done: 0, of: 8 });
// Someone who takes it over today isn't blamed for earlier weeks
assert.equal(unmarked([wk], [], 'n', T).length, 1);
assert.equal(unmarked([{ ...wk, taken_by: 'm', taken_from: T }], [], 'm', T).length, 0);
// Stopped: gone from that day on, but done weeks stay
const stopped = { ...wk, ended_at: new Date(2026, 11, 20, 12).toISOString() };
assert.equal(occurrence(stopped, [], T), null);
assert.equal(occurrence(stopped, [], '2026-12-15').who, 'n');
assert.equal(occurrence({ ...one, ended_at: stopped.ended_at }, [], '2026-12-24'), null);
// Moved to another day: a done visit on the old day still shows
assert.equal(occurrence({ ...wk, on_date: '2026-12-23' }, [{ ask_id: 'w', on_date: T, user_id: 'n', done_at: 'x' }], T).done, true);
assert.equal(nextDate(wk, T), T); assert.equal(nextDate(wk, '2026-12-23'), '2026-12-29');
assert.equal(whenText('2026-12-24', '14:30', false), 'Thu, Dec 24, 2:30 pm');
assert.equal(whenText('2026-12-24', null, true), 'Every Thursday');
// A missed refill isn't in "Did these happen?" (it has its own card), and picked-up or removed ones aren't open
const rf = { ...one, id: 'r', refill_days: 30, on_date: '2026-12-20', taken_by: 'n' };
assert.equal(unmarked([rf], [], 'n', T).length, 0); assert.equal(unmarked([{ ...rf, refill_days: null }], [], 'n', T).length, 1);
assert.deepEqual(openRefills([one, rf, { ...rf, id: 's', on_date: '2026-12-01' }, { ...rf, id: 'd', done_at: 'x' }, { ...rf, id: 'e', ended_at: 'x' }]).map(a => a.id), ['s', 'r']);
// Every two weeks, counted from the first day
const two = { ...wk, every_weeks: 2 };   // from Tue Dec 1: Dec 15, Dec 29, ...
assert.equal(occurrence(two, [], '2026-12-08'), null); assert.equal(occurrence(two, [], '2026-12-15').who, 'n'); assert.equal(occurrence(two, [], T), null);
assert.equal(nextDate(two, T), '2026-12-29'); assert.equal(nextDate(two, '2026-12-15'), '2026-12-15'); assert.equal(nextDate(two, '2026-12-16'), '2026-12-29');
assert.equal(occurrence({ ...two, on_date: '2026-02-24' }, [], '2026-03-10').date, '2026-03-10');   // clocks change
assert.deepEqual(kept(two, [{ ask_id: 'w', on_date: '2026-12-15', user_id: 'n', done_at: 'x' }], T), { done: 1, of: 2 });
assert.deepEqual(kept({ ...two, on_date: '2026-01-06' }, [], T), { done: 0, of: 4 });
assert.equal(whenText('2026-12-31', '11:30', true, 2), 'Every other Thursday, 11:30 am');
console.log('week math ok');
