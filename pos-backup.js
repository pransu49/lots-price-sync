/**
 * Nightly POS backup.
 * Copies every Counter Billing record (bills, udhaar, prices, products, settings —
 * everything under shops/{SHOP_ID}, except the LOTS catalogs which re-sync themselves)
 * as one gzip file, saved in the AIKM Firebase project (a separate project, so the
 * copy survives anything that happens to the POS project):
 *     Firestore: posBackups/{YYYY-MM-DD}  (+ "parts" subcollection holding the file)
 * Keeps the last 30 days. Nothing is stored in this (public) GitHub repo.
 *
 * Restore: ask Claude to restore a given day's backup into the POS.
 */
const admin = require('firebase-admin');
const zlib = require('zlib');

const KEEP_DAYS = 30;
const SKIP = new Set(['lots']); // rebuilt by the LOTS syncs every 2 hours

function log(...a){ console.log(new Date().toISOString(), ...a); }

async function dumpCollection(ref){
  const out = {};
  const snap = await ref.get();
  for(const doc of snap.docs){
    const entry = { data: doc.data() };
    const subs = await doc.ref.listCollections();
    for(const sub of subs){
      entry.sub = entry.sub || {};
      entry.sub[sub.id] = await dumpCollection(sub);
    }
    out[doc.id] = entry;
  }
  return out;
}

async function main(){
  const sa = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
  const shopId = process.env.SHOP_ID;
  if(!shopId) throw new Error('SHOP_ID secret is not set.');
  admin.initializeApp({ credential: admin.credential.cert(sa) });
  const db = admin.firestore();

  const shopRef = db.collection('shops').doc(shopId);
  const shopSnap = await shopRef.get();
  const backup = { shopId, project: sa.project_id, createdAt: new Date().toISOString(), shopDoc: shopSnap.exists ? shopSnap.data() : null, collections: {} };
  let docs = 0;
  for(const col of await shopRef.listCollections()){
    if(SKIP.has(col.id)) continue;
    backup.collections[col.id] = await dumpCollection(col);
    docs += Object.keys(backup.collections[col.id]).length;
  }
  const invoices = Object.keys(backup.collections.kv || {}).filter(k => k.startsWith('invoice:')).length;
  log(`Read ${docs} records (${invoices} bills) from shops/${shopId}.`);
  if(docs < 10) throw new Error(`Only ${docs} records found — not saving, something looks wrong.`);

  const gz = zlib.gzipSync(Buffer.from(JSON.stringify(backup)));
  const day = new Date(Date.now() + 5.5 * 3600e3).toISOString().slice(0, 10); // IST date

  // Save into the AIKM Firebase project (a different project = off-site copy),
  // split into ~800 KB pieces because one Firestore document holds at most 1 MB.
  const aikmSa = JSON.parse(process.env.AIKM_FIREBASE_SERVICE_ACCOUNT);
  const aikm = admin.initializeApp({ credential: admin.credential.cert(aikmSa) }, 'aikm').firestore();
  const b64 = gz.toString('base64');
  const PART = 800 * 1024;
  const parts = [];
  for(let i = 0; i < b64.length; i += PART) parts.push(b64.slice(i, i + PART));
  const dayRef = aikm.collection('posBackups').doc(day);
  const old = await dayRef.collection('parts').listDocuments();
  await Promise.all(old.map(d => d.delete()));
  for(let i = 0; i < parts.length; i++) await dayRef.collection('parts').doc(String(i).padStart(3, '0')).set({ d: parts[i] });
  await dayRef.set({ day, createdAt: backup.createdAt, records: docs, bills: invoices, parts: parts.length, sizeKB: Math.round(gz.length / 1024), sourceProject: sa.project_id, shopId });
  log(`Saved backup ${day} to the AIKM project (posBackups/${day}): ${(gz.length / 1024).toFixed(0)} KB compressed in ${parts.length} part(s), ${docs} records, ${invoices} bills.`);

  // keep only the last KEEP_DAYS days
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400e3).toISOString().slice(0, 10);
  const all = await aikm.collection('posBackups').listDocuments();
  let removed = 0;
  for(const d of all){
    if(d.id < cutoff){
      const ps = await d.collection('parts').listDocuments();
      await Promise.all(ps.map(x => x.delete()));
      await d.delete(); removed++;
    }
  }
  log(`Backups kept: ${all.length - removed} day(s) (removed ${removed} older than ${KEEP_DAYS} days).`);
}

main().then(() => process.exit(0)).catch(e => { console.error('POS backup failed:', e.message); process.exit(1); });
