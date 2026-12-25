// In-memory stand-in for supabase-js, used only by tests/e2e. The browser test swaps the CDN import for this file.
// window.__FAKE = { me, db } is set by the test before the app loads. Tables are arrays of rows.
const F = window.__FAKE || { me: null, db: {} };
const db = F.db;
for (const t of ['circles', 'members', 'invites', 'asks', 'costs', 'entries', 'updates', 'update_reads', 'payments', 'nudges', 'meds', 'doses', 'push_subs', 'turns', 'gaps']) db[t] ||= [];
let n = 1000; const uid = () => 'id' + (++n);
const now = () => new Date().toISOString();
window.__calls = [];
const listeners = [];
let session = F.me ? { user: { id: F.me, email: F.me + '@example.com', user_metadata: { tour_done: !F.tour } } } : null;

function builder(table) {
  let rows = null, op = 'select', payload = null, filters = [], orders = [], lim = null, single = false, join = null;
  const b = {
    select(cols) { if (op === 'select') op = 'select'; if (/circles\(care_for\)/.test(cols || '')) join = 'circles'; return b; },
    insert(p) { op = 'insert'; payload = p; return b; },
    update(p) { op = 'update'; payload = p; return b; },
    delete() { op = 'delete'; return b; },
    upsert(p) { op = 'upsert'; payload = p; return b; },
    eq(k, v) { filters.push(r => r[k] === v); return b; },
    neq(k, v) { filters.push(r => r[k] !== v); return b; },
    is(k, v) { filters.push(r => (r[k] ?? null) === v); return b; },
    in(k, vs) { filters.push(r => vs.includes(r[k])); return b; },
    gte(k, v) { filters.push(r => r[k] >= v); return b; },
    order(k, o = {}) { orders.push([k, o.ascending !== false]); return b; },
    limit(x) { lim = x; return b; },
    single() { single = true; return b; },
    then(res, rej) { try { res(run()); } catch (e) { rej(e); } }
  };
  function run() {
    window.__calls.push([table, op, payload]);
    const T = db[table];
    if (op === 'insert') {
      const r = { id: uid(), created_at: now(), ...payload };
      if (table === 'invites') r.token = 'tok-' + r.id;
      if (table === 'payments' && r.status === 'confirmed') r.confirmed_at = now();
      if (table === 'nudges') r.sent_at = now();
      if (table === 'meds') { r.active = true; r.stopped_at = null; }
      if (table === 'doses') {
        r.given_at = now();
        if (T.some(x => x.med_id === r.med_id && x.due_date === r.due_date && x.slot === r.slot)) return { data: null, error: { code: '23505', message: 'duplicate key value violates unique constraint "doses_med_id_due_date_slot_key"' } };
      }
      T.push(r); return { data: single ? r : [r], error: null };
    }
    let out = T.filter(r => filters.every(f => f(r)));
    if (op === 'delete') {   // mirrors doses_undo: only your own, within 10 minutes
      const gone = out.filter(r => table !== 'doses' || (r.given_by === session.user.id && Date.now() - new Date(r.given_at) < 10 * 60e3));
      gone.forEach(r => T.splice(T.indexOf(r), 1));
      return { data: gone, error: null };
    }
    if (op === 'update') {
      out.forEach(r => { const was = { ...r }; Object.assign(r, payload);
        if (table === 'asks' && !was.done_at && r.done_at && r.refill_days && !r.ended_at) {   // mirrors migration 0011's next_refill()
          const due = new Date(Date.parse((r.picked_up_on || r.done_at.slice(0, 10)) + 'T12:00:00Z') + r.refill_days * 864e5).toISOString().slice(0, 10);
          T.push({ id: uid(), circle_id: r.circle_id, title: r.title, on_date: due, weekly: false, created_by: r.created_by, taken_by: was.taken_by, refill_days: r.refill_days, refill_of: r.id, done_at: null, created_at: now() });
        } if (table === 'payments' && payload.status === 'confirmed') r.confirmed_at = now(); });
      return { data: out, error: null };
    }
    if (op === 'upsert') { const p = payload; if (!T.some(r => r.update_id === p.update_id && r.user_id === p.user_id)) T.push({ ...p }); return { data: [p], error: null }; }
    for (const [k, asc] of orders.slice().reverse()) out = out.slice().sort((a, b) => (String(a[k]) < String(b[k]) ? -1 : String(a[k]) > String(b[k]) ? 1 : 0) * (asc ? 1 : -1));
    if (lim) out = out.slice(0, lim);
    if (join) out = out.map(r => ({ ...r, circles: db.circles.find(c => c.id === r.circle_id) }));
    out = out.map(r => ({ ...r }));
    return { data: single ? out[0] : out, error: null };
  }
  return b;
}

// mirrors migration 0009
const day = (iso, n = 0) => Math.round(Date.parse(iso + 'T12:00:00Z') / 864e5) + n;
function weeklyAsk(id, date) {
  const a = db.asks.find(x => x.id === id);
  if (!a || !a.weekly || !a.on_date || date < a.on_date || (day(date) - day(a.on_date)) % (7 * (a.every_weeks || 1))) throw { message: 'That ask has moved. Check the week again.' };
  if (a.ended_at) throw { message: 'That ask was removed' };
  const t = db.turns.find(x => x.ask_id === id && x.on_date === date);
  return { a, t, holder: t ? t.user_id : (!a.taken_from || date >= a.taken_from ? a.taken_by : null) ?? null };
}
const putTurn = (a, date, v) => { const t = db.turns.find(x => x.ask_id === a.id && x.on_date === date); if (t) Object.assign(t, v); else db.turns.push({ id: uid(), circle_id: a.circle_id, ask_id: a.id, on_date: date, done_at: null, ...v }); };
const myRole = c => db.members.find(x => x.circle_id === c && x.user_id === session.user.id && x.status === 'active')?.role;
const rpcs = {
  take_turn({ p_ask, p_date, p_every }) {
    const { a, t, holder } = weeklyAsk(p_ask, p_date), me = session.user.id;
    if (t?.done_at || (holder && holder !== me)) throw { message: 'Someone already took that one' };
    if (!p_every) return putTurn(a, p_date, { user_id: me });
    if (a.taken_by && a.taken_by !== me) throw { message: 'Someone already does this every week' };
    Object.assign(a, { taken_by: me, taken_from: p_date });
    db.turns = db.turns.filter(x => !(x.ask_id === p_ask && x.on_date >= p_date && !x.user_id && !x.done_at));
  },
  release_turn({ p_ask, p_date, p_every }) {
    const { a, holder } = weeklyAsk(p_ask, p_date), h = p_every ? a.taken_by : holder;
    if (!h) throw { message: 'Nobody has that one' };
    if (h !== session.user.id && myRole(a.circle_id) !== 'caregiver') throw { message: 'Only the person doing it or an organizer can change that' };
    if (p_every) { Object.assign(a, { taken_by: null, taken_from: null }); db.turns = db.turns.filter(x => !(x.ask_id === p_ask && x.on_date >= p_date && x.user_id === h && !x.done_at)); }
    else putTurn(a, p_date, { user_id: null });
  },
  finish_turn({ p_ask, p_date }) {
    const { a, holder } = weeklyAsk(p_ask, p_date);
    if (holder !== session.user.id) throw { message: 'That is not your turn' };
    putTurn(a, p_date, { user_id: holder, done_at: now() });
  },
  set_organizer({ p_circle, p_user, p_on }) {
    if (myRole(p_circle) !== 'caregiver') throw { message: 'Only an organizer can do that' };
    if (!p_on && p_user !== session.user.id) throw { message: 'Organizers can only step down themselves' };
    if (!p_on && db.members.filter(x => x.circle_id === p_circle && x.role === 'caregiver' && x.status === 'active').length < 2) throw { message: 'The circle needs an organizer. Make someone else an organizer first.' };
    db.members.find(x => x.circle_id === p_circle && x.user_id === p_user).role = p_on ? 'caregiver' : 'sibling';
  },
  create_circle({ p_care_for, p_name }) { const c = { id: uid(), care_for: p_care_for }; db.circles.push(c); db.members.push({ circle_id: c.id, user_id: session.user.id, display_name: p_name, role: 'caregiver', status: 'active', joined_at: now(), pay_handles: {} }); return c.id; },
  accept_invite({ p_token, p_name }) { const i = db.invites.find(x => x.token === p_token); if (!i) throw { message: 'That invite link is no longer valid' }; db.members.push({ circle_id: i.circle_id, user_id: session.user.id, display_name: p_name, role: 'sibling', status: 'pending', joined_at: now(), pay_handles: {} }); return i.circle_id; },
  decide_member({ p_circle, p_user, p_approve }) { const m = db.members.find(x => x.circle_id === p_circle && x.user_id === p_user); m.status = p_approve ? 'active' : 'removed'; },
  save_push_sub({ p_kind, p_token }) { const i = db.push_subs.findIndex(x => x.token === p_token); if (i >= 0) db.push_subs.splice(i, 1); db.push_subs.push({ id: uid(), user_id: session.user.id, kind: p_kind, token: p_token }); },
  set_shares_costs({ p_circle, p_user, p_shares }) {
    const me = db.members.find(x => x.circle_id === p_circle && x.user_id === session.user.id);
    if (me?.role !== 'caregiver') throw { message: 'Only an organizer can change who shares costs' };
    db.members.find(x => x.circle_id === p_circle && x.user_id === p_user).shares_costs = p_shares;
  },
  remove_member({ p_circle, p_user }) { Object.assign(db.members.find(x => x.circle_id === p_circle && x.user_id === p_user), { status: 'removed', left_at: now() }); },
  // mirrors migration 0007's delete_my_account()
  delete_my_account() {
    const me = session.user.id;
    for (const m of db.members.filter(x => x.user_id === me)) {
      if (m.status === 'pending' || (m.status === 'removed' && !m.left_at)) { db.members.splice(db.members.indexOf(m), 1); continue; }
      if (m.status === 'active') {
        const others = db.members.filter(x => x.circle_id === m.circle_id && x.status === 'active' && x.user_id !== me).sort((a, b) => String(a.joined_at) < String(b.joined_at) ? -1 : 1);
        if (!others.length) {
          db.circles.splice(db.circles.findIndex(c => c.id === m.circle_id), 1);
          for (const t of Object.keys(db)) if (t !== 'circles') db[t] = db[t].filter(r => r.circle_id !== m.circle_id);
          continue;
        }
        if (m.role === 'caregiver' && !others.some(x => x.role === 'caregiver')) others[0].role = 'caregiver';
        db.asks.filter(a => a.circle_id === m.circle_id && a.taken_by === me && !a.done_at).forEach(a => { a.taken_by = null; });
      }
      Object.assign(m, { status: 'removed', left_at: m.left_at || now(), role: 'sibling', display_name: 'Former member', pay_handles: {} });
    }
    db.invites = db.invites.filter(i => i.created_by !== me);
    db.push_subs = db.push_subs.filter(s => s.user_id !== me);
    window.__deleted = me;
  }
};

export function createClient() {
  return {
    auth: {
      getSession: async () => ({ data: { session } }),
      signInWithOtp: async a => { window.__calls.push(['auth', 'otp', a]); return { error: null }; },
      signInWithPassword: async a => {
        window.__calls.push(['auth', 'password', a.email]);
        if (a.email !== 'review@fieldvectorhq.com' || a.password !== 'test-review-pass') return { error: { message: 'Invalid login credentials' } };
        session = { user: { id: F.signInAs || 'reviewer', email: a.email, user_metadata: { tour_done: !F.tour } } }; listeners.forEach(f => f('SIGNED_IN')); return { error: null };
      },
      verifyOtp: async a => {
        window.__calls.push(['auth', 'verify', a]);
        if (a.token !== '123456') return { error: { message: 'Token has expired or is invalid' } };
        session = { user: { id: F.signInAs || 'new-user', email: a.email, user_metadata: { tour_done: !F.tour } } }; listeners.forEach(f => f('SIGNED_IN')); return { error: null };
      },
      onAuthStateChange: f => { listeners.push(f); return { data: { subscription: { unsubscribe() {} } } }; },
      updateUser: async ({ data }) => { window.__calls.push(['auth', 'updateUser', data]); Object.assign(session.user.user_metadata, data); return { error: null }; },
      signOut: async () => { session = null; listeners.forEach(f => f('SIGNED_OUT')); return { error: null }; }
    },
    from: builder,
    rpc: async (name, args) => { window.__calls.push(['rpc', name, args]); try { return { data: rpcs[name](args), error: null }; } catch (e) { return { data: null, error: e }; } }
  };
}
