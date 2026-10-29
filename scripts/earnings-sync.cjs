// أرباح جوجل الحقيقية: يقرأ تقرير الأرباح الرسمي gs://<BUCKET>/earnings/earnings_YYYYMM*.zip
// ويكتب مجموع «Amount (Merchant Currency)» (الصافي بعد العمولة والضريبة وتحويل العملة) في aggregates/earnings.
// لا حساب من عندنا: مجموع صفوف جوجل كما هي.
const BUCKET = 'pubsite_prod_7732044831913636398';
const KEY = process.env.HOME + '/sales-etl/service-account.json';

function decode(buf) {
  let t;
  if (buf[0] === 0xff && buf[1] === 0xfe) t = buf.toString('utf16le');
  else if (buf.includes(0x00)) t = buf.toString('utf16le');
  else t = buf.toString('utf8');
  return t.replace(/^﻿/, '').replace(/\x00/g, '');
}
function parseLine(text) {
  const out = []; let cur = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') { if (q && text[i + 1] === '"') { cur += '"'; i++; } else q = !q; }
    else if (c === ',' && !q) { out.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  out.push(cur.trim()); return out;
}
// يرجع { net, currency, rows, breakdown } لنص CSV واحد
function sumEarnings(text) {
  const lines = text.split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return null;
  const h = parseLine(lines[0]).map((x) => x.toLowerCase());
  const iAmt = h.findIndex((x) => x.startsWith('amount (merchant currency'));
  const iCur = h.findIndex((x) => x === 'merchant currency');
  const iType = h.findIndex((x) => x === 'transaction type');
  if (iAmt === -1) return null;
  let net = 0, rows = 0, currency = '', breakdown = {};
  for (let i = 1; i < lines.length; i++) {
    const c = parseLine(lines[i]);
    const a = Number(String(c[iAmt] || '').replace(/[^0-9.\-]/g, ''));
    if (!isFinite(a) || c[iAmt] === undefined || c[iAmt] === '') continue;
    net += a; rows++;
    if (iCur !== -1 && c[iCur]) currency = c[iCur];
    const ty = (iType !== -1 && c[iType]) || 'other';
    breakdown[ty] = Math.round(((breakdown[ty] || 0) + a) * 100) / 100;
  }
  return { net, currency, rows, breakdown };
}
module.exports = { sumEarnings };

async function main() {
  const { Storage } = require('@google-cloud/storage');
  const JSZip = require('jszip');
  const admin = require('firebase-admin');
  admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
  const db = admin.firestore();
  const storage = new Storage({ keyFilename: KEY });
  let files;
  try { [files] = await storage.bucket(BUCKET).getFiles({ prefix: 'earnings/' }); }
  catch (e) { throw new Error('تعذّرت قراءة earnings/: ' + e.message + ' — يلزم صلاحية «عرض البيانات المالية»'); }
  console.log('[earnings] ملفات:', files.map((f) => f.name).join(', ') || 'لا توجد');
  const months = {};
  for (const f of files) {
    const m = f.name.match(/earnings_(\d{6})/i);
    if (!m || !/\.(zip|csv)$/i.test(f.name)) continue;
    const [buf] = await f.download();
    const texts = [];
    if (/\.zip$/i.test(f.name)) {
      const zip = await JSZip.loadAsync(buf);
      for (const n of Object.keys(zip.files)) if (/\.csv$/i.test(n)) texts.push(decode(Buffer.from(await zip.files[n].async('uint8array'))));
    } else texts.push(decode(buf));
    for (const t of texts) {
      const r = sumEarnings(t); if (!r) { console.warn('[earnings] أعمدة غير معروفة في', f.name); continue; }
      const cur = months[m[1]] || { net: 0, rows: 0, currency: r.currency, breakdown: {}, files: [] };
      cur.net += r.net; cur.rows += r.rows; cur.currency = r.currency || cur.currency;
      for (const k in r.breakdown) cur.breakdown[k] = Math.round(((cur.breakdown[k] || 0) + r.breakdown[k]) * 100) / 100;
      cur.files.push(f.name); months[m[1]] = cur;
    }
  }
  for (const k in months) months[k].net = Math.round(months[k].net * 100) / 100;
  const keys = Object.keys(months).sort();
  const last = keys[keys.length - 1];
  const doc = { months, latest: last ? { month: last, ...months[last] } : null, last_sync: new Date().toISOString() };
  await db.collection('aggregates').doc('earnings').set(doc);
  console.log('[earnings] كُتب aggregates/earnings', last ? last + ' = ' + months[last].net + ' ' + months[last].currency : '(لا توجد تقارير أرباح بعد)');
}
if (require.main === module) main().catch((e) => { console.error(e.message); process.exit(1); });
