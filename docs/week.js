// Pure schedule math for the shared week, used by the app and the tests. Days are plain "2026-12-24" dates.
//
// ask:  { id, title, on_date, at_time, weekly, taken_by, taken_from, done_at, ended_at }
//       on_date is the day (or the first day, if it repeats weekly). taken_by is who does it; for a weekly ask
//       that's the usual person, from taken_from on. refill_days marks a refill (see migration 0011).
// turn: { ask_id, on_date, user_id, done_at }  one week of a weekly ask that differs from usual or is done.
//       user_id null means the usual person can't make it and nobody has picked it up.

const noon = iso => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d, 12); };
const toISO = d => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
export const addDays = (iso, n) => { const d = noon(iso); d.setDate(d.getDate() + n); return toISO(d); };
export const daysBetween = (a, b) => Math.round((noon(b) - noon(a)) / 864e5);
export const dayName = (iso, style = 'short') => noon(iso).toLocaleDateString('en-US', { weekday: style });
export const shortDate = iso => noon(iso).toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
export const clockTime = t => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };

// "Thu, Dec 24, 2:30 pm" or "Thursdays, 2:30 pm"
export function whenText(date, time, weekly) {
  if (!date) return '';
  return (weekly ? dayName(date, 'long') + 's' : `${dayName(date)}, ${shortDate(date)}`) + (time ? ', ' + clockTime(time) : '');
}

const endedOn = ask => ask.ended_at ? toISO(new Date(ask.ended_at)) : null;
const onPattern = (ask, date) => date >= ask.on_date && daysBetween(ask.on_date, date) % 7 === 0;

// One ask on one day, or null if it doesn't fall on that day
export function occurrence(ask, turns, date) {
  if (!ask.on_date) return null;
  const end = endedOn(ask);
  if (!ask.weekly) return ask.on_date === date && !end ? { ask, date, who: ask.taken_by || null, done: !!ask.done_at } : null;
  const turn = turns.find(t => t.ask_id === ask.id && t.on_date === date);
  if (turn?.done_at) return { ask, date, who: turn.user_id, done: true };   // what was done stays, even if the ask later moved or stopped
  if (!onPattern(ask, date) || (end && date >= end)) return null;
  const usual = !ask.taken_from || date >= ask.taken_from ? ask.taken_by || null : null;
  return { ask, date, who: turn ? turn.user_id || null : usual, done: false };
}

export function days(asks, turns, from, n = 7) {
  return Array.from({ length: n }, (_, i) => {
    const date = addDays(from, i);
    const items = asks.map(a => occurrence(a, turns, date)).filter(Boolean)
      .sort((a, b) => (a.ask.at_time || '99').localeCompare(b.ask.at_time || '99') || a.ask.title.localeCompare(b.ask.title));
    return { date, items };
  });
}

// This person's turns from the past week that nobody marked done (missed refills have their own card)
export const unmarked = (asks, turns, uid, today) =>
  days(asks, turns, addDays(today, -7)).flatMap(d => d.items).filter(o => o.who === uid && !o.done && !o.ask.refill_days);

// How a weekly ask has gone: weeks done out of the last 8 that have come due (today counts once it's done)
export function kept(ask, turns, today) {
  let done = 0, of = 0;
  if (!ask.weekly || !ask.on_date) return { done, of };
  for (let i = 0, d = addDays(today, -(((daysBetween(ask.on_date, today) % 7) + 7) % 7)); i < 9 && of < 8 && d >= ask.on_date; i++, d = addDays(d, -7)) {
    const o = occurrence(ask, turns, d);
    if (!o || (d === today && !o.done)) continue;
    of++; if (o.done) done++;
  }
  return { done, of };
}

// The next day a weekly ask falls on, today included
export function nextDate(ask, today) {
  if (!ask.on_date || !ask.weekly || ask.on_date >= today) return ask.on_date || '';
  return addDays(today, (7 - daysBetween(ask.on_date, today) % 7) % 7);
}

// Refills nobody has marked picked up, soonest first
export const openRefills = asks => asks.filter(a => a.refill_days && !a.done_at && !a.ended_at).sort((a, b) => a.on_date.localeCompare(b.on_date) || a.title.localeCompare(b.title));
