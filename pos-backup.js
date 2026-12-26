/**
 * Nightly POS backup.
 * Copies every Counter Billing record (bills, udhaar, prices, products, settings —
 * everything under shops/{SHOP_ID}, except the LOTS catalogs which re-sync themselves)
 * into one gzip file in the POS project's private Firebase Storage:
 *     pos-backups/YYYY-MM-DD.json.gz
 * Keeps the last 30 days. Nothing is stored in this (public) GitHub repo.
 *
 * Restore: download the file from Firebase Console -> Storage -> pos-backups,
 * and ask Claude to restore it.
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

  // Find the project's storage bucket (new projects: .firebasestorage.app, older: .appspot.com)
  let bucket = null;
  for(const name of [`${sa.project_id}.firebasestorage.app`, `${sa.project_id}.appspot.com`]){
    const b = admin.storage().bucket(name);
    try{ const [ok] = await b.exists(); if(ok){ bucket = b; break; } }catch(e){ log(`bucket ${name}: ${e.message}`); }
  }
  if(!bucket) throw new Error('No Firebase Storage bucket found. Open Firebase Console -> Storage -> Get started once, then re-run.');

  const path = `pos-backups/${day}.json.gz`;
  await bucket.file(path).save(gz, { contentType: 'application/gzip', resumable: false, metadata: { metadata: { records: String(docs), bills: String(invoices) } } });
  log(`Saved ${path} to ${bucket.name} (${(gz.length / 1024).toFixed(0)} KB compressed, ${docs} records, ${invoices} bills).`);

  // keep only the last KEEP_DAYS days
  const [files] = await bucket.getFiles({ prefix: 'pos-backups/' });
  const cutoff = new Date(Date.now() - KEEP_DAYS * 86400e3).toISOString().slice(0, 10);
  let removed = 0;
  for(const f of files){
    const m = f.name.match(/pos-backups\/(\d{4}-\d{2}-\d{2})\.json\.gz$/);
    if(m && m[1] < cutoff){ await f.delete(); removed++; }
  }
  log(`Backups kept: ${files.length - removed} (removed ${removed} older than ${KEEP_DAYS} days).`);
}

main().then(() => process.exit(0)).catch(e => { console.error('POS backup failed:', e.message); process.exit(1); });
