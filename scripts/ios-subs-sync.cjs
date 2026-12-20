// اشتراكات «الدليلة + iOS» من App Store Connect (تقرير Subscriber التفصيلي، مجهول الهوية)
// يكتب: aggregates/subs_ledger_ios  (نفس صيغة صفوف subs_ledger التي تقرأها لوحة التحكم)
//       aggregates/ios_subs_status   (آخر نجاح/خطأ ليظهر في اللوحة)
// لا يحفظ أي بيانات شخصية: معرّف المشترك من أبل مجهول وغير قابل للربط بجهاز.
// الأسرار (GitHub Secrets): ASC_ISSUER_ID ، ASC_KEY_ID ، ASC_KEY_P8 ؛ ورقم البائع ASC_VENDOR (اختياري).
const crypto = require('crypto');
const zlib = require('zlib');

const BASE = process.env.ASC_BASE || 'https://api.appstoreconnect.apple.com';
const DAY = 86400000;
const FIRST_RUN_DAYS = 90;
const REFETCH_DAYS = 7;
const BACKFILL_DAYS = 364;      // أبل تحتفظ بالتقارير اليومية سنة واحدة
const BACKFILL_MS = 200000;     // أقصى وقت للجلب القديم في كل تشغيل
const LEDGER_V = 2;
const MAX_ROWS = 5000;
const VERSIONS = ['1_3', '1_2', '1_1'];

const b64u = (b) => Buffer.from(b).toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');

function makeJwt(issuer, keyId, p8, nowSec) {
  const header = { alg: 'ES256', kid: keyId, typ: 'JWT' };
  const payload = { iss: issuer, iat: nowSec, exp: nowSec + 15 * 60, aud: 'appstoreconnect-v1' };
  const data = b64u(JSON.stringify(header)) + '.' + b64u(JSON.stringify(payload));
  const sig = crypto.sign('sha256', Buffer.from(data), { key: p8, dsaEncoding: 'ieee-p1363' });
  return data + '.' + b64u(sig);
}

const ymd = (ms) => new Date(ms).toISOString().slice(0, 10);

function parseTsv(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (lines.length < 2) return { headers: [], rows: [] };
  const headers = lines[0].split('\t').map((h) => h.trim());
  const rows = lines.slice(1).map((l) => {
    const c = l.split('\t'); const o = {};
    headers.forEach((h, i) => { o[h.toLowerCase()] = (c[i] || '').trim(); });
    return o;
  });
  return { headers, rows };
}

const APP_APPLE_IDS = {
  '1531574753': 'ios',
  '6738363150': 'desert_ios',
  '6742031755': 'saudi_ios'
};

function rowsFromReport(text, dayStr) {
  const { rows } = parseTsv(text);
  const out = [];
  for (const r of rows) {
    const sid = r['subscriber id'];
    const subId = r['subscription apple id'] || r['subscription name'] || '';
    if (!sid) continue;
    const price = Number(String(r['customer price'] || '0').replace(/[^0-9.\-]/g, '')) || 0;
    const refund = /^(yes|true|1)$/i.test(r['refund'] || '');
    if (price <= 0 && !refund) continue;
    const pd = (r['purchase date'] || r['event date'] || dayStr).slice(0, 10);
    const ms = Date.parse(pd + 'T12:00:00Z');
    if (!isFinite(ms)) continue;
    const dur = r['standard subscription duration'] || '';
    const name = r['subscription name'] || '';
    const appAppleId = (r['app apple id'] || '').trim();
    const app = APP_APPLE_IDS[appAppleId] || 'ios';
    out.push({
      base: sid + '_' + subId, ms, pd, st: refund ? 'refund' : 'charged',
      app, sku: (name + ' ' + dur).trim(), bp: '', title: name,
      cur: r['customer currency'] || '', amt: Math.round(price * 100) / 100,
      cc: (r['country'] || '').toUpperCase(), day: dayStr
    });
  }
  return out;
}

function finalizeRows(rows) {
  const seen = new Set(); const uniq = [];
  for (const r of rows) {
    const k = r.base + '|' + r.pd + '|' + r.st;
    if (seen.has(k)) continue; seen.add(k); uniq.push(r);
  }
  const chains = {};
  uniq.filter((r) => r.st === 'charged' && !r.live).forEach((r) => { (chains[r.base] = chains[r.base] || []).push(r); });
  Object.values(chains).forEach((arr) => { arr.sort((a, b) => a.ms - b.ms).forEach((r, i) => { r.n = i; }); });
  uniq.forEach((r) => { if (r.live) return; if (r.st !== 'charged') r.n = 0; r.order = r.base + '#' + r.pd; });
  uniq.sort((a, b) => b.ms - a.ms);
  return uniq.slice(0, MAX_ROWS);
}

// العملية الفورية (من الوسيط) تُستبدل بصفها في التقرير اليومي عند وصوله، حتى لا تتكرر
function settleLive(rows, done, nowMs) {
  const used = new Set(), keep = [], settled = [];
  const reports = rows.filter((r) => !r.live);
  for (const l of rows.filter((r) => r.live)) {
    const i = reports.findIndex((r, k) => !used.has(k) && r.app === l.app && r.st === l.st && r.cur === l.cur && Math.abs(r.amt - l.amt) < 0.02
      && Math.abs(Date.parse(r.pd) - Date.parse(l.pd)) <= DAY
      && !done.some((d) => d.rep === r.base + '#' + r.pd));
    if (i >= 0) { used.add(i); settled.push({ order: l.order, nt: !!l.nt, rep: reports[i].base + '#' + reports[i].pd, ms: l.ms }); }
    else if (nowMs - l.ms < 5 * DAY) keep.push(l);
    else settled.push({ order: l.order, nt: !!l.nt, rep: '', ms: l.ms });
  }
  return { rows: reports.concat(keep), done: settled.concat(done).slice(0, 300) };
}

async function fetchDay(fetchFn, jwt, vendor, day) {
  let lastErr = '';
  for (const v of VERSIONS) {
    const q = new URLSearchParams({
      'filter[frequency]': 'DAILY', 'filter[reportType]': 'SUBSCRIBER', 'filter[reportSubType]': 'DETAILED',
      'filter[vendorNumber]': vendor, 'filter[reportDate]': day, 'filter[version]': v
    });
    const res = await fetchFn(BASE + '/v1/salesReports?' + q.toString(), { headers: { Authorization: 'Bearer ' + jwt, Accept: 'application/a-gzip' } });
    if (res.status === 404 || res.status === 410) return { none: true };
    if (res.status === 401 || res.status === 403) {
      const t = await res.text().catch(() => '');
      const e = new Error('رفضت أبل الدخول (' + res.status + '): تحقق من المفتاح/الصلاحية. ' + t.slice(0, 200)); e.fatal = true; throw e;
    }
    if (res.status === 429) { const e = new Error('تجاوز حد الطلبات (429) — سنكمل في التشغيل التالي'); e.rate = true; throw e; }
    if (res.status === 400) { lastErr = await res.text().catch(() => ''); continue; }
    if (!res.ok) throw new Error('خطأ من أبل ' + res.status);
    const buf = Buffer.from(await res.arrayBuffer());
    let text; try { text = zlib.gunzipSync(buf).toString('utf8'); } catch (_) { text = buf.toString('utf8'); }
    return { text };
  }
  const e = new Error('طلب مرفوض (400): ' + lastErr.slice(0, 300)); e.fatal = true; throw e;
}

async function run({ fetchFn, db, env, nowMs, log }) {
  const L = log || console.log;
  const issuer = env.ASC_ISSUER_ID, keyId = env.ASC_KEY_ID, p8 = env.ASC_KEY_P8;
  const vendor = env.ASC_VENDOR || '89764428';
  if (!issuer || !keyId || !p8) { L('[ios-subs] الأسرار ASC_* غير موجودة — تخطّي'); return { skipped: true }; }
  const col = db.collection('aggregates');
  const status = async (o) => { try { await col.doc('ios_subs_status').set({ ...o, at: new Date(nowMs).toISOString() }); } catch (e) { L('[ios-subs] تعذّر حفظ الحالة', e.message); } };
  const key = p8.includes('BEGIN') ? p8 : p8.replace(/\\n/g, '\n');
  const jwt = makeJwt(issuer, keyId, key, Math.floor(nowMs / 1000));
  const prev = await col.doc('subs_ledger_ios').get();
  const pd = prev.exists ? prev.data() : {};
  const rows = Array.isArray(pd.rows) ? pd.rows : [];
  const upTo = pd.upTo || '';
  const today = ymd(nowMs);
  const lastDay = ymd(nowMs - DAY);
  let startMs = upTo ? Date.parse(upTo + 'T00:00:00Z') - (REFETCH_DAYS - 1) * DAY : nowMs - FIRST_RUN_DAYS * DAY;
  const days = [];
  for (let t = startMs; ymd(t) <= lastDay; t += DAY) days.push(ymd(t));
  let fetched = 0, withRows = 0, newUpTo = upTo, err = null;
  const fresh = {};
  for (const d of days) {
    try {
      const r = await fetchDay(fetchFn, jwt, vendor, d);
      fetched++;
      if (!r.none) {
        const { rows: rawRows } = parseTsv(r.text);
        const seenIds = [...new Set(rawRows.map((x) => (x['app apple id'] || '').trim()).filter(Boolean))];
        L('[ios-subs][debug] ' + d + ' app_ids=' + JSON.stringify(seenIds) + ' raw_rows=' + rawRows.length);
      } else {
        L('[ios-subs][debug] ' + d + ' no report (404)');
      }
      fresh[d] = r.none ? [] : rowsFromReport(r.text, d);
      if (fresh[d].length) withRows++;
      if (!r.none && (!newUpTo || d > newUpTo)) newUpTo = d;
    } catch (e) { err = e; break; }
  }
  // جلب التقارير الأقدم مرة واحدة (سنة كاملة) على دفعات، وتوزيعها على التطبيق الصحيح
  let bf = pd.v === LEDGER_V ? null : (pd.bf || ymd(nowMs - DAY)), bfDone = pd.v === LEDGER_V;
  if (!err && !bfDone) {
    const t0 = Date.now(), oldest = ymd(nowMs - BACKFILL_DAYS * DAY);
    try {
      while (bf >= oldest && Date.now() - t0 < BACKFILL_MS) {
        const batch = [];
        for (let i = 0; i < 5; i++) { const d = ymd(Date.parse(bf) - i * DAY); if (d >= oldest) batch.push(d); }
        const res = await Promise.all(batch.map((d) => fresh[d] ? null : fetchDay(fetchFn, jwt, vendor, d)));
        batch.forEach((d, i) => { if (res[i]) { fresh[d] = res[i].none ? [] : rowsFromReport(res[i].text, d); fetched++; } });
        bf = ymd(Date.parse(batch[batch.length - 1]) - DAY);
      }
      if (bf < oldest) bfDone = true;
    } catch (e) { L('[ios-subs] الجلب القديم توقف وسيكمل لاحقًا: ' + e.message); }
    L('[ios-subs] الجلب القديم: ' + (bfDone ? 'اكتمل' : 'وصل إلى ' + bf));
  }
  const refetched = new Set(Object.keys(fresh));
  let final = rows;
  // معاملة ذرّية: لا تضيع عملية كتبها الوسيط أثناء الجلب
  if (fetched > 0) await db.runTransaction(async (tx) => {
    const ref = col.doc('subs_ledger_ios');
    const cs = await tx.get(ref); const cur = cs.exists ? cs.data() : {};
    const kept = (cur.rows || []).filter((r) => !refetched.has(r.day)).concat(...Object.values(fresh));
    const s = settleLive(finalizeRows(kept), cur.liveDone || [], nowMs);
    final = finalizeRows(s.rows);
    const out = { rows: final, count: final.length, upTo: newUpTo, liveDone: s.done, last_sync: new Date(nowMs).toISOString() };
    if (bfDone) out.v = LEDGER_V; else out.bf = bf;
    tx.set(ref, out);
  });
  if (err) {
    L('[ios-subs] توقّف: ' + err.message);
    await status({ ok: false, error: err.message, days_fetched: fetched });
  } else {
    L('[ios-subs] تم: أيام=' + fetched + ' فيها مبيعات=' + withRows + ' إجمالي الصفوف=' + final.length);
    await status({ ok: true, days_fetched: fetched, rows: final.length });
  }
  return { fetched, rows: final.length, error: err ? err.message : null };
}

module.exports = { makeJwt, parseTsv, rowsFromReport, finalizeRows, run, fetchDay, settleLive };

if (require.main === module) {
  (async () => {
    const admin = require('firebase-admin');
    const KEY = process.env.HOME + '/sales-etl/service-account.json';
    admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
    const r = await run({ fetchFn: fetch, db: admin.firestore(), env: process.env, nowMs: Date.now() });
    if (r.error) process.exitCode = 0;
  })().catch((e) => { console.error('[ios-subs] FAILED:', e.message); process.exit(0); });
}
