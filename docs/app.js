import { createClient } from './vendor/supabase.js';
import { SUPABASE_URL, SUPABASE_KEY, VAPID_PUBLIC_KEY, MEDS_FOR_EVERYONE } from './config.js';
import { balances, sharers, hoursByMember, csv, payLink } from './ledger.js';
import { addDays, days, occurrence, unmarked, openRefills, kept, nextDate, whenText, dayName, shortDate, clockTime } from './week.js';

const sb = createClient(SUPABASE_URL, SUPABASE_KEY, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true, flowType: 'implicit' }
});

/* ---------- Android app (Capacitor) ---------- */
// In the Play Store build the same code runs inside a native shell. These plugins exist only there.
// The native bridge Capacitor injects has nativePromise and addListener but not registerPlugin
// (that lives in @capacitor/core, which we don't bundle), so calls go straight to the bridge.
const CAP = window.Capacitor;
const NATIVE = !!CAP?.isNativePlatform?.() && typeof CAP.nativePromise === 'function';
const plugin = n => !NATIVE ? null : new Proxy({}, { get: (_, m) => m === 'addListener'
  ? (ev, cb) => CAP.addListener(n, ev, cb)
  : (opts = {}) => CAP.nativePromise(n, m, opts) });
const NShare = plugin('Share'), NFiles = plugin('Filesystem'), NApp = plugin('App'), NLaunch = plugin('AppLauncher'), NPush = plugin('PushNotifications');
const PUBLIC_URL = 'https://apheion.github.io/carry-together/';
const SUPPORT_EMAIL = 'david@fieldvectorhq.com';
// Google Play's reviewers can't receive our emailed codes, so this one demo account signs in with a password instead.
const REVIEW_EMAIL = 'review@fieldvectorhq.com';

/* ---------- small helpers ---------- */
const $ = s => document.querySelector(s);
const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const usd = c => '$' + (Math.round(c) / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 });
const pad = n => String(n).padStart(2, '0');
const todayISO = () => { const d = new Date(); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const thisMonth = () => todayISO().slice(0, 7);
const monthName = () => new Date().toLocaleDateString('en-US', { month: 'long' });
// Plain dates ("2026-12-16") are calendar days; full timestamps are shown in the phone's own time zone.
const localISO = v => { if (String(v).length <= 10) return String(v); const d = new Date(v); return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`; };
const short = iso => { const [y, m, d] = localISO(iso).split('-').map(Number); return new Date(y, m - 1, d).toLocaleDateString('en-US', { month: 'short', day: 'numeric' }); };
// Medication times are stored as 24-hour "08:00" and shown as "8:00 am"
const clock = t => { const [h, m] = t.split(':').map(Number); return `${h % 12 || 12}:${pad(m)} ${h < 12 ? 'am' : 'pm'}`; };
const timeOf = ts => { const d = new Date(ts); return clock(`${d.getHours()}:${pad(d.getMinutes())}`); };
function parseTimes(v) {
  const parts = String(v).toLowerCase().replace(/\band\b/g, ',').split(/[,;/]+/).map(x => x.trim()).filter(Boolean);
  const out = [];
  for (const x of parts) {
    if (/^(noon|midday)$/.test(x)) { out.push('12:00'); continue; }
    if (/^(midnight)$/.test(x)) { out.push('00:00'); continue; }
    const m = x.replace(/\./g, '').match(/^(\d{1,2})(?::?(\d{2}))?\s*(am|pm|a|p)?$/);
    if (!m) throw new Error(`I couldn't read the time "${x}". Try something like 8am, 8pm.`);
    let h = +m[1]; const mi = +(m[2] || 0), ap = m[3]?.[0];
    if (mi > 59 || h > 23 || (ap && (h < 1 || h > 12))) throw new Error(`"${x}" isn't a time of day.`);
    if (ap === 'p' && h < 12) h += 12; if (ap === 'a' && h === 12) h = 0;
    out.push(`${pad(h)}:${pad(mi)}`);
  }
  if (!out.length) throw new Error('Add at least one time, like 8am');
  return [...new Set(out)].sort().slice(0, 6);
}
const ago = ts => { const s = (Date.now() - new Date(ts)) / 1000; if (s < 90) return 'just now'; if (s < 3600) return Math.round(s / 60) + 'm ago'; if (s < 86400) return Math.round(s / 3600) + 'h ago'; return short(ts); };
const store = { get(k) { try { return localStorage.getItem(k) } catch { return null } }, set(k, v) { try { v == null ? localStorage.removeItem(k) : localStorage.setItem(k, v) } catch {} } };
async function q(p) { const { data, error } = await p; if (error) throw error; return data; }

function toast(msg) { const t = $('#toast'); t.textContent = msg; t.classList.add('on'); clearTimeout(toast.h); toast.h = setTimeout(() => t.classList.remove('on'), 3000); }
// Focus goes to the panel, not its first box: that popped up the keyboard, which hid half the form and its buttons
function sheet(html) { $('#sheet').innerHTML = html; $('#scrim').classList.add('on'); const el = $('#sheet'); el.scrollTop = 0; el.focus({ preventScroll: true }); }
function closeSheet() { $('#scrim').classList.remove('on'); Draft.clear(); if (S.tour) Tour.finish(); }
// Unsaved text in Log time / Add cost / Update survives the screen refresh Android does when
// light/dark mode changes. That refresh starts a new web view (sessionStorage is empty, the page opens at
// the start URL), so the draft and the open tab go in localStorage and only count for 30 minutes.
// Cleared on Cancel, tap-outside, Back or save.
const DRAFT_FORMS = { 'f-log': f => Sheets.log('', f.dataset.ask, f.dataset.kind, f.dataset.date || ''), 'f-cost': () => Sheets.cost(), 'f-upd': () => Sheets.update() };
const Draft = {
  key: 'ct-draft',
  save() {
    const f = $('#scrim.on #sheet form'); if (!f || !DRAFT_FORMS[f.id]) return;
    const vals = {}; f.querySelectorAll('input[id], textarea[id]').forEach(el => { vals[el.id] = el.value; });
    store.set(this.key, JSON.stringify({ form: f.id, ask: f.dataset.ask || '', kind: f.dataset.kind || '', date: f.dataset.date || '', circle: S.circleId, uid: S.uid, tab: route(), at: Date.now(), vals }));
  },
  clear() { store.set(this.key, null); },
  restore() {
    let d; try { d = JSON.parse(store.get(this.key) || 'null'); } catch {}
    if (!d || !DRAFT_FORMS[d.form] || d.circle !== S.circleId || d.uid !== S.uid || Date.now() - d.at > 30 * 60e3) return this.clear();
    if (d.tab && route() !== d.tab) { history.replaceState(null, '', '#' + d.tab); render(); }
    DRAFT_FORMS[d.form]({ dataset: { ask: d.ask, kind: d.kind, date: d.date } });
    for (const [id, v] of Object.entries(d.vals)) { const el = document.getElementById(id); if (el) el.value = v; }
  },
};
document.addEventListener('input', e => { if (e.target.closest('#sheet')) Draft.save(); });
$('#scrim').addEventListener('click', e => { if (e.target.id === 'scrim') closeSheet(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeSheet(); });
// iPhone: the keyboard doesn't shrink the page, iOS slides the whole page up instead and the header runs
// under the clock. While it's open, size the app to the space above it and undo the slide.
// Android already resizes the page itself, so the two heights match there and this does nothing.
const VV = window.visualViewport;
function fitKeyboard() {
  if (VV.scale > 1.01) return;   // pinch-zoomed, not a keyboard
  const root = document.documentElement, typing = document.activeElement?.matches('input, textarea, select');
  // The page itself never scrolls (main and the sheet do), so any slide while typing is iOS's. With a hardware
  // keyboard only a thin bar shows and the height may not change, so undo the slide before looking at the height.
  if (typing && (window.scrollY || VV.offsetTop)) window.scrollTo(0, 0);
  if (!typing || window.innerHeight - VV.height < 20) { root.style.removeProperty('--app-h'); return; }
  const h = Math.round(VV.height) + 'px', changed = root.style.getPropertyValue('--app-h') !== h;
  root.style.setProperty('--app-h', h);
  if (changed) document.activeElement.scrollIntoView({ block: 'nearest' });
}
if (VV) { VV.addEventListener('resize', fitKeyboard); VV.addEventListener('scroll', fitKeyboard); window.addEventListener('scroll', fitKeyboard); document.addEventListener('focusin', () => requestAnimationFrame(fitKeyboard)); }
function fail(e) { console.error(e); toast(e?.message?.includes('Failed to fetch') ? 'No connection. Try again in a moment.' : (e?.message?.replace(/^That ask\b/, 'That task') || 'Something went wrong')); }

// Share text with the circle: native share sheet on phones, else a text message, else copy.
function offerShare(title, text, note = 'Anyone with notifications turned on will see it. Want to text everyone too?') {
  $('#toast').classList.remove('on');   // it would cover this question
  sheet(`${'<h2 id="sheet-title">'+title+'</h2>'}<p class="m" style="margin:0">${note}</p>
    <div class="pair"><button class="ghost" data-a="close">Skip</button><button class="btn" data-a="sharelink" data-text="${esc(text)}">Text my circle</button></div>`);
}
async function shareText(text) {
  if (NATIVE) { try { await NShare.share({ text }); } catch {} return; }
  try { if (navigator.share) { await navigator.share({ text }); return; } } catch (e) { if (e.name === 'AbortError') return; }
  location.href = 'sms:?&body=' + encodeURIComponent(text);
}

/* ---------- push notifications ---------- */
// Android app: Firebase Cloud Messaging through Capacitor's PushNotifications plugin.
// Web app: Web Push through sw.js (Chrome on Android; on iPhone only once added to the Home Screen).
// Each device's address goes in push_subs; the server's notify function sends asks, updates,
// payments, reminders and join requests. "ct-push" remembers this device's choice: on, off, or not asked.
const Push = {
  // In the phone apps, only if this build includes the push plugin
  supported: () => NATIVE ? !!(CAP.isPluginAvailable?.('PushNotifications') ?? (CAP.PluginHeaders || []).some(h => h.name === 'PushNotifications')) : ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window),
  choice: () => store.get('ct-push'),
  blocked: () => !NATIVE && typeof Notification !== 'undefined' && Notification.permission === 'denied',
  async save(kind, token) {
    store.set('ct-push-token', token);
    await q(sb.rpc('save_push_sub', { p_kind: kind, p_token: token }));
  },
  async webSub(ask) {
    const reg = await navigator.serviceWorker.register('sw.js');
    await navigator.serviceWorker.ready;
    let sub = await reg.pushManager.getSubscription();
    if (!sub && ask) {
      const raw = atob(VAPID_PUBLIC_KEY.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - VAPID_PUBLIC_KEY.length % 4) % 4));
      sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: Uint8Array.from(raw, c => c.charCodeAt(0)) });
    }
    return sub;
  },
  // ask=true when the person tapped "Turn on"; false for the quiet re-check at start-up
  async enable(ask = true) {
    if (NATIVE) {
      let perm = await NPush.checkPermissions();
      if (perm.receive !== 'granted' && ask) perm = await NPush.requestPermissions();
      if (perm.receive !== 'granted') { if (ask) store.set('ct-push', 'off'); return false; }
      store.set('ct-push', 'on');
      await NPush.register();   // the token arrives in the 'registration' listener below
      return true;
    }
    if (ask && Notification.permission === 'default') await Notification.requestPermission();
    if (Notification.permission !== 'granted') { if (ask) store.set('ct-push', 'off'); return false; }
    const sub = await this.webSub(ask);
    if (!sub) return false;
    store.set('ct-push', 'on');
    await this.save('web', JSON.stringify(sub));
    return true;
  },
  async disable(forget = false) {
    const t = store.get('ct-push-token');
    try { if (t) await q(sb.from('push_subs').delete().eq('token', t)); } catch {}
    try { if (NATIVE) await NPush.unregister(); else (await (await navigator.serviceWorker.getRegistration())?.pushManager.getSubscription())?.unsubscribe(); } catch {}
    store.set('ct-push-token', null); store.set('ct-push', forget ? null : 'off');
  },
  status() {
    if (!this.supported()) return 'unsupported';
    if (this.blocked()) return 'blocked';
    return this.choice() === 'on' ? 'on' : 'off';
  }
};
if (NATIVE && Push.supported()) {
  // Android hands back a Firebase token; iPhone hands back an Apple (APNs) device token, sent straight to Apple
  NPush.addListener('registration', ({ value }) => { if (S.uid && value) Push.save(CAP.getPlatform?.() === 'ios' ? 'apns' : 'fcm', value).catch(e => console.warn('push save', e)); });
  // Without an address nothing can arrive, so don't leave Settings saying On. (A phone that already has one keeps it.)
  NPush.addListener('registrationError', e => {
    console.warn('push registration', e);
    if (store.get('ct-push-token') || Push.choice() !== 'on') return;
    store.set('ct-push', 'off');
    if (S.d) toast("Notifications couldn't be turned on. Try again in Settings.");
  });
  NPush.addListener('pushNotificationReceived', async n => { if (S.d) { try { await loadData(); render(); } catch {} } toast(n.title || 'New in Carry Together'); });
  NPush.addListener('pushNotificationActionPerformed', async ({ notification }) => {
    const { tab, circle } = notification?.data || {};
    if (circle) store.set('ct-circle', circle);   // the app may still be starting: it opens the saved circle if you're in it
    if (circle && circle !== S.circleId && S.circles.some(c => c.circle_id === circle)) { try { await switchCircle(circle); } catch (e) { return fail(e); } }
    if (tab) location.hash = '#' + tab;
  });
}

/* ---------- state ---------- */
const S = { session: null, uid: null, circles: [], circleId: null, d: null, recSel: null, every: 0, week: 0, tour: null };
// Invite links always point at the public web app, which works with or without the Android app.
const appUrl = () => NATIVE ? PUBLIC_URL : location.origin + location.pathname;

const inviteToken = v => { v = String(v || '').trim(); const m = v.match(/[?&]invite=([^&#\s]+)/); return m ? decodeURIComponent(m[1]) : (/^[\w-]{8,}$/.test(v) ? v : null); };
const params = new URLSearchParams(location.search);
if (params.get('circle')) { store.set('ct-circle', params.get('circle')); history.replaceState(null, '', location.pathname + location.hash); }   // from a web alert
if (params.get('invite')) { store.set('ct-invite', params.get('invite')); history.replaceState(null, '', location.pathname + location.hash); }

async function loadCircles() {
  const rows = await q(sb.from('members').select('circle_id, display_name, role, status, circles(care_for)').eq('user_id', S.uid));
  S.circles = rows.filter(r => r.status === 'active');
  S.waiting = rows.filter(r => r.status === 'pending');
  const saved = store.get('ct-circle');
  S.circleId = S.circles.find(c => c.circle_id === saved)?.circle_id || S.circles[0]?.circle_id || null;
}

// Loads the circle on screen, or with `to`, another one. The circle and its data change together at the end, so a
// slow or failed load can never leave one circle's name over another's information.
async function loadData(to) {
  const c = to || S.circleId;
  if (to) S.wanted = to;
  const [members, asks, costs, entries, updates, payments, nudges, meds, doses, turns] = await Promise.all([
    q(sb.from('members').select('*').eq('circle_id', c).order('joined_at')),
    q(sb.from('asks').select('*').eq('circle_id', c).order('created_at', { ascending: false })),
    q(sb.from('costs').select('*').eq('circle_id', c).order('spent_on', { ascending: false })),
    q(sb.from('entries').select('*').eq('circle_id', c).order('entry_date', { ascending: false }).order('created_at', { ascending: false })),
    q(sb.from('updates').select('*').eq('circle_id', c).order('created_at', { ascending: false }).limit(20)),
    q(sb.from('payments').select('*').eq('circle_id', c).order('created_at', { ascending: false })),
    q(sb.from('nudges').select('*').eq('circle_id', c).order('sent_at', { ascending: false })),
    q(sb.from('meds').select('*').eq('circle_id', c).order('created_at')),
    q(sb.from('doses').select('*').eq('circle_id', c).order('given_at', { ascending: false })),
    q(sb.from('turns').select('*').eq('circle_id', c).gte('on_date', addDays(todayISO(), -70)).order('on_date', { ascending: false }))
  ]);
  const ids = updates.map(u => u.id);
  const reads = ids.length ? await q(sb.from('update_reads').select('*').in('update_id', ids)) : [];
  const all = await q(sb.from('members').select('user_id, display_name, status').eq('circle_id', c));
  if (to ? S.wanted !== to : c !== S.circleId) return;   // they switched while this was loading
  S.circleId = c;
  S.d = { members: members.filter(m => m.status === 'active'), pending: members.filter(m => m.status === 'pending'), former: members.filter(m => m.status === 'removed' && m.left_at), all, asks: asks.filter(a => !a.ended_at || a.weekly), costs, entries, updates, payments, nudges, reads, meds, doses, turns };
  if (!S.recSel || !S.d.members.concat(S.d.former).some(m => m.user_id === S.recSel)) S.recSel = S.uid;
}

async function switchCircle(id) {
  await loadData(id);
  if (S.circleId !== id) return;   // they picked another one meanwhile
  store.set('ct-circle', id); S.week = 0;
  closeSheet(); render(); $('#screen').scrollTop = 0;
}

const me = () => S.d.members.find(m => m.user_id === S.uid);
// Organizers approve and remove people. The database still calls the role 'caregiver' so older app versions keep working.
const isOrganizer = () => me()?.role === 'caregiver';
const nm = id => id === S.uid ? 'You' : plain(id);
const plain = id => S.d.all.find(m => m.user_id === id)?.display_name || 'Someone';
const careFor = () => S.circles.find(c => c.circle_id === S.circleId)?.circles?.care_for || 'Mom';
// "Mom's", "the kids'"
const poss = n => n + (/s$/i.test(n) ? "'" : "'s");
const others = () => S.d.members.filter(m => m.user_id !== S.uid);
// Everyone in the money math: current members plus people who've left (see ledger.js)
const ledgerMembers = () => S.d.members.concat(S.d.former);
const isFormer = id => S.d.former.some(m => m.user_id === id);
const who = id => plain(id) + (isFormer(id) && plain(id) !== 'Former member' ? ' (left the circle)' : '');
const inSplit = id => S.d.members.find(m => m.user_id === id)?.shares_costs !== false;
// Medications shows only where it's switched on for everyone or the circle already tracks one (config.js)
const medsOn = () => MEDS_FOR_EVERYONE || S.d.meds.length > 0;
const canStop = med => med.created_by === S.uid || isOrganizer();
const medLabel = med => med.name + (med.dose ? ' · ' + med.dose : '');

/* ---------- boot ---------- */
async function boot() {
  try {
    S.session = (await sb.auth.getSession()).data.session;
    if (/access_token|error_description/.test(location.hash)) history.replaceState(null, '', location.pathname + '#home');
    if (!S.session) return viewSignIn();
    S.uid = S.session.user.id;
    const invite = store.get('ct-invite');
    if (invite) return viewJoin(invite);
    await loadCircles();
    if (!S.circleId) return S.waiting.length ? viewWaiting() : viewStart();
    await loadData();
    if (!location.hash || location.hash === '#') {  // fresh web view after Android's light/dark refresh: back to the same tab
      let t; try { t = JSON.parse(store.get('ct-tab') || 'null'); } catch {}
      if (t && V[t.tab] && Date.now() - t.at < 60e3) history.replaceState(null, '', '#' + t.tab);
    }
    render();
    Draft.restore();
    Tour.start();
    if (Push.choice() === 'on' && Push.supported()) Push.enable(false).catch(e => console.warn('push', e));
  } catch (e) { fail(e); viewError(); }
}
sb.auth.onAuthStateChange(ev => { if (ev === 'SIGNED_IN' && !S.uid) boot(); if (ev === 'SIGNED_OUT') { S.uid = null; S.d = null; boot(); } });

function bare(html) { $('#nav').hidden = true; $('#screen').innerHTML = html; }

function viewError() { bare(`<div class="center"><div class="brand">Carry Together</div><p>We couldn't load your circle's information.</p><button class="btn" data-a="reload">Try again</button></div>`); }

function viewSignIn(sent) {
  const invited = !!store.get('ct-invite');
  bare(`<div class="center">
    <div class="brand">Carry Together</div>
    ${S.deleted ? `<div class="card done"><div class="t">Your account was deleted</div><div class="m">Thanks for using Carry Together. You can start fresh with the same email any time.</div></div>` : ''}
    <p style="margin:0">${invited ? 'You were invited to help care for someone. Sign in to join.' : 'Share the care of a child, parent, friend or pet. See who\'s doing what, share costs and keep everyone up to date.'}</p>
    ${sent ? `<div class="card done"><div class="t">Check your email</div><div class="m">We sent a sign-in code to ${esc(sent)}. ${NATIVE ? 'Type it below.' : 'Type it below, or tap the link in the email on this phone.'} No password needed.</div></div>
    <form id="f-code" class="card" data-email="${esc(sent)}"><div class="field"><label for="oc">Sign-in code</label><input id="oc" inputmode="numeric" autocomplete="one-time-code" required minlength="6" maxlength="8" pattern="[0-9]{6,8}" placeholder="123456"></div><button class="btn wide">Sign in</button></form>
    <button class="link" data-a="again">Use a different email</button>` :
    `<form id="f-signin" class="card"><div class="field"><label for="em">Your email</label><input id="em" type="email" autocomplete="email" required placeholder="you@example.com"></div><button class="btn wide" id="sendlink">Email me a sign-in code</button></form>
    ${NATIVE && !invited ? '<button class="link" data-a="pasteinvite">New here with an invite link? Paste it</button><div class="m" style="text-align:center">Already joined? Just sign in with the same email.</div>' : ''}`}
    <div class="beta">FieldVector LLC · Your circle's information is visible only to the people in it.</div>
  </div>`);
}

function viewJoin(token) {
  bare(`<div class="center"><div class="brand">Join the care circle</div>
    <form id="f-join" class="card"><div class="field"><label for="jn">Your first name</label><input id="jn" required maxlength="40" autocomplete="given-name"></div>
    <button class="btn wide">Join</button></form>
    <button class="link" data-a="noinvite">I don't want to join this circle</button></div>`);
  $('#f-join').dataset.token = token;
}

function viewWaiting() {
  const w = S.waiting[0];
  bare(`<div class="center"><div class="brand">Waiting for approval</div>
    <div class="card done"><div class="m">You asked to join ${esc(w.circles?.care_for ? poss(w.circles.care_for) : 'the')} circle as ${esc(w.display_name)}. An organizer needs to approve you in Carry Together. Nothing is shared with you until then.</div></div>
    <button class="btn wide" data-a="reload">Check again</button>
    <button class="link" data-a="signout">Sign out</button></div>`);
}

function viewStart() {
  bare(`<div class="center"><div class="brand">Start a care circle</div>
    <p style="margin:0" class="m">You'll be the organizer. Next, you'll get one link to text to family, friends, a babysitter or anyone helping.</p>
    <form id="f-start" class="card">
      <div class="field"><label for="sn">Your first name</label><input id="sn" required maxlength="40" autocomplete="given-name"></div>
      <div class="field"><label for="sc">Who are you caring for?</label><input id="sc" required maxlength="60" placeholder="Mom, Grandpa Jo, the kids, Archie the dog…"></div>
      <button class="btn wide">Create circle</button></form>
    <div class="m" style="text-align:center">Already invited? ${NATIVE ? '<button class="link" data-a="pasteinvite">Paste the invite link you were sent</button>' : 'Open the invite link you were sent.'}</div>
    <button class="link" data-a="signout">Sign out</button></div>`);
}

/* ---------- main screens ---------- */
const route = () => { const r = (location.hash || '#home').slice(1); return V[r] ? r : 'home'; };
function render() {
  if (!S.d) return;
  const r = route();
  store.set('ct-tab', JSON.stringify({ tab: r, at: Date.now() }));
  $('#nav').hidden = false;
  $('#screen').innerHTML = V[r]();
  document.querySelectorAll('#nav a').forEach(a => a.dataset.r === r ? a.setAttribute('aria-current', 'page') : a.removeAttribute('aria-current'));
  if (r === 'home') markRead();
  fitStats();
}
// Summary cards: three across when they fit, one column when a number would overflow its card
// (measured, because Android's text zoom and Samsung screen zoom don't scale CSS sizes predictably).
function fitStats() {
  document.querySelectorAll('.stats').forEach(st => {
    st.classList.remove('stack');
    const tight = [...st.querySelectorAll('b')].some(b => b.scrollWidth > b.clientWidth + 1);
    if (tight) st.classList.add('stack');
  });
}
window.addEventListener('resize', fitStats);
window.addEventListener('hashchange', () => { if (S.d) { render(); $('#screen').scrollTop = 0; } });
// Keep an open screen current: when the app comes back into view, when an alert arrives (sw.js tells us), and every
// two minutes while it's showing. Never while a form or question is open, and only redraws if something changed.
async function refresh() {
  const idle = () => document.visibilityState === 'visible' && S.d && !$('#scrim.on') && !document.activeElement?.matches('input, textarea, select');
  if (!idle()) return;
  const circle = S.circleId, was = JSON.stringify(S.d);
  try { await loadData(); } catch { return; }
  if (circle !== S.circleId || JSON.stringify(S.d) === was) return;
  if (!idle()) return;   // they opened something meanwhile; the new data shows next time the screen is drawn
  const y = $('#screen').scrollTop; render(); $('#screen').scrollTop = y;
}
document.addEventListener('visibilitychange', refresh);
setInterval(refresh, 120e3);
if ('serviceWorker' in navigator) navigator.serviceWorker.addEventListener?.('message', e => { if (e.data === 'ct-refresh') refresh(); });

const hr = '<hr style="border:0;border-top:1px solid var(--line);margin:0">';
const V = {
  home() {
    const d = S.d, open = alsoOpen().slice(0, 3);
    const L = balances(ledgerMembers(), d.costs, d.payments);
    const mine = L.owes.filter(o => o.from === S.uid || o.to === S.uid), u = d.updates[0];
    const seen = u ? d.reads.filter(r => r.update_id === u.id && r.user_id !== u.author).map(r => plain(r.user_id)) : [];
    return `<div class="top"><div class="grow"><div class="eyebrow">Caring for ${esc(careFor())} · ${d.members.map(m => esc(m.display_name)).join(', ')}</div><h1>This week</h1>${S.circles.length > 1 ? '<button class="link" data-a="circles">Switch circle</button>' : ''}</div><button class="ghost" data-a="log">Add time</button></div>
    ${isOrganizer() ? d.pending.map(p => `<section class="card warm"><div class="t">${esc(p.display_name)} wants to join</div><div class="m">They opened your invite link and signed in as a new member. Only approve people you know.</div><div class="pair"><button class="ghost amb" data-a="decline" data-id="${p.user_id}">Decline</button><button class="btn amb" data-a="approve" data-id="${p.user_id}">Approve</button></div></section>`).join('') : ''}
    ${d.members.length < 2 && !d.pending.length ? `<section class="card warm"><div class="t">Invite people to help</div><div class="m">Carry Together works best once everyone helping has joined. Send one link by text.</div><button class="btn amb wide" data-a="invite">Get the invite link</button></section>` : ''}
    ${Push.supported() && !Push.choice() && !Push.blocked() ? `<section class="card"><div class="t">Turn on notifications</div><div class="m">Hear when something changes in ${esc(poss(careFor()))} circle. You can turn them off in Settings.</div><div class="pair"><button class="ghost" data-a="pushlater">Not now</button><button class="btn" data-a="pushon">Turn on</button></div></section>` : ''}
    ${medsCard()}
    ${lateRefillsCard()}
    ${unmarkedCard()}
    ${weekCard()}
    ${open.length ? `<section class="card"><div class="head"><h2>Other tasks that need someone</h2><a class="link" href="#asks">See all</a></div>
      ${open.map(a => `<div class="row"><div class="grow"><div class="t">${esc(a.title)}</div><div class="m">${esc(whenOf(a) || 'Any time')} · added by ${esc(a.created_by === S.uid ? 'you' : plain(a.created_by))}</div></div><button class="ghost" data-a="take" data-id="${a.id}">I'll do it</button></div>`).join(hr)}
    </section>` : ''}
    <a href="#money" class="card warm" style="text-decoration:none;color:inherit;flex-direction:row;align-items:center"><div class="grow"><div class="m" style="color:var(--amber);font-weight:600">Shared costs</div>
      <div class="t">${mine.length ? mine.map(o => o.from === S.uid ? `Your share to ${esc(plain(o.to))}: ${usd(o.cents)}` : `${esc(poss(plain(o.from)))} share to you: ${usd(o.cents)}`).join('<br>') : "Everyone's paid up"}</div>
      <div class="m">${L.total ? usd(L.total) + ' shared so far' : 'No shared costs yet'}</div></div><svg class="ico" viewBox="0 0 24 24" aria-hidden="true" style="color:var(--amber)"><path d="M9 6l6 6-6 6"/></svg></a>
    <section class="card"><div class="head"><h2>Latest update</h2><span class="m">${u ? esc(nm(u.author)) + ' · ' + ago(u.created_at) : ''}</span></div>
      ${u ? `<p style="margin:0;white-space:pre-line">${esc(u.body)}</p><div class="m">${seen.length ? 'Seen by ' + seen.map(esc).join(', ') : 'Not seen yet'}</div>` : '<div class="empty">No updates yet.</div>'}
      <button class="ghost wide" data-a="update">Post an update to everyone</button></section>
    ${!medsOn() || S.d.meds.some(x => x.active) ? '' : '<button class="link" data-a="meds" style="align-self:center">Track a medication</button>'}
    <div class="pair"><button class="ghost" data-a="invite">Invite someone</button><button class="ghost" data-a="settings">Settings</button></div>`;
  },
  asks() {
    const d = S.d, today = todayISO(), rep = d.asks.filter(a => a.weekly && !a.ended_at), once = d.asks.filter(a => !a.weekly && !a.refill_days && !a.done_at), open = byDay(once.filter(a => !a.taken_by)), taken = byDay(once.filter(a => a.taken_by)), refills = openRefills(d.asks);
    const row = (a, meta, btn = '') => `<div class="row"><button class="turnb" data-a="turn" data-id="${a.id}" data-date="${nextDate(a, today)}"><span class="t">${esc(a.title)}</span><span class="m">${meta}</span></button>${btn}</div>`;
    const history = a => { const k = a.on_date ? kept(a, d.turns, today) : { done: a.kept, of: a.due }; return k.of ? ` · done ${k.done} of the last ${k.of}` : ''; };
    return `<div class="top"><div class="grow"><div class="eyebrow">Caring for ${esc(careFor())}</div><h1>To do</h1></div><button class="btn" data-a="plan">Add</button></div>
    <h2>Needs someone</h2>
    <div class="list">${open.map(a => row(a, `${esc(whenOf(a) || 'Any time')} · added by ${esc(a.created_by === S.uid ? 'you' : plain(a.created_by))}`, `<button class="ghost" data-a="take" data-id="${a.id}">I'll do it</button>`)).join('') || '<div class="empty">Every task has someone</div>'}</div>
    <h2>Repeats</h2>
    <div class="list">${rep.map(a => row(a, `${esc(whenOf(a) || 'Weekly')} · ${a.taken_by ? esc(nm(a.taken_by)) : '<b class="need">needs someone</b>'}${history(a)}`,
      a.on_date ? '' : canEdit(a) ? `<button class="ghost" data-a="editask" data-id="${a.id}">Set a day</button>` : a.taken_by ? '' : `<button class="ghost" data-a="take" data-id="${a.id}">I'll do it</button>`)).join('') || '<div class="empty">Nothing repeats yet. Choose “Every week” or “Every 2 weeks” when you add something.</div>'}</div>
    <h2>Refills</h2>
    <div class="list">${refills.map(a => row(a, `${a.on_date < today ? '<b class="need">Was due' : 'Due'} ${dayName(a.on_date)}, ${shortDate(a.on_date)}${a.on_date < today ? '</b>' : ''} · ${a.taken_by ? esc(nm(a.taken_by)) : '<b class="need">needs someone</b>'}`, `<button class="ghost" data-a="pickup" data-id="${a.id}">Picked up</button>`)).join('') || '<div class="empty">Get an alert before a refill is due, and another if it gets missed.</div>'}</div>
    <button class="ghost wide" data-a="refill">Add a refill reminder</button>
    ${taken.length ? `<h2>Someone is doing it</h2><div class="list">${taken.map(a => row(a, `${esc(whenOf(a) || 'Any time')} · ${esc(nm(a.taken_by))}`, a.taken_by === S.uid && (!a.on_date || a.on_date <= today) ? `<button class="ghost" data-a="finish" data-id="${a.id}">Done</button>` : '')).join('')}</div>` : ''}`;
  },
  money() {
    const d = S.d, L = balances(ledgerMembers(), d.costs, d.payments);
    const mine = L.owes.filter(o => o.from === S.uid), toMe = L.owes.filter(o => o.to === S.uid), rest = L.owes.filter(o => o.from !== S.uid && o.to !== S.uid);
    const pending = (f, t) => d.payments.find(p => p.status === 'sent' && p.from_user === f && p.to_user === t);
    const lastNudge = id => d.nudges.find(n => n.to_user === id && n.from_user === S.uid);
    const confirmed = d.payments.filter(p => p.status === 'confirmed');
    return `<div class="top"><div class="grow"><div class="eyebrow">Caring for ${esc(careFor())}</div><h1>Money</h1></div><button class="btn" data-a="cost">Add a cost</button></div>
    <section class="card"><div class="m">Shared costs so far · shared evenly by ${sharers(d.members).length} ${sharers(d.members).length === 1 ? 'person' : 'people'}</div><div class="big">${usd(L.total)}</div><div class="m">${usd(L.share)} each${d.members.some(m => m.shares_costs === false) ? ` · doesn't share costs: ${d.members.filter(m => m.shares_costs === false).map(m => esc(nm(m.user_id))).join(', ')}` : ''}${d.former.length ? ' · people who left keep their share of costs from before they left' : ''}</div></section>
    ${mine.map(o => { const p = pending(o.from, o.to); return p ?
      `<section class="card done"><div class="t">You sent ${usd(p.amount_cents)} to ${esc(who(o.to))} by ${esc(p.via)}</div><div class="m">${isFormer(o.to) ? `They've left the circle, so an organizer confirms it once it arrives.` : `${esc(plain(o.to))} will confirm when it arrives. Only the person paid can mark it settled.`}</div></section>` :
      `<section class="card warm"><div class="m" style="color:var(--amber);font-weight:600">Your share to ${esc(who(o.to))}</div><div class="big">${usd(o.cents)}</div>${isFormer(o.to) ? `<div class="m">For costs from before they left the circle.</div>` : ''}<button class="btn amb wide" data-a="pay" data-to="${o.to}" data-c="${o.cents}">Pay ${esc(plain(o.to))}</button></section>`; }).join('')}
    ${toMe.length ? `<h2>Coming to you</h2>${toMe.map(o => { const p = pending(o.from, o.to), n = lastNudge(o.from); return `<section class="card warm"><div class="grow"><div class="t">${p ? `${esc(plain(o.from))} says they sent ${usd(p.amount_cents)} by ${esc(p.via)}` : `${isFormer(o.from) ? `Share from ${esc(who(o.from))}` : `${esc(poss(plain(o.from)))} share to you`}: ${usd(o.cents)}`}</div><div class="m">${p ? 'Check that it arrived, then confirm' : isFormer(o.from) ? `They've left the circle. Settle up with them directly, then mark it here.` : n ? 'Reminded ' + short(n.sent_at) : 'No reminder sent yet'}</div></div>
      <div class="pair">${p || isFormer(o.from) ? '' : `<button class="btn amb" data-a="nudge" data-to="${o.from}" data-c="${o.cents}">Remind them</button>`}<button class="ghost amb" data-a="paid" data-from="${o.from}" data-c="${p ? p.amount_cents : o.cents}" data-pid="${p ? p.id : ''}">They paid me</button></div></section>`; }).join('')}
      <div class="m">They pay in their own app. No money passes through Carry Together.</div>` : ''}
    ${!mine.length && !toMe.length ? `<section class="card done"><div class="t">Everyone's paid up</div></section>` : ''}
    ${rest.map(o => { const p = pending(o.from, o.to); return isOrganizer() && p && isFormer(o.to) ?
      `<section class="card warm"><div class="grow"><div class="t">${esc(plain(o.from))} says they sent ${esc(who(o.to))} ${usd(p.amount_cents)} by ${esc(p.via)}</div><div class="m">They can't confirm it now, so you can once you know it arrived.</div></div><button class="ghost amb" data-a="confirmfor" data-pid="${p.id}">Confirm for them</button></section>` :
      `<div class="m">From ${esc(who(o.from))} to ${esc(who(o.to))}: ${usd(o.cents)}</div>`; }).join('')}
    <h2>Costs</h2>
    <div class="list">${d.costs.map(c => `<div class="row"><div class="grow"><div class="t">${esc(c.name)}</div><div class="m">Paid by ${esc(nm(c.paid_by))} · ${short(c.spent_on)}</div></div><b>${usd(c.amount_cents)}</b></div>`).join('') || '<div class="empty">Add the first shared cost: groceries, copays, school supplies, vet bills…</div>'}</div>
    ${confirmed.length ? `<h2>Paid back</h2><div class="list">${confirmed.map(p => `<div class="row"><div class="grow"><div class="t">${esc(plain(p.from_user))} paid ${esc(plain(p.to_user))}</div><div class="m">${esc(p.via)} · confirmed ${short(p.confirmed_at || p.created_at)}</div></div><b>${usd(p.amount_cents)}</b></div>`).join('')}</div>` : ''}`;
  },
  record() {
    const d = S.d, m = S.recSel, ym = thisMonth();
    const ent = d.entries.filter(e => e.user_id === m), paidMonth = d.costs.filter(c => c.paid_by === m && c.spent_on.startsWith(ym)).reduce((a, c) => a + c.amount_cents, 0);
    const hrs = ent.filter(e => e.entry_date.startsWith(ym)).reduce((a, e) => a + Number(e.hours || 0), 0);
    const items = recordItems(m), all = hoursByMember(d.members, d.entries, ym), total = Object.values(all).reduce((a, b) => a + b, 0);
    const shades = ['var(--teal)', '#6FB3A9', '#A9CBC4', '#C9D9D5', '#DCE7E4'];
    return `<div class="grow"><div class="eyebrow">Caring for ${esc(careFor())}</div><h1>Record</h1></div>
    <div class="seg" role="group" aria-label="Whose record">${d.members.concat(d.former).map(x => `<button data-rec="${x.user_id}" aria-pressed="${x.user_id === m}">${esc(x.display_name)}${isFormer(x.user_id) && x.display_name !== 'Former member' ? ' (left)' : ''}</button>`).join('')}</div>
    <div class="stats"><div><b>${+hrs.toFixed(1)}</b><span class="m">hours</span></div><div><b>${ent.filter(e => e.entry_date.startsWith(ym)).length}</b><span class="m">times</span></div><div><b>${usd(Math.round(paidMonth / 100) * 100)}</b><span class="m">spent</span></div></div>
    <div class="m" style="margin-top:-6px">${monthName()} · saved entries can't be changed or deleted</div>
    <h2>Log</h2>
    <div class="list">${items.map(e => `<div class="row" style="align-items:flex-start"><div style="width:52px;flex:none;font-size:15px;font-weight:600;color:var(--teal)">${short(e.date)}</div><div class="grow"><div class="t">${esc(e.what)}</div><div class="m">${esc(e.meta)}</div></div></div>`).join('') || '<div class="empty">Nothing added yet</div>'}</div>
    <section class="card"><div class="head"><h2>Time spent helping</h2><span class="m">${monthName()}</span></div>
      ${total ? `<div class="bar">${d.members.map((x, i) => `<div style="flex:${all[x.user_id] || 0};background:${shades[i % shades.length]}"></div>`).join('')}</div>
      <div class="head" style="font-size:15px">${d.members.map(x => `<span><b>${esc(x.display_name)}</b> ${+(all[x.user_id] || 0).toFixed(1)} hrs</span>`).join('')}</div>` : '<div class="m">No time added this month.</div>'}</section>
    <button class="ghost wide" data-a="export">Download as a spreadsheet</button>
    <div class="m" style="text-align:center">Keep a copy for your own files.</div>`;
  }
};

/* ---------- the shared week ---------- */
// When an ask happens, in words. Older asks have only typed text.
const whenOf = a => a.on_date ? whenText(a.on_date, a.at_time, a.weekly, a.every_weeks) : a.when_text;
const dayChoice = (day, a) => !day ? (a?.weekly ? 'pick' : '') : day === todayISO() || day === addDays(todayISO(), 1) ? day : 'pick';
// A plain list instead of the phone's time picker, where AM and PM are easy to mix up. Starts at 6 in the morning,
// every half hour; overnight times come last. A time saved earlier that isn't on the list stays available.
const timeOptions = now => {
  const list = Array.from({ length: 48 }, (_, i) => (i + 12) % 48).map(i => `${pad(i >> 1)}:${i % 2 ? '30' : '00'}`);
  if (now && !list.includes(now)) list.unshift(now);
  const words = t => t === '12:00' ? '12:00 noon' : t === '00:00' ? '12:00 midnight' : clockTime(t) + (t < '06:00' ? ' (overnight)' : t < '12:00' ? ' (morning)' : t < '17:00' ? ' (afternoon)' : ' (evening)');
  return `<option value="">No set time</option>` + list.map(t => `<option value="${t}"${t === now ? ' selected' : ''}>${words(t)}</option>`).join('');
};
const canEdit = a => a.created_by === S.uid || isOrganizer();
const byDay = list => list.slice().sort((a, b) => ((a.on_date || '9') + (a.at_time || '99')).localeCompare((b.on_date || '9') + (b.at_time || '99')));
const weekStart = () => addDays(todayISO(), S.week * 7);
// Open one-time asks the week card isn't already showing: no day set, later on, or a day that's gone by
function alsoOpen() {
  const from = weekStart(), to = addDays(from, 6);
  return byDay(S.d.asks.filter(a => !a.weekly && !a.refill_days && !a.taken_by && !a.done_at && !(a.on_date >= from && a.on_date <= to)));
}

function weekCard() {
  const today = todayISO(), from = weekStart();
  const item = o => {
    const time = o.ask.at_time ? clockTime(o.ask.at_time) + ' · ' : '', refill = !!o.ask.refill_days, mineDue = o.who === S.uid && !o.done && (refill || o.date <= today);
    const status = o.done ? `${refill ? 'Picked up' : 'Done'}${o.who ? ' by ' + esc(o.who === S.uid ? 'you' : plain(o.who)) : ''} ✓` : o.who ? esc(nm(o.who)) : '<b class="need">Needs someone</b>';
    return `<div class="row"><button class="turnb" data-a="turn" data-id="${o.ask.id}" data-date="${o.date}"><span class="t">${esc(o.ask.title)}</span><span class="m">${time}${status}</span></button>${
      !o.who && !o.done && o.date >= today ? `<button class="ghost amb" data-a="${o.ask.weekly ? 'turn' : 'take'}" data-id="${o.ask.id}" data-date="${o.date}">I'll do it</button>` : mineDue ? `<button class="ghost" data-a="${refill ? 'pickup' : o.ask.weekly ? 'turndone' : 'finish'}" data-id="${o.ask.id}" data-date="${o.date}">${refill ? 'Picked up' : 'Done'}</button>` : `<button class="more" data-a="turn" data-id="${o.ask.id}" data-date="${o.date}" aria-label="Details of ${esc(o.ask.title)}">Details</button>`}</div>`;
  };
  return `<section class="card week"><div class="head"><h2>Who's doing what</h2><button class="btn" data-a="plan">Add</button></div>
    <div class="m" style="padding-bottom:8px">${S.week === 0 ? 'Today and the next 6 days' : `${shortDate(from)} to ${shortDate(addDays(from, 6))}`}</div>
    ${days(S.d.asks, S.d.turns, from).map(d => `<div class="day${d.date === today ? ' today' : ''}"><div class="date"><span>${d.date === today ? 'Today' : dayName(d.date)}</span><b>${+d.date.slice(8)}</b></div><div class="grow">${d.items.map(item).join('') || (d.date < today ? '<div class="none">Nothing planned</div>' : `<button class="none" data-a="plan" data-date="${d.date}" aria-label="Add something on ${dayName(d.date, 'long')}, ${shortDate(d.date)}">Nothing planned<span aria-hidden="true">Add</span></button>`)}</div></div>`).join('')}
    <div class="pair weeknav"><button class="ghost" data-a="week" data-n="-1">Previous week</button><button class="ghost" data-a="week" data-n="1">Next week</button></div>
    ${S.week ? '<button class="link" data-a="week" data-n="0" style="align-self:center">Back to today</button>' : ''}</section>`;
}

// Refills past their day. Everyone sees them, and anyone can say it's been picked up.
function lateRefillsCard() {
  const today = todayISO(), late = openRefills(S.d.asks).filter(a => a.on_date < today);
  if (!late.length) return '';
  return `<section class="card warm"><h2>${late.length > 1 ? 'Refills' : 'Refill'} not picked up yet</h2>${late.map(a => `<div class="grow"><div class="t">${esc(a.title)}</div><div class="m">Was due ${dayName(a.on_date, 'long')}, ${shortDate(a.on_date)} · ${a.taken_by ? esc(nm(a.taken_by)) : 'needs someone'}</div></div>
    <div class="pair">${a.taken_by ? `<button class="ghost amb" data-a="turn" data-id="${a.id}" data-date="${a.on_date}">Details</button>` : `<button class="ghost amb" data-a="take" data-id="${a.id}">I'll do it</button>`}<button class="btn amb" data-a="pickup" data-id="${a.id}">Picked up</button></div>`).join(hr)}</section>`;
}

// Your turns from the past week that nobody marked done
function unmarkedCard() {
  const list = unmarked(S.d.asks, S.d.turns, S.uid, todayISO());
  if (!list.length) return '';
  return `<section class="card warm"><h2>Did you do ${list.length > 1 ? 'these' : 'this'}?</h2>${list.map(o => `<div class="grow"><div class="t">${esc(o.ask.title)}</div><div class="m">${dayName(o.date, 'long')}, ${shortDate(o.date)}</div></div>
    <div class="pair"><button class="ghost amb" data-a="${o.ask.weekly ? 'drop' : 'droponce'}" data-id="${o.ask.id}" data-date="${o.date}" data-quiet="1">No</button><button class="btn amb" data-a="${o.ask.weekly ? 'turndone' : 'finish'}" data-id="${o.ask.id}" data-date="${o.date}">Yes</button></div>`).join(hr)}</section>`;
}

function recordItems(m) {
  const d = S.d;
  return [
    ...d.entries.filter(e => e.user_id === m).map(e => ({ date: e.entry_date, what: e.what, meta: [e.hours ? +e.hours + (+e.hours === 1 ? ' hr' : ' hrs') : '', e.miles ? +e.miles + ' mi' : '', 'added ' + short(e.created_at)].filter(Boolean).join(' · '), hours: e.hours, miles: e.miles, amount: '' })),
    ...d.costs.filter(c => c.paid_by === m).map(c => ({ date: c.spent_on, what: c.name, meta: usd(c.amount_cents) + ' shared cost', hours: '', miles: '', amount: (c.amount_cents / 100).toFixed(2) })),
    ...d.doses.filter(x => x.given_by === m).map(x => { const med = d.meds.find(k => k.id === x.med_id); return { date: x.due_date, what: 'Gave ' + (med?.name || 'a medication'), meta: [med?.dose, clock(x.slot) + ' dose', 'given ' + timeOf(x.given_at)].filter(Boolean).join(' · '), hours: '', miles: '', amount: '' }; }),
    ...d.asks.filter(a => a.refill_days && a.done_at && a.taken_by === m).map(a => ({ date: a.picked_up_on || localISO(a.done_at), what: 'Picked up: ' + a.title, meta: 'Refill', hours: '', miles: '', amount: '' })),
    ...d.payments.filter(p => p.status === 'confirmed' && (p.from_user === m || p.to_user === m)).map(p => ({ date: localISO(p.confirmed_at || p.created_at), what: p.from_user === m ? 'Repaid ' + plain(p.to_user) : 'Repaid by ' + plain(p.from_user), meta: usd(p.amount_cents) + ' · ' + p.via, hours: '', miles: '', amount: ((p.from_user === m ? -1 : 1) * p.amount_cents / 100).toFixed(2) }))
  ].sort((a, b) => b.date.localeCompare(a.date));
}

function pushSetting() {
  const st = Push.status();
  if (st === 'unsupported') return `<div class="m">This browser can't show notifications. ${/iphone|ipad/i.test(navigator.userAgent) ? 'On iPhone, tap Share, then “Add to Home Screen,” and open Carry Together from there.' : 'Try Chrome, or the Android app.'}</div>`;
  if (st === 'blocked') return `<div class="m">Notifications are blocked for this site in your browser settings. Allow them there, then come back.</div>`;
  return st === 'on'
    ? `<div class="row"><div class="grow"><div class="t">On</div><div class="m">Anything someone else adds, takes, changes or finishes</div></div><button class="ghost" data-a="pushoff">Turn off</button></div>`
    : `<div class="row"><div class="grow"><div class="t">Off</div><div class="m">You'll need to check the app or wait for a text</div></div><button class="btn" data-a="pushon">Turn on</button></div>`;
}

function costSplitNote() {
  const sh = sharers(S.d.members).filter(m => m.user_id !== S.uid).map(m => esc(m.display_name));
  if (!inSplit(S.uid)) return `Paid by you. You don't share costs, so ${sh.join(' and ') || 'the others'} will pay you back in full.`;
  return `Paid by you. Shared evenly with ${sh.join(' and ') || 'everyone who shares costs, once they join'}.`;
}

// Today's doses: every time of every active medication, and who gave it
function medsCard() {
  const d = S.d, active = d.meds.filter(m => m.active);
  if (!active.length) return '';
  const today = todayISO(), now = new Date(), nowHM = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  const slots = active.flatMap(med => med.times.map(t => ({ med, t, given: d.doses.find(x => x.med_id === med.id && x.due_date === today && x.slot === t) })))
    .sort((a, b) => a.t.localeCompare(b.t) || a.med.name.localeCompare(b.med.name));
  const row = ({ med, t, given }) => {
    const late = !given && t <= nowHM, undo = given && given.given_by === S.uid && Date.now() - new Date(given.given_at) < 9.5 * 60e3;
    return `<div class="row"><div style="width:64px;flex:none;font-size:15px;font-weight:600;color:${late ? 'var(--amber)' : 'var(--teal)'}">${clock(t)}</div><div class="grow"><div class="t">${esc(medLabel(med))}</div><div class="m"${late ? ' style="color:var(--amber);font-weight:600"' : ''}>${given ? `Given by ${esc(nm(given.given_by))} at ${timeOf(given.given_at)}` : late ? 'Due, not given yet' : 'Later today'}</div></div>${given ? (undo ? `<button class="ghost" data-a="undodose" data-id="${given.id}">Undo</button>` : '') : `<button class="${late ? 'btn amb' : 'ghost'}" data-a="gave" data-med="${med.id}" data-t="${t}">Gave it</button>`}</div>`;
  };
  return `<section class="card"><div class="head"><h2>Medications today</h2><button class="link" data-a="meds">Manage</button></div>
    ${slots.map(row).join(hr)}
    <div class="m">Tap “Gave it” right after giving a dose so nobody gives it twice.</div></section>`;
}

async function markRead() {
  const u = S.d.updates[0];
  if (!u || u.author === S.uid || S.d.reads.some(r => r.update_id === u.id && r.user_id === S.uid)) return;
  try { await q(sb.from('update_reads').upsert({ update_id: u.id, user_id: S.uid }, { onConflict: 'update_id,user_id', ignoreDuplicates: true })); S.d.reads.push({ update_id: u.id, user_id: S.uid }); } catch {}
}

/* ---------- sheets ---------- */
const field = (id, lab, attrs = '') => `<div class="field"><label for="${id}">${lab}</label><input id="${id}" ${attrs}></div>`;
const head = t => `<h2 id="sheet-title">${t}</h2>`;
const cancel = '<button type="button" class="ghost" data-a="close">Cancel</button>';

const Sheets = {
  log(prefill = '', askId = '', kind = '', date = '') {
    const fin = kind === 'turn' || kind === 'finish';
    sheet(`${head(fin ? 'Done. Want to add your time?' : 'Add time')}<form id="f-log" class="card" style="padding:0;border:0" data-ask="${askId}" data-kind="${kind}" data-date="${date}">
      ${(fin ? h => h.reverse() : h => h)([
        field('lw', 'What you did', `required maxlength="120" value="${esc(prefill)}" placeholder="e.g. Visit and meal prep"`),
        field('lh', 'Hours', 'type="number" step="0.25" min="0" max="24" inputmode="decimal" value="1"')]).join('')}
      <details><summary>Add miles or change the date</summary><div class="pair">${field('lm', 'Miles driven', 'type="number" step="0.1" min="0" inputmode="decimal" placeholder="0"')}${field('ld', 'Date', `type="date" value="${date && date < todayISO() ? date : todayISO()}" max="${todayISO()}" required`)}</div></details>
      <button class="btn wide">Save</button>
      ${fin ? `<button type="button" class="ghost wide" data-a="justdone" data-id="${askId}" data-date="${date}" data-kind="${kind}">Mark it done without the time</button>` : ''}
      <button type="button" class="link" data-a="close" style="align-self:center">Cancel</button></form>`);
  },
  // Add something to the week, or change it
  ask(a = null, date = '') {
    S.every = a?.weekly ? a.every_weeks || 1 : 0;   // 0 just once, 1 every week, 2 every two weeks
    const day = a ? a.on_date || '' : date || todayISO(), who = a?.taken_by || '';
    sheet(`${head(a ? 'Change this task' : 'What needs doing?')}<form id="f-ask" class="card" style="padding:0;border:0" data-id="${a?.id || ''}">
      ${field('at', 'What', `required maxlength="120" value="${esc(a?.title || '')}" placeholder="e.g. Take ${esc(careFor())} to the store"`)}
      <div class="field"><label>Which day?</label><div class="chips" role="group" aria-label="Which day">${[[todayISO(), 'Today'], [addDays(todayISO(), 1), 'Tomorrow'], ['pick', 'Pick a day'], ['', 'Any day']].map(([v, l]) => `<button type="button" data-day="${v}" aria-pressed="${v === dayChoice(day, a)}">${l}</button>`).join('')}</div>
        <input id="ad" type="date" aria-label="Day" value="${day}"${a ? '' : ` min="${todayISO()}"`}${dayChoice(day, a) === 'pick' ? '' : ' hidden'}></div>
      <div id="timebox"${day || dayChoice(day, a) === 'pick' ? '' : ' hidden'}><div class="field"><label for="ah">What time?</label><select id="ah">${timeOptions(a?.at_time)}</select></div></div>
      ${a && !a.on_date && a.when_text ? `<div class="m">It says “${esc(a.when_text)}” now.</div>` : ''}
      <div class="seg" role="group" aria-label="How often">${[[0, 'Just once'], [1, 'Every week'], [2, 'Every 2 weeks']].map(([v, l]) => `<button type="button" data-every="${v}" aria-pressed="${v === S.every}">${l}</button>`).join('')}</div>
      <div class="field"><label for="aw">Who's doing it</label><select id="aw"><option value="">Nobody yet</option>${[me(), ...others()].map(m => `<option value="${m.user_id}"${m.user_id === who ? ' selected' : ''}>${m.user_id === S.uid ? 'Me' : esc(m.display_name)}</option>`).join('')}</select></div>
      <div class="pair">${cancel}<button class="btn">${a ? 'Save' : 'Add'}</button></div>
      ${a ? '' : '<button type="button" class="link" data-a="refill" style="align-self:center">Is it a refill? Set a refill reminder</button>'}</form>`);
  },
  // A refill: when it's due and how long each one lasts. No medicine details on purpose.
  refill(a = null) {
    const n = a?.refill_days || 30, other = ![30, 60, 90].includes(n), who = a?.taken_by || '';
    const quiet = Push.supported() && Push.status() !== 'on';
    sheet(`${head(a ? 'Change this refill' : 'Refill reminder')}<form id="f-refill" class="card" style="padding:0;border:0" data-id="${a?.id || ''}">
      ${field('rt', 'What to call it', `required maxlength="60" value="${esc(a?.title || '')}" placeholder="e.g. Refill 1 or Morning pills"`)}
      <div class="m">Please leave out the medicine's name.</div>
      ${field('rd', a ? 'Pick it up by' : 'Pick it up by (tap to choose the day)', `type="date" required value="${a?.on_date || ''}"`)}
      <div class="field"><label>How long does each refill last?</label><div class="chips" role="group" aria-label="How long each refill lasts">${[[30, '30 days'], [60, '60 days'], [90, '90 days'], ['', 'Other']].map(([v, l]) => `<button type="button" data-lasts="${v}" aria-pressed="${v === '' ? other : v === n}">${l}</button>`).join('')}</div>
        <input id="rn" type="number" inputmode="numeric" min="1" max="365" step="1" required aria-label="Number of days" value="${n}"${other ? '' : ' hidden'}></div>
      <div class="field"><label for="rw">Who picks it up</label><select id="rw"><option value="">Nobody yet</option>${[me(), ...others()].map(m => `<option value="${m.user_id}"${m.user_id === who ? ' selected' : ''}>${m.user_id === S.uid ? 'Me' : esc(m.display_name)}</option>`).join('')}</select></div>
      <div class="m">An alert goes out 3 days before. If the day passes and it isn't picked up, everyone gets one. Alerts only reach people who have notifications turned on${quiet ? ", and they're off on this " + (NATIVE ? 'phone' : 'device') + '. You can turn them on in Settings' : ''}.</div>
      <div class="pair">${cancel}<button class="btn">${a ? 'Save' : 'Add'}</button></div></form>`);
  },
  // Confirms the day, since the next alert counts from it
  pickup(a) {
    const today = todayISO();
    sheet(`${head('Picked it up?')}<form id="f-pickup" class="card" style="padding:0;border:0" data-id="${a.id}"><div class="t">${esc(a.title)}</div>
      ${field('pd', 'What day?', `type="date" required value="${today}" max="${today}"`)}
      <div class="m">The next one will be due <b id="pn">${whenText(addDays(today, a.refill_days))}</b>, ${a.refill_days} ${a.refill_days === 1 ? 'day' : 'days'} later.</div>
      <div class="pair">${cancel}<button class="btn">Yes, picked up</button></div></form>`);
  },
  // One thing on one day: who has it, and what you can do about it
  turn(a, date) {
    const today = todayISO(), o = date && occurrence(a, S.d.turns, date), wk = a.weekly && a.on_date, two = a.every_weeks === 2, d = `data-id="${a.id}" data-date="${date}"`;
    const person = o ? o.who : a.taken_by, done = o ? o.done : !!a.done_at, day = date ? dayName(date, 'long') : '';
    const mine = person === S.uid, rf = a.refill_days, open = !person && !done, coming = rf || !(date && date < today), free = open && coming;
    const acts = [
      free && wk && `<button class="btn wide" data-a="takeone" ${d}>I'll do it on ${dayName(date)}, ${shortDate(date)}</button>`,
      free && wk && !a.taken_by && `<button class="ghost wide" data-a="takeall" ${d}>I'll do it every ${two ? 'other ' : ''}${day}</button>`,
      free && !wk && `<button class="btn wide" data-a="take" ${d}>I'll do it</button>`,
      rf && !done && `<button class="${free ? 'ghost' : 'btn'} wide" data-a="pickup" ${d}>Picked up</button>`,
      !rf && mine && !done && (!date || date <= today) && `<button class="btn wide" data-a="${wk ? 'turndone' : a.weekly ? 'kept' : 'finish'}" ${d}>Done</button>`,
      person && !mine && !done && isOrganizer() && coming && (wk || !a.weekly) && `<button class="btn wide" data-a="swap" ${d}>I'll do it instead</button>`,
      person && !done && (mine || isOrganizer()) && coming && (wk || !a.weekly) && `<button class="ghost wide" data-a="${wk ? 'drop' : 'droponce'}" ${d}>${mine ? "I can't make it" + (date ? ` on ${dayName(date)}, ${shortDate(date)}` : '') : `Take ${esc(plain(person))} off ${date ? `${dayName(date)}, ${shortDate(date)}` : 'this'}`}</button>`,
      wk && a.taken_by === S.uid && `<button class="link" data-a="dropall" ${d} style="align-self:center">Take me off every ${two ? 'other ' : ''}${day}</button>`
    ].filter(Boolean).join('');
    const when = !date ? whenOf(a) || 'Any time' : `${day}, ${shortDate(date)}${a.at_time ? ', ' + clockTime(a.at_time) : ''}${wk ? two ? ' · every 2 weeks' : ' · every week' : ''}${rf ? ` · each one lasts ${rf} ${rf === 1 ? 'day' : 'days'}` : ''}`;
    sheet(`${head(esc(a.title))}<div class="grow"><div class="t">${done ? `${rf ? 'Picked up' : 'Done'}${person ? ' by ' + esc(mine ? 'you' : plain(person)) : ''}` : person ? (mine ? "You're doing it" : `${esc(plain(person))} is doing it`) : 'Needs someone'}</div><div class="m">${esc(when)}</div><div class="m">Added by ${esc(a.created_by === S.uid ? 'you' : plain(a.created_by))}</div></div>
      ${acts}
      ${canEdit(a) && !a.done_at && !a.ended_at ? `<div class="pair"><button class="link" style="justify-content:center" data-a="editask" ${d}>Change</button><button class="link" style="justify-content:center;color:var(--amber)" data-a="askend" ${d}>Delete this task</button></div>` : ''}
      <button class="ghost wide" style="border-color:var(--line);color:var(--ink)" data-a="close">Close</button>`);
  },
  cost() {
    sheet(`${head('Add a shared cost')}<form id="f-cost" class="card" style="padding:0;border:0">
      ${field('cn', 'What it was for', 'required maxlength="80" placeholder="e.g. Pharmacy copays"')}
      ${field('ca', 'Amount ($)', 'type="number" min="0.01" step="0.01" inputmode="decimal" required')}
      ${field('cd', 'Date', `type="date" value="${todayISO()}" max="${todayISO()}" required`)}
      <div class="m">${costSplitNote()}</div>
      <div class="pair">${cancel}<button class="btn">Add cost</button></div></form>`);
  },
  update() {
    sheet(`${head('Update everyone')}<form id="f-upd" class="card" style="padding:0;border:0"><div class="field"><label for="ub">Write it once; everyone sees it here</label><textarea id="ub" required maxlength="2000" placeholder="How is ${esc(careFor())} this week?"></textarea></div>
      <div class="pair">${cancel}<button class="btn">Post</button></div></form>`);
  },
  meds() {
    const active = S.d.meds.filter(m => m.active);
    sheet(`${head(`${esc(poss(careFor()))} medications`)}
      ${active.length ? `<div class="list">${active.map(m => `<div class="row"><div class="grow"><div class="t">${esc(medLabel(m))}</div><div class="m">${m.times.map(clock).join(', ')} · added by ${esc(nm(m.created_by))}</div></div>${canStop(m) ? `<button class="ghost amb" data-a="askstopmed" data-id="${m.id}">Stop</button>` : ''}</div>`).join('')}</div>` : '<p class="m" style="margin:0">List each medication and the times it\'s due. Everyone in the circle sees today\'s doses on Home and who gave each one.</p>'}
      <form id="f-med" class="card" style="padding:0;border:0"><h2 style="font-size:17px;margin:4px 0 0">Add a medication</h2>
      ${field('mn', 'Name', 'required maxlength="80" placeholder="e.g. Carprofen"')}
      ${field('md', 'Dose and how to give it (optional)', 'maxlength="60" placeholder="e.g. 75 mg, with food"')}
      ${field('mt', 'Times each day', 'required maxlength="60" placeholder="e.g. 8am, 8pm"')}
      <div class="m">Carry Together doesn't send reminders or check doses. Follow the label or the doctor's or vet's instructions.</div>
      <div class="pair"><button type="button" class="ghost" data-a="close">Done</button><button class="btn">Add</button></div></form>`);
  },
  // A second circle for someone who's already in one. Nobody from the circle on screen comes along.
  newCircle() {
    sheet(`${head('Start another circle')}<form id="f-newcircle" class="card" style="padding:0;border:0">
      ${field('nc', 'Who are you caring for?', 'required maxlength="60" autocomplete="off" placeholder="Mom, Grandpa Jo, the kids, Archie the dog…"')}
      ${field('nn', 'Your first name', `required maxlength="40" autocomplete="given-name" value="${esc(me().display_name)}"`)}
      <div class="m">You'll be the organizer. It starts with only you in it: people in your other circles can't see it. Next, you'll get a link to invite someone.</div>
      <div class="pair">${cancel}<button class="btn">Create circle</button></div></form>`);
  },
  async invite() {
    try {
      const inv = await q(sb.from('invites').insert({ circle_id: S.circleId, created_by: S.uid }).select().single());
      const link = `${appUrl()}?invite=${inv.token}`;
      sheet(`${head('Invite someone')}<p style="margin:0">Text this link to family, friends, a babysitter or anyone helping. It works for 14 days and lets them join ${esc(poss(careFor()))} circle, free.</p>
        <input readonly value="${esc(link)}" aria-label="Invite link" onclick="this.select()">
        <div class="pair"><button class="ghost" data-a="close">Done</button><button class="btn" data-a="sharelink" data-text="${esc(`Join me on Carry Together so we can share ${poss(careFor())} care: ${link}`)}">Send by text</button></div>`);
    } catch (e) { fail(e); }
  },
  pay(to, cents) {
    const h = ledgerMembers().find(m => m.user_id === to)?.pay_handles || {};
    const apps = ['Venmo', 'PayPal', 'Cash App'].filter(a => h[a]);
    const note = `${poss(careFor())} care`;
    sheet(`${head(`Pay ${esc(plain(to))} ${usd(cents)}`)}
      ${apps.length ? `<p class="m" style="margin:0">Opens your payment app with ${usd(cents)} filled in. Come back here afterward.</p>
      ${apps.map(a => `<a class="ghost wide" style="min-height:52px;border-radius:14px;display:flex;justify-content:space-between;align-items:center;border-color:var(--line);color:var(--ink);text-decoration:none" href="${esc(payLink(a, h[a], cents, note))}" target="_blank" rel="noopener" data-a="sent" data-to="${to}" data-c="${cents}" data-via="${a}"><span>${a}</span><span class="m">${esc(h[a])}</span></a>`).join('')}` :
      `<p class="m" style="margin:0">${isFormer(to) ? `${esc(plain(to))} left the circle and has no Venmo, PayPal or Cash App listed. Pay them another way.` : `${esc(plain(to))} hasn't added Venmo, PayPal or Cash App yet. They can add one in Settings.`}</p>`}
      <button class="link" data-a="sent" data-to="${to}" data-c="${cents}" data-via="another way">I paid another way (Zelle, check, cash)</button>
      <button class="ghost" data-a="close">Not now</button>`);
  },
  settings() {
    const m = me(), h = m.pay_handles || {};
    sheet(`${head('Settings')}
      <div class="field"><h2>People in this circle</h2>
      <div class="list">${S.d.members.map(p => `<div class="row"><div class="grow"><div class="t">${esc(p.display_name)}${p.user_id === S.uid ? ' (you)' : ''}</div><div class="m">${p.role === 'caregiver' ? 'Organizer' : 'Member'}${p.shares_costs === false ? ' · doesn\'t share costs' : ''}</div></div>${isOrganizer() || p.user_id === S.uid ? `<button class="ghost" data-a="person" data-id="${p.user_id}" aria-label="Change ${esc(p.display_name)}">Change</button>` : ''}</div>`).join('')}</div>
      <button class="ghost wide" data-a="invite">Invite someone</button></div>
      <div class="field"><h2>Notifications on this ${NATIVE ? 'phone' : 'device'}</h2>${pushSetting()}</div>
      <form id="f-set" class="card" style="padding:0;border:0"><h2>Your name and how to pay you back</h2>
      ${field('sn2', 'Your name', `required maxlength="40" value="${esc(m.display_name)}"`)}
      <div class="m">Fill in only the ones you use, so others can pay you back.</div>
      ${field('hv', 'Venmo', `maxlength="40" placeholder="@your-name" value="${esc(h.Venmo || '')}"`)}
      ${field('hp', 'PayPal.me', `maxlength="60" placeholder="paypal.me/yourname" value="${esc(h.PayPal || '')}"`)}
      ${field('hc', 'Cash App', `maxlength="40" placeholder="$yourname" value="${esc(h['Cash App'] || '')}"`)}
      <button class="btn wide">Save</button></form>
      <div class="field"><h2>Your circles</h2>${S.circles.length < 2 ? '' : S.circles.map(c => `<button class="ghost" data-a="switch" data-id="${c.circle_id}">${esc(c.circles?.care_for || 'Circle')}${c.circle_id === S.circleId ? ' (current)' : ''}</button>`).join('')}
      <div class="m">Helping care for someone else too, like a child or a parent? They get their own circle, with their own people.</div>
      <button class="ghost" data-a="newcircle">Start another circle</button>${NATIVE ? '<button class="link" data-a="pasteinvite">Join one with an invite link</button>' : ''}</div>
      <button class="ghost wide" data-a="howto">How this works</button>
      <div class="m">Signed in as ${esc(S.session.user.email)}</div>
      <div class="pair"><button class="link" data-a="signout">Sign out</button><a class="link" href="${PUBLIC_URL}privacy.html" target="_blank" rel="noopener">Privacy policy</a></div>
      <button class="link" data-a="askdelete" style="color:var(--amber)">Delete my account</button>
      <button class="ghost wide" data-a="close">Close</button>`);
  },
  // One person: their role, whether they share costs, and removing or leaving
  person(id) {
    const p = S.d.members.find(m => m.user_id === id), mine = id === S.uid, org = p.role === 'caregiver', name = esc(p.display_name);
    const spare = others().some(o => o.role === 'caregiver');
    sheet(`${head(mine ? `${name} (you)` : name)}<div class="m">${org ? 'Organizer: approves people and runs the circle' : 'Member: sees everything and can do any task'}</div>
      ${isOrganizer() ? `<label class="check"><input type="checkbox" data-a="split" data-id="${id}" ${p.shares_costs !== false ? 'checked' : ''}><span class="grow"><span class="t">Shares costs</span><span class="m">Turn this off for a babysitter or paid helper. They still get paid back for what they buy.</span></span></label>` : ''}
      ${!mine && isOrganizer() && !org ? `<button class="ghost wide" data-a="askorg" data-id="${id}">Make ${name} an organizer</button><button class="ghost amb wide" data-a="askremove" data-id="${id}">Remove ${name} from the circle</button>` : ''}
      ${mine && org && spare ? '<button class="ghost wide" data-a="askstep">Step down as organizer</button>' : ''}
      ${mine && (!org || spare) ? '<button class="ghost amb wide" data-a="askleave">Leave this circle</button>' : ''}
      ${mine && org && !spare ? '<div class="m">You\'re the only organizer. To step down or leave, make someone else an organizer first.</div>' : ''}
      <button class="ghost wide" data-a="settings">Back</button>`);
  }
};

/* ---------- welcome screens ---------- */
// Three short screens, shown by themselves once per person. Closing them any way (Next to the end, Don't show this
// again, tapping outside, Back) turns them off for good: the choice is saved with the account, so other devices know too.
// "How this works" in Settings opens them again on request.
const Tour = {
  seen: () => !!(S.session?.user?.user_metadata?.tour_done || store.get('ct-tour-' + S.uid)),
  start() { if (this.seen() || $('#scrim.on')) return false; S.tour = 'first'; this.show(0); return true; },
  finish() {
    const first = S.tour === 'first'; S.tour = null;
    if (!first) return;
    store.set('ct-tour-' + S.uid, '1');
    sb.auth.updateUser({ data: { tour_done: true } }).catch(e => console.warn('tour', e));   // saved on this device either way
  },
  show(n) {
    const person = esc(careFor()), org = isOrganizer(), canPush = Push.supported() && Push.status() === 'off';
    const pages = [
      ['See who\'s doing what', `Home shows today and the next 6 days for ${person}. If something says <b class="need">Needs someone</b>, tap <b>I'll do it</b> and it's yours.`,
        `<div class="day today" style="border:0"><div class="date"><span>Today</span><b>${+todayISO().slice(8)}</b></div><div class="grow"><div class="row"><div class="grow"><div class="t">Trip to the store</div><div class="m">2:00 pm · <b class="need">Needs someone</b></div></div><span class="ghost amb pic">I'll do it</span></div></div></div>`],
      ['Add what needs doing', 'Tap <b>Add</b>. Say what it is, pick a day, and choose who\'s doing it. If nobody has it yet, your circle can see it needs someone.',
        '<div class="row"><div class="grow"><div class="t">Who\'s doing what</div></div><span class="btn pic">Add</span></div>'],
      org ? ['Bring in your people', 'Send one link by text to family, friends or anyone helping. Nobody gets in until you approve them.', '']
        : ['Stay in the loop', 'Turn on notifications to hear when something needs doing. You can change this any time in Settings.', '']
    ];
    const [title, text, pic] = pages[n], last = n === pages.length - 1, extra = !last ? '' : org ? '<button class="ghost wide" data-a="tourinvite">Invite someone now</button>' : canPush ? '<button class="ghost wide" data-a="tourpush">Turn on notifications</button>' : '';
    sheet(`<div class="m">${n + 1} of ${pages.length}</div>${head(title)}${pic ? `<div class="card tourpic" aria-hidden="true" data-a="tour" data-n="${n + 1}">${pic}</div>` : ''}<p style="margin:0">${text}</p>
      <button class="btn wide" data-a="${last ? 'close' : 'tour'}" data-n="${n + 1}">${last ? 'Done' : 'Next'}</button>${extra}
      ${n ? `<button class="link" data-a="tour" data-n="${n - 1}" style="align-self:center">Back</button>` : ''}
      ${S.tour === 'first' ? (last ? '<div class="m" style="text-align:center">You won\'t see this again. To look back, open Settings and tap “How this works.”</div>' : '<button class="link" data-a="close" style="align-self:center">Don\'t show this again</button>') : last ? '' : '<button class="link" data-a="close" style="align-self:center">Close</button>'}`);
  }
};

/* ---------- actions ---------- */
async function act(fn, ok) {
  try { await fn(); await loadData(); render(); if (ok) toast(ok); } catch (e) { fail(e); }
}
function busy(btn, on) { if (btn) btn.disabled = on; }

document.addEventListener('click', async e => {
  // In the Android app, web and mail links (Venmo, PayPal, Cash App, privacy, email) open in their own app or the browser.
  const ext = NATIVE && e.target.closest('a[href^="http"], a[href^="mailto:"]');
  if (ext) { e.preventDefault(); NLaunch.openUrl({ url: ext.href }).catch(fail); }
  const w = e.target.closest('[data-every]'); if (w) { S.every = +w.dataset.every; document.querySelectorAll('[data-every]').forEach(x => x.setAttribute('aria-pressed', x === w)); return; }
  const dy = e.target.closest('[data-day]');
  if (dy) {
    const v = dy.dataset.day, inp = $('#ad');
    document.querySelectorAll('[data-day]').forEach(x => x.setAttribute('aria-pressed', x === dy));
    inp.hidden = v !== 'pick'; $('#timebox').hidden = !v;
    if (v !== 'pick') inp.value = v; else { inp.focus(); try { inp.showPicker?.(); } catch {} }
    if (!v) $('#ah').value = '';
    return;
  }
  const la = e.target.closest('[data-lasts]');
  if (la) {
    const v = la.dataset.lasts, inp = $('#rn');
    document.querySelectorAll('[data-lasts]').forEach(x => x.setAttribute('aria-pressed', x === la));
    inp.hidden = !!v; inp.value = v; if (!v) inp.focus();
    return;
  }
  const rc = e.target.closest('[data-rec]'); if (rc) { S.recSel = rc.dataset.rec; render(); return; }
  const b = e.target.closest('[data-a]'); if (!b) return;
  const a = b.dataset.a, ask = S.d?.asks.find(x => x.id === b.dataset.id);
  switch (a) {
    case 'close': return closeSheet();
    case 'reload': return location.reload();
    case 'again': return viewSignIn();
    case 'askdelete': {
      const soleCare = isOrganizer() && !others().some(m => m.role === 'caregiver');
      const heir = others()[0];
      return sheet(`${head('Delete your account?')}<p style="margin:0">This deletes your account, sign-in email, name and payment usernames now. It can't be undone.</p>
        <ul class="m" style="margin:0;padding-left:20px;display:grid;gap:6px">
          <li>Time, costs and paybacks you added stay in each circle's record as "Former member", and your share of costs doesn't change.</li>
          ${!others().length ? `<li>Nobody else is in ${esc(poss(careFor()))} circle, so the circle and its record are deleted too.</li>` : soleCare ? `<li>${esc(heir.display_name)} becomes organizer of ${esc(poss(careFor()))} circle.</li>` : ''}
          ${S.circles.length > 1 ? `<li>This applies to all ${S.circles.length} of your circles.</li>` : ''}
        </ul>
        <p class="m" style="margin:0">Want what you added removed too? Email ${SUPPORT_EMAIL} after deleting. <a class="link" href="${PUBLIC_URL}delete-account.html" target="_blank" rel="noopener">Details</a></p>
        <form id="f-delete" style="display:grid;gap:12px"><div class="field"><label for="dc">Type DELETE to confirm</label><input id="dc" autocomplete="off" autocapitalize="characters" required></div>
        <div class="pair"><button type="button" class="ghost" data-a="close">Cancel</button><button class="btn amb">Delete my account</button></div></form>`);
    }
    case 'pasteinvite': return sheet(`${head('Paste your invite link')}<form id="f-paste" class="card" style="padding:0;border:0"><div class="field"><label for="pl">The invite link you were sent</label><input id="pl" required autocomplete="off" placeholder="https://apheion.github.io/carry-together/?invite=…"></div><button class="btn wide">Continue</button></form>`);
    case 'signout': closeSheet(); store.set('ct-tab', null); await Push.disable(true); await sb.auth.signOut(); store.set('ct-circle', null); return;
    case 'noinvite': store.set('ct-invite', null); return boot();
    case 'newcircle': return Sheets.newCircle();
    case 'switch':
      if (b.dataset.id === S.circleId) return closeSheet();
      busy(b, true);
      try { await switchCircle(b.dataset.id); if (S.circleId === b.dataset.id) toast(`Now showing ${careFor()}`); } catch (err) { busy(b, false); fail(err); }
      return;
    case 'log': return Sheets.log();
    case 'howto': S.tour = 'again'; return Tour.show(0);
    case 'tour': return Tour.show(+b.dataset.n);
    case 'tourinvite': closeSheet(); return Sheets.invite();
    case 'tourpush': {
      closeSheet(); let ok = false;
      try { ok = await Push.enable(true); } catch (err) { return fail(err); }
      render(); return toast(ok ? 'Notifications are on' : 'Notifications are off. You can turn them on in Settings.');
    }
    case 'refill': return Sheets.refill();
    case 'pickup': return Sheets.pickup(ask);
    case 'plan': return Sheets.ask(null, b.dataset.date || '');
    case 'editask': return ask.refill_days ? Sheets.refill(ask) : Sheets.ask(ask);
    case 'turn': return Sheets.turn(ask, b.dataset.date || '');
    case 'week': { S.week = +b.dataset.n ? Math.max(-8, Math.min(26, S.week + +b.dataset.n)) : 0; const y = $('#screen').scrollTop; render(); $('#screen').scrollTop = y; $(`[data-a=week][data-n="${b.dataset.n}"]`)?.focus(); return; }
    case 'turndone': return Sheets.log(ask.title, ask.id, 'turn', b.dataset.date);
    case 'justdone':
      closeSheet();
      return act(() => b.dataset.kind === 'turn' ? q(sb.rpc('finish_turn', { p_ask: ask.id, p_date: b.dataset.date })) : q(sb.from('asks').update({ done_at: new Date().toISOString() }).eq('id', ask.id)), 'Marked done');
    case 'circles':
      return sheet(`${head('Which circle?')}${S.circles.map(c => `<button class="${c.circle_id === S.circleId ? 'btn' : 'ghost'} wide" data-a="switch" data-id="${c.circle_id}">${esc(c.circles?.care_for || 'Circle')}${c.circle_id === S.circleId ? ' (showing now)' : ''}</button>`).join('')}<button class="link" data-a="newcircle" style="align-self:center">Start another circle</button><button class="link" data-a="close" style="align-self:center">Cancel</button>`);
    case 'person': return Sheets.person(b.dataset.id);
    case 'takeone':
    case 'takeall':
      closeSheet();
      return act(() => q(sb.rpc('take_turn', { p_ask: ask.id, p_date: b.dataset.date, p_every: a === 'takeall' })), a === 'takeall' ? "You're doing it every time" : "You're doing it");
    // An organizer takes over from someone: that day only, if it repeats
    case 'swap': {
      closeSheet();
      return act(async () => {
        if (ask.weekly) {
          await q(sb.rpc('release_turn', { p_ask: ask.id, p_date: b.dataset.date, p_every: false }));
          try { await q(sb.rpc('take_turn', { p_ask: ask.id, p_date: b.dataset.date, p_every: false })); }
          catch (err) { await loadData(); render(); throw err; }   // it's open now, so show that
        } else {
          const r = await q(sb.from('asks').update({ taken_by: S.uid }).eq('id', ask.id).eq('taken_by', ask.taken_by).select());
          if (!r.length) throw new Error('This task just changed. Open it again.');
        }
      }, "You're doing it");
    }
    case 'drop':
    case 'dropall':
    case 'droponce': {
      const date = b.dataset.date, every = a === 'dropall', holder = every || a === 'droponce' ? ask.taken_by : occurrence(ask, S.d.turns, date)?.who;
      closeSheet(); busy(b, true);
      try {
        if (a === 'droponce') await q(sb.from('asks').update({ taken_by: null }).eq('id', ask.id).eq('taken_by', holder).select());
        else await q(sb.rpc('release_turn', { p_ask: ask.id, p_date: date, p_every: every }));
      } catch (err) { busy(b, false); return fail(err); }
      // Alert the circle. If that fails the turn is still open, and they're offered a text below.
      if (!b.dataset.quiet) await q(sb.from('gaps').insert({ circle_id: S.circleId, ask_id: ask.id, on_date: date || null, every_week: every, person: holder, by_user: S.uid })).catch(e => console.warn('gap alert', e));
      await act(async () => {}, b.dataset.quiet ? 'Marked as not done' : 'It needs someone now');
      const when = every || !date ? whenOf(ask) : whenText(date, ask.at_time, false);
      if (!b.dataset.quiet && others().length) offerShare('It needs someone now', `${holder === S.uid ? 'Can someone cover for me?' : 'Can someone do this?'} ${ask.title}${when ? ' (' + when + ')' : ''}. Open Carry Together and tap I'll do it: ${appUrl()}#home`);
      return;
    }
    case 'askend':
      return sheet(`<h2 id="sheet-title">Delete “${esc(ask.title)}”${ask.weekly ? ask.every_weeks === 2 ? ' every 2 weeks' : ' every week' : ''}?</h2><p style="margin:0" class="m">${ask.weekly ? 'It stops from today on. Times already done stay.' : ask.refill_days ? 'The alerts stop, and no more refills are added after it.' : "It's deleted for everyone in the circle."}</p><div class="pair"><button class="ghost" data-a="close">Cancel</button><button class="btn amb" data-a="endask" data-id="${ask.id}">Delete</button></div>`);
    case 'endask':
      closeSheet();
      return act(() => q(sb.from('asks').update({ ended_at: new Date().toISOString() }).eq('id', ask.id)), 'Deleted');
    case 'askorg':
      return sheet(`<h2 id="sheet-title">Make ${esc(plain(b.dataset.id))} an organizer?</h2><p style="margin:0" class="m">You'll be equals. Organizers approve and remove people, and choose who shares costs. You can't undo this: only ${esc(plain(b.dataset.id))} can step down later.</p><div class="pair"><button class="ghost" data-a="settings">Cancel</button><button class="btn" data-a="setorg" data-id="${b.dataset.id}" data-on="1">Make organizer</button></div>`);
    case 'askstep':
      return sheet(`<h2 id="sheet-title">Step down as organizer?</h2><p style="margin:0" class="m">You stay in the circle as a member. Another organizer would have to make you one again.</p><div class="pair"><button class="ghost" data-a="settings">Cancel</button><button class="btn amb" data-a="setorg" data-id="${S.uid}" data-on="">Step down</button></div>`);
    case 'setorg':
      closeSheet();
      return act(() => q(sb.rpc('set_organizer', { p_circle: S.circleId, p_user: b.dataset.id, p_on: !!b.dataset.on })), b.dataset.on ? `${plain(b.dataset.id)} is now an organizer` : "You're now a member");
    case 'meds': return medsOn() ? Sheets.meds() : undefined;
    case 'pushon': {
      busy(b, true);
      let ok = false;
      try { ok = await Push.enable(true); } catch (err) { busy(b, false); return fail(err); }
      if ($('#scrim').classList.contains('on')) Sheets.settings(); else render();
      return toast(ok ? 'Notifications are on' : NATIVE ? 'Notifications are off. You can allow them in your phone\'s settings.' : 'Notifications are off for this browser');
    }
    case 'pushoff': await Push.disable(); Sheets.settings(); return toast('Notifications are off on this ' + (NATIVE ? 'phone' : 'device'));
    case 'pushlater': store.set('ct-push', 'off'); render(); return toast('You can turn notifications on in Settings');
    case 'gave':
      busy(b, true);
      return act(async () => {
        try { await q(sb.from('doses').insert({ circle_id: S.circleId, med_id: b.dataset.med, due_date: todayISO(), slot: b.dataset.t, given_by: S.uid })); }
        catch (err) { if (err?.code === '23505' || /duplicate|unique/i.test(err?.message || '')) throw new Error('Someone already gave that dose. Check Home before giving another.'); throw err; }
      }, 'Dose marked given');
    case 'undodose':
      busy(b, true);
      return act(async () => {
        const r = await q(sb.from('doses').delete().eq('id', b.dataset.id).select());
        if (!r.length) throw new Error('It has been more than 10 minutes, so this dose stays in the record');
      }, 'Dose unmarked');
    case 'askstopmed': {
      const med = S.d.meds.find(x => x.id === b.dataset.id);
      return sheet(`<h2 id="sheet-title">Stop ${esc(med.name)}?</h2><p style="margin:0" class="m">It comes off today's list for everyone. Doses already given stay in the record.</p><div class="pair"><button class="ghost" data-a="meds">Cancel</button><button class="btn amb" data-a="stopmed" data-id="${med.id}">Stop</button></div>`);
    }
    case 'stopmed':
      closeSheet();
      return act(() => q(sb.from('meds').update({ active: false }).eq('id', b.dataset.id)), 'Medication stopped');
    case 'split': {
      const on = b.checked;
      try { await q(sb.rpc('set_shares_costs', { p_circle: S.circleId, p_user: b.dataset.id, p_shares: on })); }
      catch (err) { b.checked = !on; return fail(err); }
      await act(async () => {}, on ? `${plain(b.dataset.id)} now shares costs` : `${plain(b.dataset.id)} no longer shares costs`);
      return;
    }
    case 'cost': return Sheets.cost();
    case 'update': return Sheets.update();
    case 'invite': return Sheets.invite();
    case 'settings': return Sheets.settings();
    case 'sharelink': closeSheet(); return shareText(b.dataset.text);
    case 'approve':
    case 'decline':
      busy(b, true);
      return act(() => q(sb.rpc('decide_member', { p_circle: S.circleId, p_user: b.dataset.id, p_approve: a === 'approve' })), a === 'approve' ? `${plain(b.dataset.id)} can now see the circle` : 'Declined');
    case 'askremove':
      return sheet(`<h2 id="sheet-title">Remove ${esc(plain(b.dataset.id))}?</h2><p style="margin:0" class="m">They lose access right away. What they added stays in the record, their tasks will need someone, and their share of costs so far doesn't change.</p><div class="pair"><button class="ghost" data-a="close">Cancel</button><button class="btn amb" data-a="remove" data-id="${b.dataset.id}">Remove</button></div>`);
    case 'askleave':
      return sheet(`<h2 id="sheet-title">Leave this circle?</h2><p style="margin:0" class="m">You lose access right away. What you added stays in the circle's record, and your share of costs so far doesn't change. To come back, ask an organizer for help.</p><div class="pair"><button class="ghost" data-a="close">Cancel</button><button class="btn amb" data-a="remove" data-id="${S.uid}">Leave</button></div>`);
    case 'remove': {
      const leaving = b.dataset.id === S.uid;
      closeSheet();
      try { await q(sb.rpc('remove_member', { p_circle: S.circleId, p_user: b.dataset.id })); } catch (err) { return fail(err); }
      if (leaving) { store.set('ct-circle', null); return boot(); }
      return act(async () => {}, 'Removed');
    }
    case 'take':
      closeSheet(); busy(b, true);
      return act(async () => {
        const r = await q(sb.from('asks').update({ taken_by: S.uid }).eq('id', ask.id).is('taken_by', null).select());
        if (!r.length) throw new Error('Someone already took that one');
      }, ask.weekly ? "You're doing it every week" : "You're doing it");
    case 'kept': return Sheets.log(ask.title, ask.id, 'kept');
    case 'finish': return Sheets.log(ask.title, ask.id, 'finish', ask.on_date || '');
    case 'pay': return Sheets.pay(b.dataset.to, +b.dataset.c);
    case 'sent':
      if (b.tagName !== 'A') e.preventDefault();
      closeSheet();
      return act(() => q(sb.from('payments').insert({ circle_id: S.circleId, from_user: S.uid, to_user: b.dataset.to, amount_cents: +b.dataset.c, via: b.dataset.via, status: 'sent' })), `${plain(b.dataset.to)} will confirm when it arrives`);
    case 'paid':
      busy(b, true);
      return act(async () => {
        if (b.dataset.pid) await q(sb.from('payments').update({ status: 'confirmed' }).eq('id', b.dataset.pid));
        else await q(sb.from('payments').insert({ circle_id: S.circleId, from_user: b.dataset.from, to_user: S.uid, amount_cents: +b.dataset.c, via: 'marked paid by ' + plain(S.uid), status: 'confirmed' }));
      }, 'Marked paid and added to the record');
    case 'confirmfor':
      busy(b, true);
      return act(() => q(sb.from('payments').update({ status: 'confirmed' }).eq('id', b.dataset.pid)), 'Confirmed and added to the record');
    case 'nudge': {
      const to = b.dataset.to;
      try { await q(sb.from('nudges').insert({ circle_id: S.circleId, from_user: S.uid, to_user: to })); } catch (err) { return fail(err); }
      await act(async () => {});
      return offerShare(`Remind ${esc(plain(to))}`, `Hi ${plain(to)}, your share of ${poss(careFor())} costs is ${usd(+b.dataset.c)}. Details in Carry Together: ${appUrl()}`);
    }
    case 'export': {
      const m = S.recSel, rows = [['Date', 'Person', 'Entry', 'Hours', 'Miles', 'Amount (USD)']].concat(recordItems(m).map(i => [i.date, plain(m), i.what, i.hours ?? '', i.miles ?? '', i.amount]));
      const name = `carry-together-${plain(m).toLowerCase().replace(/[^a-z0-9]+/g, '-')}-${todayISO()}.csv`;
      if (NATIVE) {
        try { const { uri } = await NFiles.writeFile({ path: name, data: csv(rows), directory: 'CACHE', encoding: 'utf8' }); await NShare.share({ title: name, files: [uri] }); } catch (err) { if (!/cancel/i.test(err?.message || '')) fail(err); }
        return;
      }
      const blob = new Blob([csv(rows)], { type: 'text/csv' }), url = URL.createObjectURL(blob), link = document.createElement('a');
      link.href = url; link.download = name; link.click();
      setTimeout(() => URL.revokeObjectURL(url), 2000); return toast('Record downloaded');
    }
  }
});

document.addEventListener('change', e => {
  if (e.target.id !== 'pd' || !e.target.value) return;
  const a = S.d.asks.find(x => x.id === e.target.form.dataset.id); if (a) $('#pn').textContent = whenText(addDays(e.target.value, a.refill_days));
});

document.addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, btn = f.querySelector('button:not([type=button])');
  busy(btn, true);
  try {
    if (f.id === 'f-signin') {
      const email = $('#em').value.trim();
      if (email.toLowerCase() === REVIEW_EMAIL) {
        if (!$('#pw')) { $('#sendlink').insertAdjacentHTML('beforebegin', '<div class="field"><label for="pw">Password</label><input id="pw" type="password" required autocomplete="current-password"></div>'); $('#sendlink').textContent = 'Sign in'; $('#pw').focus(); return; }
        const { error } = await sb.auth.signInWithPassword({ email: REVIEW_EMAIL, password: $('#pw').value });
        if (error) throw new Error('That password is not right');
        return;
      }
      const { error } = await sb.auth.signInWithOtp({ email, options: { emailRedirectTo: appUrl() } });
      if (error) throw error;
      return viewSignIn(email);
    }
    if (f.id === 'f-code') {
      const { error } = await sb.auth.verifyOtp({ email: f.dataset.email, token: $('#oc').value.trim(), type: 'email' });
      if (error) throw new Error(/expired|invalid/i.test(error.message) ? 'That code is wrong or expired. Check the newest email, or send a new one.' : error.message);
      return; // onAuthStateChange takes it from here
    }
    if (f.id === 'f-delete') {
      if ($('#dc').value.trim().toUpperCase() !== 'DELETE') throw new Error('Type DELETE to confirm');
      await q(sb.rpc('delete_my_account'));
      closeSheet();
      try { await Push.disable(true); } catch {}   // the server already removed this device
      for (const k of ['ct-circle', 'ct-tab', 'ct-push', 'ct-invite']) store.set(k, null);
      S.deleted = true;
      try { await sb.auth.signOut(); } catch { S.uid = null; S.d = null; boot(); }
      return;
    }
    if (f.id === 'f-paste') {
      const t = inviteToken($('#pl').value);
      if (!t) throw new Error("That doesn't look like an invite link");
      store.set('ct-invite', t); closeSheet(); S.uid = null; return boot();
    }
    if (f.id === 'f-join') {
      const c = await q(sb.rpc('accept_invite', { p_token: f.dataset.token, p_name: $('#jn').value.trim() }));
      store.set('ct-invite', null); store.set('ct-circle', c); S.uid = null;
      return boot();
    }
    if (f.id === 'f-start') {
      const c = await q(sb.rpc('create_circle', { p_care_for: $('#sc').value.trim(), p_name: $('#sn').value.trim() }));
      store.set('ct-circle', c);
      await boot(); if (!S.tour) Sheets.invite();   // the last welcome screen offers the invite
      return;
    }
    if (f.id === 'f-newcircle') {
      const id = await q(sb.rpc('create_circle', { p_care_for: $('#nc').value.trim(), p_name: $('#nn').value.trim() }));
      store.set('ct-circle', id);   // it exists now, so if the signal drops here the app opens it next time
      await loadCircles(); await switchCircle(id);
      return Sheets.invite();
    }
    if (f.id === 'f-ask') {
      const title = $('#at').value.trim(), date = $('#ad').value || null, time = $('#ah').value.slice(0, 5) || null, taker = $('#aw').value || null;
      if (!date && time) throw new Error('Pick a day to go with that time');
      if (!date && S.every) throw new Error(`Pick the first day. It repeats every ${S.every === 2 ? '2 weeks' : 'week'} from there.`);
      const old = S.d.asks.find(x => x.id === f.dataset.id), when = whenText(date, time, S.every, S.every) || (old && !old.on_date ? old.when_text : null) || null;
      // when_text is what notifications and older versions of the app show
      const row = { title, on_date: date, at_time: time, weekly: S.every > 0, every_weeks: S.every || 1, when_text: when, taken_by: taker };
      // A new person answers for weeks from now on, never for earlier ones
      if (!old || taker !== old.taken_by) row.taken_from = taker && S.every ? (date > todayISO() ? date : todayISO()) : null;
      if (old) {
        await q(sb.from('asks').update(row).eq('id', old.id));
        closeSheet(); return act(async () => {}, 'Saved');
      }
      await q(sb.from('asks').insert({ circle_id: S.circleId, created_by: S.uid, ...row }));
      closeSheet(); await loadData(); render();
      toast(taker ? 'Added to the week' : 'Added. Your circle can see it needs someone.');
      if (!taker && others().length) offerShare('Added to the week', `Can someone help with ${careFor()}? ${title}${when ? ' (' + when + ')' : ''}. Open Carry Together and tap I'll do it: ${appUrl()}#home`);
      return;
    }
    if (f.id === 'f-refill') {
      const old = S.d.asks.find(x => x.id === f.dataset.id), date = $('#rd').value, taker = $('#rw').value || null, title = $('#rt').value.trim();
      const row = { title, on_date: date, refill_days: +$('#rn').value, when_text: whenText(date), weekly: false, taken_by: taker };
      if (old) await q(sb.from('asks').update(row).eq('id', old.id));
      else await q(sb.from('asks').insert({ circle_id: S.circleId, created_by: S.uid, ...row }));
      closeSheet(); return act(async () => {}, old ? 'Saved' : 'Refill reminder added');
    }
    if (f.id === 'f-pickup') {
      const old = S.d.asks.find(x => x.id === f.dataset.id), day = $('#pd').value;
      // The database adds the next one, due refill_days after this day
      const r = await q(sb.from('asks').update({ done_at: new Date().toISOString(), picked_up_on: day, taken_by: S.uid }).eq('id', old.id).is('done_at', null).select());
      closeSheet();
      return act(async () => {}, r.length ? `Next one is due ${whenText(addDays(day, old.refill_days))}` : 'Someone already marked that one picked up');
    }
    if (f.id === 'f-log') {
      // Mark the turn done first: it's safe to repeat if saving the time fails
      if (f.dataset.kind === 'turn') await q(sb.rpc('finish_turn', { p_ask: f.dataset.ask, p_date: f.dataset.date }));
      const hours = $('#lh').value === '' ? null : +$('#lh').value, miles = $('#lm').value === '' ? null : +$('#lm').value;
      await q(sb.from('entries').insert({ circle_id: S.circleId, user_id: S.uid, what: $('#lw').value.trim(), hours, miles, entry_date: $('#ld').value }));
      const ask = S.d.asks.find(x => x.id === f.dataset.ask);
      if (ask && f.dataset.kind === 'kept') await q(sb.from('asks').update({ kept: ask.kept + 1, due: ask.due + 1 }).eq('id', ask.id));
      if (ask && f.dataset.kind === 'finish') await q(sb.from('asks').update({ done_at: new Date().toISOString() }).eq('id', ask.id));
      closeSheet(); return act(async () => {}, 'Saved to your record');
    }
    if (f.id === 'f-cost') {
      const cents = Math.round(+$('#ca').value * 100);
      await q(sb.from('costs').insert({ circle_id: S.circleId, name: $('#cn').value.trim(), amount_cents: cents, paid_by: S.uid, spent_on: $('#cd').value }));
      closeSheet(); return act(async () => {}, 'Cost added and shared');
    }
    if (f.id === 'f-upd') {
      const body = $('#ub').value.trim();
      await q(sb.from('updates').insert({ circle_id: S.circleId, author: S.uid, body }));
      closeSheet(); await act(async () => {}, 'Update posted');
      if (others().length) offerShare('Update posted', `Update on ${careFor()}: ${body.slice(0, 200)}${body.length > 200 ? '…' : ''}\n${appUrl()}`);
      return;
    }
    if (f.id === 'f-med') {
      const times = parseTimes($('#mt').value);
      await q(sb.from('meds').insert({ circle_id: S.circleId, name: $('#mn').value.trim(), dose: $('#md').value.trim() || null, times, created_by: S.uid }));
      await act(async () => {}, 'Medication added');
      return Sheets.meds();
    }
    if (f.id === 'f-set') {
      const handles = {}; const v = $('#hv').value.trim(), p = $('#hp').value.trim(), c = $('#hc').value.trim();
      if (v) handles.Venmo = v; if (p) handles.PayPal = p; if (c) handles['Cash App'] = c;
      await q(sb.from('members').update({ display_name: $('#sn2').value.trim(), pay_handles: handles }).eq('circle_id', S.circleId).eq('user_id', S.uid));
      closeSheet(); return act(async () => {}, 'Saved');
    }
  } catch (err) { fail(err); } finally { busy(btn, false); }
});

boot();

/* ---------- Android status bar: light icons on dark theme, dark icons on light ---------- */
if (NATIVE) {
  const dark = matchMedia('(prefers-color-scheme: dark)');
  const setBars = () => { const style = dark.matches ? 'DARK' : 'LIGHT';
    for (const bar of [undefined, 'StatusBar', 'NavigationBar']) CAP.nativePromise('SystemBars', 'setStyle', bar ? { style, bar } : { style })
      .catch(e => console.warn('SystemBars.setStyle', bar || 'both', style, e?.message || e)); };
  setBars(); dark.addEventListener?.('change', setBars);
}

/* ---------- Android back button ---------- */
if (NATIVE) NApp.addListener('backButton', ({ canGoBack }) => {
  if ($('#scrim').classList.contains('on')) return closeSheet();
  if (S.d && route() !== 'home') return location.replace('#home');   // bottom-nav apps: Back from a tab goes Home
  if (!S.d && canGoBack) return history.back();                      // sign-in / join screens
  NApp.exitApp();
});
