// وسيط التقييمات: يجلب تعليقات Google Play إلى Firestore، وينفّذ الردود التي تكتبها من اللوحة.
//   node reviews-sync.cjs          (دورة واحدة)
//   node reviews-sync.cjs --loop   (كل 5 دقائق)
const admin = require('firebase-admin');
const { GoogleAuth } = require('google-auth-library');
const KEY = process.env.HOME + '/sales-etl/service-account.json';
const PKG = 'com.navigationgps.desert';
admin.initializeApp({ credential: admin.credential.cert(require(KEY)) });
const db = admin.firestore(), T = admin.firestore.Timestamp, F = admin.firestore.FieldValue;
const auth = new GoogleAuth({ keyFile: KEY, scopes: ['https://www.googleapis.com/auth/androidpublisher'] });
const BASE = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + PKG + '/reviews';

async function api(method, url, body) {
  const c = await auth.getClient(); const tok = (await c.getAccessToken()).token;
  const r = await fetch(url, { method, headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((j.error && j.error.message) || ('HTTP ' + r.status));
  return j;
}
const st = db.collection('dashboard_snapshots').doc('_reviews_status');

async function once() {
  let fetched = 0, replied = 0, error = null;
  try {
    // 1) تنفيذ الردود المعلّقة أولاً
    const pend = await db.collection('review_replies').where('status', '==', 'pending').get();
    for (const d of pend.docs) {
      try {
        await api('POST', BASE + '/' + d.id + ':reply', { replyText: d.data().text });
        await d.ref.update({ status: 'sent', sent_at: F.serverTimestamp() });
        await db.collection('reviews').doc(d.id).set({ dev_reply: d.data().text }, { merge: true });
        replied++;
      } catch (e) { await d.ref.update({ status: 'failed', error: e.message }); }
    }
    // 2) جلب التعليقات (Google تُرجع آخر 7 أيام فقط؛ نحفظها عندنا فتتراكم)
    let token = '';
    do {
      const j = await api('GET', BASE + '?maxResults=100&translationLanguage=ar' + (token ? '&token=' + token : ''));
      for (const rv of j.reviews || []) {
        const u = (rv.comments.find(c => c.userComment) || {}).userComment;
        const dv = (rv.comments.find(c => c.developerComment) || {}).developerComment;
        if (!u) continue;
        const doc = {
          stars: u.starRating, text: u.text || '', author: rv.authorName || '',
          lang: u.reviewerLanguage || '', app_version: u.appVersionName || '',
          device: (u.deviceMetadata && (u.deviceMetadata.productName || u.deviceMetadata.deviceClass)) || (u.device || ''),
          last_modified: T.fromMillis(Number(u.lastModified.seconds) * 1000),
        };
        if (dv) doc.dev_reply = dv.text;
        await db.collection('reviews').doc(rv.reviewId).set(doc, { merge: true });
        fetched++;
      }
      token = (j.tokenPagination && j.tokenPagination.nextPageToken) || '';
    } while (token);
  } catch (e) { error = e.message; }
  await st.set({ last_run: F.serverTimestamp(), fetched, replied, error: error || null }, { merge: true });
  console.log(new Date().toISOString(), 'جُلب', fetched, 'ردود', replied, error ? 'خطأ: ' + error : 'OK');
}
(async () => {
  if (process.argv.includes('--loop')) { for (;;) { await once(); await new Promise(r => setTimeout(r, 5 * 60 * 1000)); } }
  else { await once(); process.exit(0); }
})();
