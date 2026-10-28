/**
 * gcs-sales-etl.js — سجل عمليات الاشتراك من تقارير المبيعات في Google Play (Estimated sales reports).
 *
 * يقرأ gs://<BUCKET>/sales/salesreport_YYYYMM.zip لآخر ~14 شهراً، ويستخرج كل عملية شحن
 * (اشتراك جديد / تجديد / استرداد) للتطبيقين، ويكتبها في Firestore: aggregates/subs_ledger
 * (للمسؤول فقط حسب القواعد). لوحة التحكم هي من تحسب منها: المشتركون الآن، التجديدات، المنتهية.
 *
 * يلزم: أن يملك حساب الخدمة (service-account.json) صلاحية «عرض البيانات المالية» في Play Console
 * (Users and permissions)، وإلا ستفشل القراءة برسالة صلاحية (يُسجَّل ذلك بوضوح في السجل).
 * لا نحفظ أي بيانات شخصية للمشتري: فقط الدولة والمبلغ ورقم الطلب.
 */
import { Storage } from '@google-cloud/storage';
import JSZip from 'jszip';
import { existsSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { adminDb } from './auth-middleware.js';

const __dirname = dirname(fileURLToPath(import.meta.url));
const serviceAccountPath = join(__dirname, '..', 'service-account.json');

const BUCKET_NAME = 'pubsite_prod_7732044831913636398';
const SALES_PREFIX = 'sales/';
const MONTHS_BACK = 14;
const MAX_ROWS = 5000;

// حزمة كل تطبيق في Google Play
export const PACKAGES = {
  'com.navigationgps.desert': 'desert',
  'com.dalilah.plus': 'dplus'
};

export function decodeText(buf) {
  let t;
  if (buf[0] === 0xff && buf[1] === 0xfe) t = buf.toString('utf16le');
  else if (buf.includes(0x00)) t = buf.toString('utf16le');
  else t = buf.toString('utf8');
  return t.replace(/^﻿/, '').replace(/\x00/g, '');
}

export function parseCSVLine(text) {
  const out = [];
  let cur = '';
  let q = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      if (q && text[i + 1] === '"') { cur += '"'; i++; } else q = !q;
    } else if (c === ',' && !q) { out.push(cur.trim()); cur = ''; }
    else cur += c;
  }
  out.push(cur.trim());
  return out;
}

function colIndex(headers, ...cands) {
  for (const c of cands) {
    const i = headers.findIndex((h) => h === c);
    if (i !== -1) return i;
  }
  for (const c of cands) {
    const i = headers.findIndex((h) => h.includes(c));
    if (i !== -1) return i;
  }
  return -1;
}

/** يحوّل نص CSV (تقرير المبيعات) إلى عمليات منظّمة. */
export function parseSalesCsv(csvText) {
  const lines = csvText.split(/\r?\n/).filter((l) => l.trim().length > 0);
  if (lines.length < 2) return { headers: [], rows: [] };
  const headers = parseCSVLine(lines[0]).map((h) => h.trim().toLowerCase());
  const ix = {
    order: colIndex(headers, 'order number'),
    date: colIndex(headers, 'order charged date'),
    ts: colIndex(headers, 'order charged timestamp'),
    status: colIndex(headers, 'financial status'),
    title: colIndex(headers, 'product title'),
    pkg: colIndex(headers, 'package id'),
    sku: colIndex(headers, 'sku id'),
    base: colIndex(headers, 'base plan or purchase option id'),
    cur: colIndex(headers, 'currency of sale', 'sale currency', 'currency'),
    price: colIndex(headers, 'item price'),
    amount: colIndex(headers, 'charged amount'),
    country: colIndex(headers, 'country of buyer', 'country')
  };
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const r = parseCSVLine(lines[i]);
    const get = (k) => (ix[k] !== -1 && ix[k] < r.length ? r[ix[k]] : '');
    const order = get('order');
    const pkg = get('pkg');
    if (!order || !PACKAGES[pkg]) continue;
    const dateStr = get('date');
    let ms = NaN;
    const tsNum = Number(get('ts'));
    if (tsNum > 1e9) ms = (tsNum < 1e12 ? tsNum * 1000 : tsNum);
    if (isNaN(ms) && dateStr) ms = Date.parse(dateStr + 'T12:00:00Z');
    if (isNaN(ms)) continue;
    const m = order.match(/^(.*?)(?:\.\.(\d+))?$/);
    const status = get('status').toLowerCase();
    rows.push({
      order,
      base: m[1],
      n: m[2] ? Number(m[2]) + 1 : 0, // 0 = أول اشتراك ، 1.. = تجديدات
      ms,
      st: status.includes('refund') ? 'refund' : status.includes('charge') && !status.includes('back') ? 'charged' : status.includes('back') ? 'refund' : 'other',
      app: PACKAGES[pkg],
      sku: get('sku'),
      bp: get('base'),
      title: get('title'),
      cur: get('cur'),
      amt: Number(String(get('amount') || get('price')).replace(/[^0-9.\-]/g, '')) || 0,
      cc: get('country')
    });
  }
  return { headers, rows };
}

export async function csvTextsFromZip(buf) {
  const zip = await JSZip.loadAsync(buf);
  const out = [];
  for (const name of Object.keys(zip.files)) {
    if (name.toLowerCase().endsWith('.csv')) out.push(decodeText(Buffer.from(await zip.files[name].async('uint8array'))));
  }
  return out;
}

export async function runSalesETL() {
  let storage;
  if (process.env.SERVICE_ACCOUNT_JSON) {
    storage = new Storage({ credentials: JSON.parse(process.env.SERVICE_ACCOUNT_JSON) });
  } else if (existsSync(serviceAccountPath)) {
    storage = new Storage({ keyFilename: serviceAccountPath });
  } else {
    throw new Error('[SALES ETL] لا توجد بيانات اعتماد (service-account.json أو SERVICE_ACCOUNT_JSON)');
  }
  const bucket = storage.bucket(BUCKET_NAME);
  let files;
  try {
    [files] = await bucket.getFiles({ prefix: SALES_PREFIX });
  } catch (e) {
    throw new Error('[SALES ETL] تعذّرت قراءة sales/: ' + e.message + ' — تأكد من منح حساب الخدمة صلاحية «عرض البيانات المالية» في Play Console');
  }
  const now = new Date();
  const minKey = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - MONTHS_BACK, 1)).toISOString().slice(0, 7).replace('-', '');
  const wanted = files.filter((f) => {
    const m = f.name.match(/salesreport_(\d{6})/i);
    return m && m[1] >= minKey && /\.(zip|csv)$/i.test(f.name);
  });
  console.log(`[SALES ETL] ملفات sales/: ${files.length} ، المطلوب: ${wanted.length}`);
  let all = [];
  let headers = [];
  for (const f of wanted) {
    try {
      const [buf] = await f.download();
      const texts = f.name.toLowerCase().endsWith('.zip') ? await csvTextsFromZip(buf) : [decodeText(buf)];
      for (const t of texts) {
        const { headers: h, rows } = parseSalesCsv(t);
        if (h.length) headers = h;
        all = all.concat(rows);
      }
    } catch (e) {
      console.error('[SALES ETL] فشل ملف', f.name, e.message);
    }
  }
  // إزالة التكرار (نفس رقم الطلب والحالة)
  const seen = new Set();
  all = all.filter((r) => { const k = r.order + '|' + r.st; if (seen.has(k)) return false; seen.add(k); return true; });
  all.sort((a, b) => b.ms - a.ms);
  all = all.slice(0, MAX_ROWS);
  const doc = { rows: all, count: all.length, files: wanted.map((f) => f.name), headers, last_sync: new Date().toISOString() };
  if (all.length === 0) console.warn('[SALES ETL] لم تُستخرج أي عملية. الأعمدة:', headers.join(' | '));
  if (adminDb) await adminDb.collection('aggregates').doc('subs_ledger').set(doc);
  console.log(`[SALES ETL] كُتب aggregates/subs_ledger : ${all.length} عملية`);
  return { success: true, count: all.length };
}
