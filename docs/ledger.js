// Pure money and record math, shared by the app and the tests. Amounts are whole cents.

// Who owes whom, from all shared costs and confirmed repayments.
// members: [{user_id, shares_costs}], costs: [{paid_by, amount_cents}], payments: [{from_user,to_user,amount_cents,status}]
// Costs are split evenly among members who share costs. Someone outside the split (a babysitter, paid help)
// owes no share, but is still paid back in full for anything they bought.
export const sharers = members => members.filter(m => m.shares_costs !== false);
export function balances(members, costs, payments) {
  const ids = members.map(m => m.user_id), split = sharers(members).map(m => m.user_id);
  const n = split.length || 1;
  const total = costs.reduce((a, c) => a + c.amount_cents, 0);
  const net = Object.fromEntries(ids.map(id => [id, 0]));
  for (const c of costs) if (c.paid_by in net) net[c.paid_by] += c.amount_cents;
  for (const id of split) net[id] -= total / n;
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
  return { total, share: total / n, owes };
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
