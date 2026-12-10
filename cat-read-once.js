const admin = require('firebase-admin'); const fs = require('fs');
admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.AIKM_FIREBASE_SERVICE_ACCOUNT)) });
const norm = (c) => String(c == null ? '' : c).trim().replace(/^0+(?=\d)/, '');
(async () => {
  const want = new Set(JSON.parse(fs.readFileSync('cart-in.json')).lines.map((l) => norm(l.code)));
  const snap = await admin.firestore().collection('aikm_admin').doc('lotsCatalog').collection('chunks').get();
  const out = {};
  snap.docs.forEach((d) => (d.data().products || []).forEach((p) => { const k = norm(p.code); if (want.has(k)) out[k] = { name: p.name, brand: p.brand, dept: p.dept, cat: p.cat, barcode: p.barcode, mrp: p.mrp, img: p.img }; }));
  fs.writeFileSync('cart.json', JSON.stringify(out));
  console.log('chunks', snap.size, 'matched', Object.keys(out).length, 'of', want.size);
  process.exit(0);
})().catch((e) => { console.error('FAILED', e.message); process.exit(1); });
