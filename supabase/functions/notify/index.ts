// Sends push notifications for Carry Together. Called by database triggers (see migration 0005) with only
// a table name, event and row id. It re-reads the row with the service key, so a forged call can't send
// made-up text, and records each event in push_log so nothing is sent twice.
//
// Secrets (Supabase > Edge Functions > Secrets):
//   FCM_SERVICE_ACCOUNT  the Firebase service-account JSON (Android app notifications)
//   VAPID_PRIVATE_KEY    Web Push private key (browser notifications); the public key is in docs/config.js
//   APNS_KEY_P8          Apple Push Notifications key (.p8 file contents), for the iPhone app
//   APNS_KEY_ID          that key's 10-character Key ID
// Any may be missing: that kind of device is simply skipped.
import { createClient } from 'npm:@supabase/supabase-js@2.45.4';
import webpush from 'npm:web-push@3.6.7';
import { Buffer } from 'node:buffer';
import { createECDH } from 'node:crypto';

const VAPID_PUBLIC_KEY = 'BDi_IZBSCkbLnKqGQp0epOsvXnLPHbOZ5WCuLRQsJEAmqLp0OWGiE63NXXXUXcUBZaX9Cvr6x67_yy5aeB6hXho';   // must match docs/config.js
const APP_URL = 'https://apheion.github.io/carry-together/';
const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!, { auth: { persistSession: false } });

type Msg = { to: string[]; title: string; body: string; tab: string; circle?: string; tag?: string; mine?: { user: string; title: string; body: string } };
const usd = (c: number) => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: c % 100 ? 2 : 0, maximumFractionDigits: 2 });
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1).trimEnd() + '…' : s);

const poss = (n: string) => n + (/s$/i.test(n) ? "'" : "'s");   // Mom's, the kids'

async function circleInfo(circle: string) {
  const [{ data: c }, { data: ms }] = await Promise.all([
    db.from('circles').select('care_for').eq('id', circle).single(),
    db.from('members').select('user_id, display_name, role, status').eq('circle_id', circle),
  ]);
  const members = ms || [];
  return {
    careFor: c?.care_for || 'your circle',
    active: members.filter((m) => m.status === 'active'),
    name: (id: string) => members.find((m) => m.user_id === id)?.display_name || 'Someone',
  };
}

// Work out who hears about this event and what it says
async function compose(table: string, event: string, id: string | null, circle: string, user: string | null): Promise<{ key: string; msg: Msg | null }> {
  const C = await circleInfo(circle);
  const everyoneBut = (who: string) => C.active.map((m) => m.user_id).filter((u) => u !== who);
  const get = async (t: string) => (await db.from(t).select('*').eq('id', id).eq('circle_id', circle).single()).data;

  if (table === 'asks' && event === 'insert') {
    const a = await get('asks'); if (!a) return { key: '', msg: null };
    if (a.refill_days) a.title = 'Pick up a refill';   // a refill's label stays off lock screens
    if (a.taken_by)   // added to the week with someone already on it
      return { key: `asks:${id}`, msg: { to: everyoneBut(a.created_by), tab: 'home',
        title: `${C.name(a.taken_by)} has a new task`, body: `${clip(a.title, 100)}${a.when_text ? ` (${a.when_text})` : ''}, for ${C.careFor}`,
        mine: { user: a.taken_by, title: `${C.name(a.created_by)} gave you a task`, body: `${clip(a.title, 100)}${a.when_text ? ` (${a.when_text})` : ''}, for ${C.careFor}` } } };
    return { key: `asks:${id}`, msg: { to: everyoneBut(a.created_by), tab: 'asks',
      title: `${C.name(a.created_by)} added a task that needs someone`, body: `${clip(a.title, 100)}${a.when_text ? ` (${a.when_text})` : ''}, for ${C.careFor}` } };
  }
  if (table === 'gaps' && event === 'insert') {   // someone can't make their turn
    const g = await get('gaps'); if (!g) return { key: '', msg: null };
    const { data: a } = await db.from('asks').select('*').eq('id', g.ask_id).eq('circle_id', circle).single();
    if (!a) return { key: '', msg: null };
    const day = (o: Intl.DateTimeFormatOptions) => new Date(g.on_date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', ...o });
    const who = g.person ? C.name(g.person) : 'Someone';   // name first: phones cut long titles
    const title = !g.on_date ? `${who} can't make it` : g.every_week ? `${who} can't do ${day({ weekday: 'long' })}s any more` : `${who} can't make it ${day({ weekday: 'short', month: 'short', day: 'numeric' })}`;
    if (g.person && g.person !== g.by_user) {   // an organizer took them off it: don't say they can't make it
      const on = !g.on_date ? '' : g.every_week ? day({ weekday: 'long' }) + 's' : day({ weekday: 'short', month: 'short', day: 'numeric' }), what = a.refill_days ? 'Picking up a refill' : clip(a.title, 100);
      return { key: `gaps:${id}`, msg: { to: everyoneBut(g.by_user), tab: 'home', title: on ? `Someone is needed ${on}` : 'Someone is needed', body: `${what}, for ${C.careFor}. ${C.name(g.by_user)} took ${who} off it.`,
        mine: { user: g.person, title: `${C.name(g.by_user)} took you off ${on || 'this'}`, body: `${what}, for ${C.careFor}` } } };
    }
    return { key: `gaps:${id}`, msg: { to: everyoneBut(g.by_user), tab: 'home',
      title, body: `${a.refill_days ? 'Picking up a refill' : clip(a.title, 100)} needs someone. Can you help with ${C.careFor}?` } };
  }
  if (table === 'changes' && event === 'insert') {   // a status changed (migration 0013): everyone hears but whoever did it
    const t = await get('changes'); if (!t) return { key: '', msg: null };
    const { data: a } = t.ask_id ? await db.from('asks').select('*').eq('id', t.ask_id).eq('circle_id', circle).single() : { data: null };
    if (t.ask_id && !a) return { key: '', msg: null };
    const day = (d: string, o: Intl.DateTimeFormatOptions) => new Date(d + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', ...o });
    const clock = (hm: string) => { const [h, m] = hm.split(':').map(Number); return `${h % 12 || 12}:${String(m).padStart(2, '0')} ${h < 12 ? 'am' : 'pm'}`; };
    const by = t.by_user ? C.name(t.by_user) : 'Someone', who = t.person ? C.name(t.person) : 'Someone', self = t.person === t.by_user;
    const on = t.on_date ? day(t.on_date, { weekday: 'short', month: 'short', day: 'numeric' }) : t.every_time && a?.on_date ? `every ${a.every_weeks === 2 ? 'other ' : ''}${day(a.on_date, { weekday: 'long' })}` : '';
    const sp = on ? ' ' + on : '', forOn = on ? ' for ' + on : '';
    const what = a ? (a.refill_days ? 'Pick up a refill' : clip(a.title, 100)) : '', body = `${what}, for ${C.careFor}`;
    let title = '', text = body, tab = 'home', mine: { title: string; body: string } | null = null;   // mine: what the person it's about reads
    switch (t.kind) {
      case 'taken': title = self ? `${who} will do it${sp}` : `${who} has a new task${forOn}`; mine = { title: `${by} gave you a task${forOn}`, body }; break;
      case 'done': title = a.refill_days ? `${by} picked up the refill` : `${by} marked it done${sp}`; if (a.refill_days) text = `For ${C.careFor}. The next one is on the calendar.`; break;
      case 'changed': title = `${by} changed a task`; text = `${what}${a.when_text ? ` (${a.when_text})` : ''}, for ${C.careFor}`; break;
      case 'freed': title = `Someone is needed${sp}`; text = `${body}. ${by} took ${self ? 'themselves' : who} off it.`; mine = { title: `${by} took you off this${sp}`, body }; break;
      case 'missed': if (a.refill_days || !C.active.some((m) => m.user_id === t.person)) return { key: '', msg: null };   // they left the circle, or it's a refill (that has its own alerts)
        title = `${by} marked this not done${on ? ', ' + on : ''}`; break;
      case 'ended': title = `${by} deleted a task`; break;
      case 'dose': title = `${by} gave a dose`; text = `The ${clock(t.detail)} one, for ${C.careFor}`; break;   // medicine names stay off lock screens
      case 'dose_undone': title = `${by} undid a dose`; text = `The ${clock(t.detail)} one for ${C.careFor} is not marked given.`; break;
      case 'med': title = `${by} added a medicine`; text = `For ${C.careFor}. Open Carry Together to see it.`; break;
      case 'med_stopped': title = `${by} stopped a medicine`; text = `For ${C.careFor}. Open Carry Together to see which.`; break;
      case 'cost': title = `${by} added a cost of ${usd(+t.detail)}`; text = `For ${C.careFor}. Open Money to see it.`; tab = 'money'; break;
      case 'joined': title = `${who} joined ${poss(C.careFor)} circle`; text = `${by} approved them.`; mine = { title: `You're in ${poss(C.careFor)} circle`, body: 'Open Carry Together to see what needs help.' }; break;
      case 'declined': title = `${by} declined a request to join`; text = `${poss(C.careFor)} circle hasn't changed.`; break;
      case 'left': title = who === 'Former member' ? `Someone left ${poss(C.careFor)} circle` : self ? `${who} left ${poss(C.careFor)} circle` : `${by} removed ${who} from ${poss(C.careFor)} circle`;
        text = 'Their tasks need someone now.'; break;
      case 'organizer': title = `${who} is now an organizer`; text = `Of ${poss(C.careFor)} circle.`; mine = { title: `You're now an organizer`, body: `Of ${poss(C.careFor)} circle. You can approve people and choose who shares costs.` }; break;
      case 'helper': title = `${who} is no longer an organizer`; text = `They're still a member of ${poss(C.careFor)} circle.`; break;
      case 'costs_on': title = `${who} now shares costs`; text = `In ${poss(C.careFor)} circle.`; mine = { title: 'You now share costs', body: text }; tab = 'money'; break;
      case 'costs_off': title = `${who} no longer shares costs`; text = `In ${poss(C.careFor)} circle.`; mine = { title: 'You no longer share costs', body: text }; tab = 'money'; break;
      default: return { key: '', msg: null };
    }
    const to = everyoneBut(t.by_user).filter((u) => t.kind !== 'declined' || C.active.some((m) => m.user_id === u && m.role === 'caregiver'));
    return { key: `changes:${id}`, msg: { to, tab, title, body: text, ...(mine && t.person ? { mine: { user: t.person, ...mine } } : {}) } };
  }
  if (table === 'refill_alerts' && event === 'insert') {   // due soon, or missed (check_refills in migration 0011)
    const r = await get('refill_alerts'); if (!r) return { key: '', msg: null };
    const { data: a } = await db.from('asks').select('*').eq('id', r.ask_id).eq('circle_id', circle).single();
    if (!a || a.done_at || a.ended_at || a.on_date !== r.on_date) return { key: '', msg: null };   // picked up, removed or moved since
    const day = new Date(r.on_date + 'T12:00:00Z').toLocaleDateString('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
    const everyone = C.active.map((m) => m.user_id), key = `refill_alerts:${id}`;
    if (r.kind === 'late')
      return { key, msg: { to: everyone, tab: 'home', title: `Refill not picked up yet`,
        body: `It was due ${day} for ${C.careFor}. ${a.taken_by ? `${C.name(a.taken_by)} has it. ` : 'Nobody has it. '}Open Carry Together if you can help or it's done.` } };
    // The person doing it hears first. If they have no device with notifications on, everyone does.
    const { data: devices } = a.taken_by ? await db.from('push_subs').select('id').eq('user_id', a.taken_by).limit(1) : { data: [] };
    if (a.taken_by && devices?.length)
      return { key, msg: { to: [a.taken_by], tab: 'home', title: `Refill due ${day}`, body: `You're picking this one up for ${C.careFor}. Open Carry Together once you have it.` } };
    return { key, msg: { to: everyone, tab: 'home', title: `Refill due ${day}`,
      body: a.taken_by ? `${C.name(a.taken_by)} is picking it up for ${C.careFor}, but doesn't get alerts. Can you remind them?` : `Nobody has this one for ${C.careFor} yet. Can you pick it up?` } };
  }
  if (table === 'updates' && event === 'insert') {
    const u = await get('updates'); if (!u) return { key: '', msg: null };
    return { key: `updates:${id}`, msg: { to: everyoneBut(u.author), tab: 'home',
      title: `Update on ${C.careFor} from ${C.name(u.author)}`, body: clip(u.body, 160) } };
  }
  if (table === 'nudges' && event === 'insert') {
    const n = await get('nudges'); if (!n) return { key: '', msg: null };
    return { key: `nudges:${id}`, msg: { to: [n.to_user], tab: 'money',
      title: `Reminder from ${C.name(n.from_user)}`, body: `Your share of ${poss(C.careFor)} costs is ready to pay. Open Money to see it.` } };
  }
  if (table === 'payments') {
    const p = await get('payments'); if (!p) return { key: '', msg: null };
    if (event === 'insert' && p.status === 'sent')
      return { key: `payments:sent:${id}`, msg: { to: [p.to_user], tab: 'money',
        title: `${C.name(p.from_user)} says they paid you ${usd(p.amount_cents)}`, body: `By ${p.via}. Confirm it in Money once it arrives.` } };
    if (p.status === 'confirmed')   // confirmed by the person paid, or recorded by them directly
      return { key: `payments:confirmed:${id}`, msg: { to: [p.from_user], tab: 'money',
        title: `${C.name(p.to_user)} confirmed your ${usd(p.amount_cents)}`, body: `It's settled and in the record.` } };
    return { key: '', msg: null };
  }
  if (table === 'members' && user) {
    const { data: m } = await db.from('members').select('*').eq('circle_id', circle).eq('user_id', user).single();
    if (!m) return { key: '', msg: null };
    if (event === 'insert' && m.status === 'pending')
      return { key: `members:pending:${circle}:${user}:${m.joined_at}`, msg: { to: C.active.filter((x) => x.role === 'caregiver').map((x) => x.user_id), tab: 'home',
        title: `${m.display_name} wants to join ${poss(C.careFor)} circle`, body: 'Open Carry Together to approve or decline.' } };
    if (event === 'approved' && m.status === 'active')
      return { key: `members:approved:${circle}:${user}:${m.joined_at}`, msg: { to: [user], tab: 'home',
        title: `You're in ${poss(C.careFor)} circle`, body: 'Open Carry Together to see what needs help.' } };
  }
  return { key: '', msg: null };
}

// ---- Firebase Cloud Messaging (Android app) ----
let fcmToken: { token: string; exp: number } | null = null;
const b64url = (b: ArrayBuffer | Uint8Array | string) =>
  btoa(typeof b === 'string' ? b : String.fromCharCode(...new Uint8Array(b instanceof Uint8Array ? b : new Uint8Array(b))))
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
async function fcmAccess(sa: { client_email: string; private_key: string }) {
  if (fcmToken && fcmToken.exp > Date.now() + 60e3) return fcmToken.token;
  const now = Math.floor(Date.now() / 1000);
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64url(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----|\s/g, '');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), (c) => c.charCodeAt(0)), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, new TextEncoder().encode(`${head}.${claim}`));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${b64url(sig)}` }) });
  const j = await r.json();
  if (!j.access_token) throw new Error('FCM auth failed: ' + JSON.stringify(j));
  fcmToken = { token: j.access_token, exp: Date.now() + (j.expires_in || 3600) * 1000 };
  return fcmToken.token;
}
async function sendFcm(sa: any, token: string, m: Msg): Promise<'ok' | 'gone' | 'error'> {
  const r = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
    method: 'POST', headers: { Authorization: `Bearer ${await fcmAccess(sa)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ message: { token, notification: { title: m.title, body: m.body }, data: { tab: m.tab, circle: m.circle || '' },
      android: { priority: 'high', notification: { icon: 'ic_stat_ct', color: '#1E6B64', tag: m.tag || m.tab } } } }),
  });
  if (r.ok) return 'ok';
  const t = await r.text();
  return r.status === 404 || /UNREGISTERED|not a valid FCM registration token/i.test(t) ? 'gone' : (console.error('fcm', r.status, t), 'error');
}

// ---- Apple Push Notification service (iPhone app), sent straight to Apple ----
// TestFlight and App Store builds register with Apple's production service; Xcode and Simulator builds with its
// sandbox. A token production doesn't recognize is tried on sandbox before the device is given up as gone.
const APNS_TEAM_ID = '6AXXCV3SAN', APNS_TOPIC = 'com.fieldvectorhq.carrytogether', APNS_HOSTS = ['https://api.push.apple.com', 'https://api.sandbox.push.apple.com'];
let apnsJwt: { token: string; at: number } | null = null;
function apnsKey(): { pem: string; id: string } | null {
  const raw = (Deno.env.get('APNS_KEY_P8') || '').trim(), id = (Deno.env.get('APNS_KEY_ID') || '').trim();
  if (!raw || !/^[A-Z0-9]{10}$/.test(id)) return null;
  return { pem: raw, id };
}
// The .p8 file's base64 body. Tolerates what pasting can add: line breaks stored as the text \n, quotes,
// a byte-order mark or other stray characters; uses the first key block if the file was pasted twice.
function apnsBody(pem: string) {
  const text = pem.replace(/\\r\\n|\\n|\\r/g, '\n');
  const block = text.match(/-----BEGIN PRIVATE KEY-----([\s\S]*?)-----END PRIVATE KEY-----/);
  return (block ? block[1] : text.replace(/-----[^-]+-----/g, '')).replace(/[^A-Za-z0-9+/=]/g, '');
}
function apnsDiagnose(pem: string) {   // shape only, never the key itself
  const block = /-----BEGIN PRIVATE KEY-----/.test(pem) && /-----END PRIVATE KEY-----/.test(pem);
  const odd = [...new Set([...pem.replace(/-----[^-]+-----/g, '')].filter((c) => !/[A-Za-z0-9+/=\s]/.test(c)).map((c) => 'U+' + c.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0')))].slice(0, 8);
  const body = apnsBody(pem);
  return { length: pem.length, headerFound: block, bodyLength: body.length, bodyLengthOk: body.length % 4 === 0, oddCharacters: odd, literalBackslashN: /\\n/.test(pem) };
}
async function apnsToken(k: { pem: string; id: string }) {
  if (apnsJwt && Date.now() - apnsJwt.at < 45 * 60e3) return apnsJwt.token;   // Apple wants a token reused for 20-60 minutes
  const body = apnsBody(k.pem);
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(body), (c) => c.charCodeAt(0)), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: k.id })), claim = b64url(JSON.stringify({ iss: APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) }));
  const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${head}.${claim}`));
  apnsJwt = { token: `${head}.${claim}.${b64url(sig)}`, at: Date.now() };
  return apnsJwt.token;
}
async function sendApns(k: { pem: string; id: string }, token: string, m: Msg): Promise<'ok' | 'gone' | 'error'> {
  for (const host of APNS_HOSTS) {
    const r = await fetch(`${host}/3/device/${token}`, {
      method: 'POST',
      headers: { authorization: `bearer ${await apnsToken(k)}`, 'apns-topic': APNS_TOPIC, 'apns-push-type': 'alert', 'apns-priority': '10', 'content-type': 'application/json' },
      body: JSON.stringify({ aps: { alert: { title: m.title, body: m.body }, sound: 'default', 'thread-id': m.tab }, tab: m.tab, circle: m.circle }),
    });
    if (r.ok) return 'ok';
    const t = await r.text();
    if (/BadDeviceToken/.test(t)) continue;   // not this service's token: try the other one
    if (r.status === 410 || /Unregistered|DeviceTokenNotForTopic/.test(t)) return 'gone';
    console.error('apns', host, r.status, t); return 'error';
  }
  return 'gone';   // neither service knows this token
}

// ---- Web Push (browser / home-screen web app) ----
async function sendWeb(sub: string, m: Msg): Promise<'ok' | 'gone' | 'error'> {
  try {
    await webpush.sendNotification(JSON.parse(sub), JSON.stringify({ title: m.title, body: m.body, url: `${APP_URL}?circle=${m.circle}#${m.tab}`, tag: m.tag || m.tab }), { TTL: 86400, urgency: 'high' });
    return 'ok';
  } catch (e: any) {
    if (e?.statusCode === 404 || e?.statusCode === 410) return 'gone';
    console.error('webpush', e?.statusCode, e?.body || e?.message); return 'error';
  }
}

// The VAPID private key is 43 base64url characters. Whatever was pasted around it (a label, quotes, spaces),
// use the 43-character stretch whose public half matches the app's public key.
function vapidKey(): string | null {
  const raw = Deno.env.get('VAPID_PRIVATE_KEY') || '';
  for (const run of raw.match(/[A-Za-z0-9_-]{43,}/g) || [])
    for (let i = 0; i + 43 <= run.length; i++) {
      const k = run.slice(i, i + 43);
      try { const e = createECDH('prime256v1'); e.setPrivateKey(Buffer.from(k, 'base64url')); if (e.getPublicKey().toString('base64url') === VAPID_PUBLIC_KEY) return k; } catch { /* not a key */ }
    }
  return null;
}

// GET /notify?check=1: says whether the secrets are usable, without revealing them
async function selfCheck() {
  const out: Record<string, unknown> = {};
  try { const sa = JSON.parse((Deno.env.get('FCM_SERVICE_ACCOUNT') || '').trim()); out.fcmProject = sa.project_id; await fcmAccess(sa); out.fcmAuth = 'ok'; }
  catch (e) { out.fcmAuth = 'failed: ' + String(e).slice(0, 120); }
  out.vapidSecretLength = (Deno.env.get('VAPID_PRIVATE_KEY') || '').length;
  out.vapidMatchesApp = !!vapidKey();
  const ak = apnsKey();
  if (!ak) out.apns = 'not set (APNS_KEY_P8 and APNS_KEY_ID)';
  else { try { await apnsToken(ak); out.apns = 'key ok'; } catch (e) { out.apns = 'key failed: ' + String(e).slice(0, 120); out.apnsShape = apnsDiagnose(ak.pem); } }
  return out;
}

Deno.serve(async (req) => {
  if (req.method === 'GET' && new URL(req.url).searchParams.get('check')) return Response.json(await selfCheck());
  if (req.method !== 'POST') return new Response('ok');
  let p: any; try { p = await req.json(); } catch { return new Response('bad request', { status: 400 }); }
  const { table, event, id = null, circle_id, user_id = null } = p || {};
  if (!table || !event || !circle_id) return new Response('bad request', { status: 400 });

  const { key, msg } = await compose(table, event, id, circle_id, user_id);
  if (!msg || !key || !msg.to.length) return Response.json({ sent: 0 });
  msg.tag = key;   // each alert stands on its own; a shared tag would replace the one before it
  msg.circle = circle_id;   // so tapping the alert opens the circle it's about
  const { error: dup } = await db.from('push_log').insert({ key });
  if (dup) return Response.json({ sent: 0, duplicate: true });

  const { data: subs } = await db.from('push_subs').select('id, kind, token, user_id').in('user_id', msg.to);
  let sa: any = null, vapid = false;
  try { const raw = Deno.env.get('FCM_SERVICE_ACCOUNT'); if (raw) sa = JSON.parse(raw.trim()); } catch (e) { console.error('FCM_SERVICE_ACCOUNT is not valid JSON', String(e)); }
  try {
    const key = vapidKey();
    if (key) { webpush.setVapidDetails('mailto:david@fieldvectorhq.com', VAPID_PUBLIC_KEY, key); vapid = true; }
    else console.error('VAPID_PRIVATE_KEY missing or does not match the app public key');
  } catch (e) { console.error('VAPID_PRIVATE_KEY rejected', String(e)); }
  const ak = apnsKey();
  let sent = 0; const gone: string[] = [], results: string[] = [];
  await Promise.all((subs || []).map(async (s) => {
    let r: 'ok' | 'gone' | 'error' = 'error';
    const m = msg.mine?.user === s.user_id ? { ...msg, ...msg.mine } : msg;
    try {
      r = s.kind === 'fcm' ? (sa ? await sendFcm(sa, s.token, m) : 'error')
        : s.kind === 'apns' ? (ak ? await sendApns(ak, s.token, m) : 'error')
        : (vapid ? await sendWeb(s.token, m) : 'error');
    }
    catch (e) { console.error('send', s.kind, String(e)); }
    if (r === 'ok') sent++; if (r === 'gone') gone.push(s.id);
    results.push(`${s.kind}:${r}`);
  }));
  if (gone.length) await db.from('push_subs').delete().in('id', gone);
  return Response.json({ sent, devices: subs?.length || 0, removed: gone.length, results });
});
