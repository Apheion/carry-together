// Pure money and record math, shared by the app and the tests. Amounts are whole cents.

// Who owes whom, from all shared costs and confirmed repayments.
// members: [{user_id, shares_costs, left_at?}], costs: [{paid_by, amount_cents, spent_on}], payments: [{from_user,to_user,amount_cents,status}]
// Costs are split evenly among members who share costs. Someone outside the split (a babysitter, paid help)
// owes no share, but is still paid back in full for anything they bought.
// Former members (left_at set: removed, left, or deleted their account) stay in the ledger: they're paid back
// for what they bought and keep their share of costs spent on or before the day they left, never after.
export const sharers = members => members.filter(m => m.shares_costs !== false && !m.left_at);
const sharesCost = (m, c) => m.shares_costs !== false && (!m.left_at || !c.spent_on || c.spent_on <= m.left_at.slice(0, 10));
export function balances(members, costs, payments) {
  const ids = members.map(m => m.user_id);
  const total = costs.reduce((a, c) => a + c.amount_cents, 0);
  const net = Object.fromEntries(ids.map(id => [id, 0]));
  let share = 0;   // what each current member in the split carries
  for (const c of costs) {
    if (c.paid_by in net) net[c.paid_by] += c.amount_cents;
    const split = members.filter(m => sharesCost(m, c));
    if (!split.length) continue;
    for (const m of split) net[m.user_id] -= c.amount_cents / split.length;
    if (split.some(m => !m.left_at)) share += c.amount_cents / split.length;
  }
  for (const p of payments) {
    if (p.status !== 'confirmed') continue;
    if (p.from_user in net) net[p.from_user] += p.amount_cents;
    if (p.to_user in net) net[p.to_user] -= p.amount_cents;
  }
  const cred = ids.filter(id => net[id] > 50).map(id => ({ id, v: net[id] }));
  const debt = ids.filter(id => net[id] < -50).map(id => ({ id, v: -net[id] }));
  const owes = [];
  for (const d of debt) {
    for (const c of cred) {
      if (d.v <= 50) break;
      if (c.v <= 50) continue;
      const x = Math.min(d.v, c.v);
      owes.push({ from: d.id, to: c.id, cents: Math.round(x) });
      d.v -= x; c.v -= x;
    }
  }
  return { total, share, owes };
}

// Hours per member for entries in a given year-month ("2026-12")
export function hoursByMember(members, entries, ym) {
  const out = Object.fromEntries(members.map(m => [m.user_id, 0]));
  for (const e of entries) if (e.entry_date.startsWith(ym) && e.user_id in out) out[e.user_id] += Number(e.hours || 0);
  return out;
}

export function csv(rows) {
  return rows.map(r => r.map(v => {
    const s = v == null ? '' : String(v);
    return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }).join(',')).join('\n');
}

// Payment hand-off links. Formats current as of late 2026 — verify with each service.
export function payLink(app, handle, cents, note) {
  const amt = (cents / 100).toFixed(2);
  const h = String(handle || '').trim();
  if (app === 'Venmo') return `https://venmo.com/${encodeURIComponent(h.replace(/^@/, ''))}?txn=pay&amount=${amt}&note=${encodeURIComponent(note)}`;
  if (app === 'PayPal') return `https://www.paypal.com/paypalme/${encodeURIComponent(h.replace(/^(https?:\/\/)?(www\.)?paypal\.me\//, ''))}/${amt}`;
  if (app === 'Cash App') return `https://cash.app/$${encodeURIComponent(h.replace(/^\$/, ''))}/${amt}`;
  return null;
}
