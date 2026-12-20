// وسيط «الدليلة»: يستقبل إشعارات أبل الفورية (App Store Server Notifications V2)
// ثم يكتب العملية في aggregates/subs_ledger_ios ويرسل إشعار ntfy.
// لا يقبل إلا رسالة موقّعة بشهادات أبل الحقيقية. الأسرار: SERVICE_ACCOUNT_JSON ، NTFY_TOPIC
import { A3 } from './countries.js';

const APPLE_ROOT_G3 = '63343abfb89a6a03ebb57e9b3f5fa7be7c4f5c756f3017b3a8c488c3653e9179';
const APPS = { '1531574753': 'ios', '6738363150': 'desert_ios', '6742031755': 'saudi_ios' };
const NAMES = { ios: 'الدليلة + iOS', desert_ios: 'خرائط الصحراء iOS', saudi_ios: 'خرائط السعودية iOS' };
const DAY = 86400000;

/* ---------- أدوات ---------- */
const b64d = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const b64u = (b) => btoa(typeof b === 'string' ? b : String.fromCharCode(...new Uint8Array(b))).replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
const hex = (b) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, '0')).join('');
const jsonPart = (s) => JSON.parse(new TextDecoder().decode(b64d(s)));

/* ---------- التحقق من شهادات أبل ---------- */
function tlv(b, p) {
  let len = b[p + 1], h = 2;
  if (len & 0x80) { const n = len & 0x7f; len = 0; for (let i = 0; i < n; i++) len = len * 256 + b[p + 2 + i]; h += n; }
  const end = p + h + len;
  if (!(end <= b.length)) throw new Error('bad der');
  return { tag: b[p], start: p, body: p + h, end };
}
function kids(b, t) { const o = []; let p = t.body; while (p < t.end) { const k = tlv(b, p); o.push(k); p = k.end; } return o; }
function derTime(b, t) {
  const s = new TextDecoder().decode(b.slice(t.body, t.end));
  const y = t.tag === 0x17 ? (Number(s.slice(0, 2)) >= 50 ? '19' : '20') + s.slice(0, 2) : s.slice(0, 4);
  const r = t.tag === 0x17 ? s.slice(2) : s.slice(4);
  return Date.parse(`${y}-${r.slice(0, 2)}-${r.slice(2, 4)}T${r.slice(4, 6)}:${r.slice(6, 8)}:${r.slice(8, 10)}Z`);
}
function parseCert(b) {
  const [tbs, alg, sig] = kids(b, tlv(b, 0));
  const f = kids(b, tbs); const o = f[0].tag === 0xa0 ? 1 : 0;
  const val = kids(b, f[o + 3]), spki = f[o + 5];
  const spkiHex = hex(b.slice(spki.start, spki.end));
  const sigInts = kids(b, tlv(b, sig.body + 1)).map((t) => b.slice(t.body, t.end));
  return {
    raw: b, tbs: b.slice(tbs.start, tbs.end), hash: hex(b.slice(alg.start, alg.end)).includes('06082a8648ce3d040303') ? 'SHA-384' : 'SHA-256',
    from: derTime(b, val[0]), to: derTime(b, val[1]), spki: b.slice(spki.start, spki.end),
    curve: spkiHex.includes('06052b81040022') ? 'P-384' : 'P-256', sigInts, hex: hex(b)
  };
}
const keyOf = (c) => crypto.subtle.importKey('spki', c.spki, { name: 'ECDSA', namedCurve: c.curve }, false, ['verify']);
async function signedBy(c, issuer) {
  const n = issuer.curve === 'P-384' ? 48 : 32, sig = new Uint8Array(n * 2);
  c.sigInts.forEach((v, i) => { while (v.length > n) v = v.slice(1); sig.set(v, n * (i + 1) - v.length); });
  return crypto.subtle.verify({ name: 'ECDSA', hash: c.hash }, await keyOf(issuer), sig, c.tbs);
}
export async function verifyJws(jws, rootFp = APPLE_ROOT_G3, now = Date.now()) {
  const [h, p, s, extra] = String(jws).split('.');
  if (!s || extra !== undefined) throw new Error('not a jws');
  const head = jsonPart(h);
  if (head.alg !== 'ES256' || !Array.isArray(head.x5c) || head.x5c.length !== 3) throw new Error('bad header');
  await verifyChain(head.x5c, rootFp, now);
  const leaf = parseCert(b64d(head.x5c[0]));
  if (!await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, await keyOf(leaf), b64d(s), new TextEncoder().encode(h + '.' + p))) throw new Error('bad signature');
  return jsonPart(p);
}
export async function verifyChain(x5c, rootFp = APPLE_ROOT_G3, now = Date.now()) {
  const [leaf, mid, root] = x5c.map((c) => parseCert(b64d(c)));
  if (hex(await crypto.subtle.digest('SHA-256', root.raw)) !== rootFp) throw new Error('not apple root');
  for (const c of [leaf, mid, root]) if (now < c.from || now > c.to) throw new Error('cert expired');
  if (!leaf.hex.includes('060a2a864886f7636406' + '0b01') || !mid.hex.includes('060a2a864886f7636406' + '0201')) throw new Error('wrong cert purpose');
  if (!await signedBy(mid, root) || !await signedBy(leaf, mid)) throw new Error('bad chain');
}

/* ---------- Firestore ---------- */
let tok = null;
async function token(sa, f) {
  const now = Math.floor(Date.now() / 1000);
  if (tok && tok.exp > now + 120 && tok.who === sa.client_email) return tok.t;
  const der = b64d(sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s/g, ''));
  const k = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const body = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' })) + '.' + b64u(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/datastore', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', k, new TextEncoder().encode(body));
  const r = await f('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=' + body + '.' + b64u(sig) });
  if (!r.ok) throw new Error('google token ' + r.status);
  const j = await r.json();
  tok = { t: j.access_token, exp: now + (j.expires_in || 3600), who: sa.client_email };
  return tok.t;
}
const enc = (v) => v === null || v === undefined ? { nullValue: null } : typeof v === 'boolean' ? { booleanValue: v }
  : typeof v === 'number' ? (Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v }) : typeof v === 'string' ? { stringValue: v }
  : { mapValue: { fields: Object.fromEntries(Object.entries(v).map(([k, x]) => [k, enc(x)])) } };
const dec = (v) => 'integerValue' in v ? Number(v.integerValue) : 'doubleValue' in v ? v.doubleValue : 'stringValue' in v ? v.stringValue
  : 'booleanValue' in v ? v.booleanValue : 'mapValue' in v ? Object.fromEntries(Object.entries(v.mapValue.fields || {}).map(([k, x]) => [k, dec(x)])) : null;

/* ---------- تحويل العملية إلى صف في اللوحة ---------- */
const PLANS = [[6, 8, '7 Days', 'اشتراك أسبوعي', 7], [27, 32, '1 Month', 'اشتراك شهري', 30.4], [58, 63, '2 Months', 'اشتراك شهرين', 61], [88, 94, '3 Months', 'اشتراك 3 أشهر', 91.3],
  [179, 186, '6 Months', 'اشتراك 6 أشهر', 182.5], [363, 368, '1 Year', 'اشتراك سنوي', 365.25]];
export const ptDay = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(ms);
const CHARGE = new Set(['SUBSCRIBED', 'DID_RENEW', 'ONE_TIME_CHARGE', 'OFFER_REDEEMED']);

export function toRow(n, t, rows) {
  const app = APPS[String(n.data.appAppleId)];
  const refund = n.notificationType === 'REFUND';
  const upgrade = n.notificationType === 'DID_CHANGE_RENEWAL_PREF' && n.subtype === 'UPGRADE';
  if (!app || !(refund || upgrade || CHARGE.has(n.notificationType))) return null;
  const amt = Math.round((Number(t.price) || 0) / 10) / 100;
  if (amt <= 0) return null;
  const len = (t.expiresDate - t.purchaseDate) / DAY;
  const plan = PLANS.find((p) => len >= p[0] && len <= p[1]);
  const ms = t.purchaseDate, renew = n.notificationType === 'DID_RENEW';
  let base = 'live_' + t.originalTransactionId;
  // نربط التجديد والاسترجاع بسجل المشترك الموجود إن كان مطابقًا لواحد فقط
  const near = renew && plan ? ms - plan[4] * DAY : refund ? ms : 0;
  if (near) {
    const own = rows.some((r) => r.base === base);
    const hit = own ? [] : [...new Set(rows.filter((r) => r.app === app && r.st === 'charged' && r.cur === t.currency && Math.abs(r.ms - near) < 2 * DAY
      && (!refund || Math.abs(r.amt - amt) < 0.02)).map((r) => r.base))];
    if (hit.length === 1) base = hit[0];
  }
  const title = plan ? plan[3] : (t.productId || 'اشتراك');
  return { base, ms, pd: ptDay(ms), st: refund ? 'refund' : 'charged', app, sku: ((t.productId || '') + ' ' + (plan ? plan[2] : '')).trim(), bp: '', title,
    cur: t.currency || '', amt, cc: A3[t.storefront] || '', day: 'live', live: true, nt: false, n: renew ? 1 : 0, order: 'live#' + t.transactionId + (refund ? '#r' : '') };
}

/* ---------- ntfy ---------- */
async function ntfy(env, f, title, message, tag) {
  for (let i = 0; i < 2; i++) {
    try {
      const r = await f('https://ntfy.sh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ topic: env.NTFY_TOPIC, title, message, priority: 4, tags: [tag] }) });
      if (r.ok) return true;
    } catch (_) { /* نعيد المحاولة */ }
  }
  return false; // إن فشل، ترسله المزامنة الدورية خلال 30 دقيقة
}
async function announce(env, f, r) {
  const k = r.st === 'refund' ? ['↩️ استرجاع مبلغ', 'leftwards_arrow_with_hook'] : r.n > 0 ? ['🔁 تجديد', 'repeat'] : ['🎉 اشتراك جديد', 'tada'];
  return ntfy(env, f, k[0] + ' — ' + NAMES[r.app], r.title + '\n' + r.amt.toFixed(2) + ' ' + r.cur + (r.cc ? ' · ' + r.cc : ''), k[1]);
}

/* ---------- الحفظ ---------- */
async function save(env, f, n, t) {
  const sa = JSON.parse(env.SERVICE_ACCOUNT_JSON);
  const url = `https://firestore.googleapis.com/v1/projects/${sa.project_id}/databases/(default)/documents/aggregates/subs_ledger_ios`;
  const H = { Authorization: 'Bearer ' + await token(sa, f), 'Content-Type': 'application/json' };
  let sent = null;
  for (let i = 0; i < 5; i++) {
    const g = await f(url, { headers: H });
    if (!g.ok && g.status !== 404) throw new Error('firestore read ' + g.status);
    const doc = g.ok ? await g.json() : null;
    const raw = doc?.fields?.rows?.arrayValue?.values || [];
    const rows = raw.map(dec);
    const row = toRow(n, t, rows);
    if (!row) return 'ignored';
    const done = (doc?.fields?.liveDone?.arrayValue?.values || []).map(dec);
    if (rows.some((r) => r.order === row.order) || done.some((r) => r.order === row.order)) return 'duplicate';
    if (sent === null) sent = await announce(env, f, row);
    row.nt = sent;
    const q = '?updateMask.fieldPaths=rows&updateMask.fieldPaths=count&currentDocument.' + (doc ? 'updateTime=' + encodeURIComponent(doc.updateTime) : 'exists=false');
    const w = await f(url + q, { method: 'PATCH', headers: H, body: JSON.stringify({ fields: { rows: { arrayValue: { values: [enc(row), ...raw] } }, count: enc(raw.length + 1) } }) });
    if (w.ok) return 'saved';
    const e = await w.text();
    if (!/FAILED_PRECONDITION|ABORTED|ALREADY_EXISTS/.test(e)) throw new Error('firestore write ' + w.status);
  }
  throw new Error('busy');
}

export async function handle(req, env, f = (...a) => fetch(...a), rootFp = APPLE_ROOT_G3) {
  if (req.method !== 'POST') return new Response('dalilah-apple ' + (env.SERVICE_ACCOUNT_JSON && env.NTFY_TOPIC ? 'ready' : 'missing secrets'));
  let n;
  try {
    const text = await req.text();
    if (text.length > 200000) throw new Error('too big');
    n = await verifyJws(JSON.parse(text).signedPayload, rootFp);
  } catch (e) { console.log('rejected:', e.message); return new Response('rejected', { status: 403 }); }
  try {
    const app = APPS[String(n.data?.appAppleId)];
    if (n.notificationType === 'TEST') { await ntfy(env, f, '✅ الربط مع أبل يعمل', app ? NAMES[app] : 'رسالة اختبار', 'white_check_mark'); return new Response('test ok'); }
    if (n.data?.environment !== 'Production' || !app || !n.data.signedTransactionInfo) return new Response('ignored');
    const t = await verifyJws(n.data.signedTransactionInfo, rootFp);
    const r = await save(env, f, n, t);
    console.log(n.notificationType, n.subtype || '', r);
    return new Response(r);
  } catch (e) { console.log('error:', e.message); return new Response('error', { status: 500 }); } // أبل تعيد الإرسال تلقائيًا
}
export default { fetch: (req, env) => handle(req, env) };
