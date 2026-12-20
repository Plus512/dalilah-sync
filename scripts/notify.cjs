// يرسل إشعار ntfy لكل عملية شراء جديدة ظهرت في aggregates/subs_ledger أو aggregates/subs_ledger_ios (اشتراك جديد أو تجديد).
// أول تشغيل: يحفظ ما هو موجود دون إشعار (حتى لا تصلك العمليات القديمة).
const admin = require('firebase-admin');
const KEY = process.env.HOME + '/sales-etl/service-account.json';
admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore();
const TOPIC = process.env.NTFY_TOPIC;
const APP = { desert: 'خرائط الصحراء الدليلة', dplus: 'الدليلة +', ios: 'الدليلة + iOS', desert_ios: 'خرائط الصحراء iOS', saudi_ios: 'خرائط السعودية iOS' };

(async () => {
  const [androidDoc, iosDoc] = await Promise.all([
    db.collection('aggregates').doc('subs_ledger').get(),
    db.collection('aggregates').doc('subs_ledger_ios').get()
  ]);
  const androidRows = (androidDoc.data() && Array.isArray(androidDoc.data().rows)) ? androidDoc.data().rows : [];
  const iosRows = (iosDoc.data() && Array.isArray(iosDoc.data().rows)) ? iosDoc.data().rows : [];
  const allRows = androidRows.concat(iosRows);
  if (!allRows.length) { console.log('لا يوجد subs_ledger ولا subs_ledger_ios'); process.exit(0); }
  const stRef = db.collection('aggregates').doc('notify_state');
  const prev = (await stRef.get()).data();
  const charged = allRows.filter((r) => r.st === 'charged');
  const seen = new Set((prev && prev.seen) || []);
  // ما أشعر به الوسيط فورًا لا نكرره، وما مضى عليه أكثر من 5 أيام (جلب قديم) لا نشعر به
  const told = new Set(((iosDoc.data() && iosDoc.data().liveDone) || []).filter((d) => d.nt && d.rep).map((d) => d.rep));
  const fresh = charged.filter((r) => !seen.has(r.order) && !r.nt && !told.has(r.order) && Date.now() - r.ms < 5 * 86400000);
  if (!prev) {
    console.log('أول تشغيل: حُفظت', charged.length, 'عملية دون إشعار');
  } else if (fresh.length && TOPIC) {
    fresh.sort((a, b) => a.ms - b.ms);
    for (const r of fresh.slice(-10)) {
      const kind = r.n > 0 ? 'تجديد' : 'اشتراك جديد';
      const body = {
        topic: TOPIC,
        title: (r.n > 0 ? '🔁 ' : '🎉 ') + kind + ' — ' + (APP[r.app] || r.app),
        message: (r.title || r.sku || '') + (r.amt ? '\n' + r.amt.toFixed(2) + ' ' + (r.cur || '') : '') + (r.cc ? ' · ' + r.cc : ''),
        priority: 4,
        tags: [r.n > 0 ? 'repeat' : 'tada']
      };
      const resp = await fetch('https://ntfy.sh', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      console.log('ntfy', resp.status, kind);
    }
  } else if (fresh.length) {
    console.log('عمليات جديدة', fresh.length, 'لكن NTFY_TOPIC غير مضبوط');
  }
  await stRef.set({ seen: charged.map((r) => r.order).slice(0, 3000), updated: admin.firestore.FieldValue.serverTimestamp() });
  console.log('تم. الجديد:', prev ? fresh.length : 0);
  process.exit(0);
})().catch((e) => { console.error('خطأ notify:', e.message); process.exit(1); });
