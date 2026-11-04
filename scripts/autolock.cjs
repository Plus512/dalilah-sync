// قفل تلقائي لتجارب «خرائط الصحراء» المنتهية. التشغيل: node autolock.cjs        (مرة واحدة)
//                                                   node autolock.cjs --loop (كل 30 دقيقة)
const admin = require('firebase-admin');
admin.initializeApp({ credential: admin.credential.cert(require(process.env.HOME + '/sales-etl/service-account.json')) });
const db = admin.firestore(), T = admin.firestore.Timestamp, F = admin.firestore.FieldValue;
const D = 86400000, SAFE_MS = 3 * D + 12 * 3600000, DEEP = Date.UTC(1971, 0, 1);

async function once() {
  const snap = db.collection('dashboard_snapshots');
  const cfg = (await snap.doc('_autolock').get()).data() || {};
  // وقت الخادم لا ساعة الهاتف
  const ck = snap.doc('_clock_auto');
  await ck.set({ t: F.serverTimestamp() });
  const now = (await ck.get()).data().t.toMillis();
  if (Math.abs(now - Date.now()) > 10 * 60 * 1000) { console.log('ساعة الجهاز تختلف عن الخادم — توقف'); return; }
  if (cfg.enabled === false) {
    await snap.doc('_autolock_status').set({ last_run: F.serverTimestamp(), last_locked: 0, paused: true }, { merge: true });
    console.log(new Date().toISOString(), 'متوقف من اللوحة'); return;
  }
  const all = await db.collection('trials').get();
  const list = [];
  all.forEach(d => {
    if (d.id.startsWith('dp_') || d.id.startsWith('dpi_')) return;   // الدليلة + (أندرويد وiOS): نفس القاعدة، لا قفل تلقائي
    const x = d.data();
    if (x.vip_user === true || x.vip_request_status === 'approved') return;
    if (x.trial_locked_at) return;
    const t = x.trial_start && x.trial_start.toMillis ? x.trial_start.toMillis() : 0;
    if (t <= 0) return;
    if (now - t > SAFE_MS) list.push({ ref: d.ref, x, t });
  });
  for (let i = 0; i < list.length; i += 400) {
    const b = db.batch();
    list.slice(i, i + 400).forEach(({ ref, x }) => b.update(ref, {
      trial_start_original: x.trial_start_original || x.trial_start,
      trial_start: T.fromMillis(DEEP), trial_locked_at: F.serverTimestamp(), trial_locked_by: 'auto'
    }));
    await b.commit();
  }
  const prev = (await snap.doc('_autolock_status').get()).data() || {};
  await snap.doc('_autolock_status').set({ last_run: F.serverTimestamp(), last_locked: list.length, total_auto: (prev.total_auto || 0) + list.length, paused: false }, { merge: true });
  console.log(new Date().toISOString(), 'قُفل', list.length, 'من', all.size);
}
(async () => {
  if (process.argv.includes('--loop')) {
    for (;;) { try { await once(); } catch (e) { console.log('خطأ:', e.message); } await new Promise(r => setTimeout(r, 30 * 60 * 1000)); }
  } else { await once(); process.exit(0); }
})();
