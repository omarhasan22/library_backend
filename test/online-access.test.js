// Access rules of the online library. Runs against an in-memory MongoDB, with B2 replaced by a stub
// (no network): `npm test`.
const { test, before, after, describe } = require('node:test');
const assert = require('node:assert/strict');

process.env.ACCESS_TOKEN_SECRET = 'test-access-secret';
process.env.REFRESH_TOKEN_SECRET = 'test-refresh-secret';
process.env.ENABLE_EMAIL_SCHEDULER = 'false';
process.env.PDF_MAX_MB = '10';

const mongoose = require('mongoose');
const request = require('supertest');
const { MongoMemoryServer } = require('mongodb-memory-server');
const ExcelJS = require('exceljs');

const storage = require('../services/storage.service');
const app = require('../app');
const User = require('../models/users.model');
const Book = require('../models/book.model');
const Category = require('../models/category.model');
const Subject = require('../models/subject.model');
const tokenService = require('../services/token.service');

// ---- B2 stub: objects live in a Map, signed URLs are fake ----
const objects = new Map(); // key -> Buffer
const removed = [];
Object.assign(storage, {
  isConfigured: () => true,
  presignDownload: async (key) => ({ url: `https://b2.test/download/${key}?sig=x`, expiresAt: new Date(Date.now() + 600e3).toISOString() }),
  presignUpload: async (key) => ({ url: `https://b2.test/upload/${key}?sig=x`, headers: { 'Content-Type': 'application/pdf' }, expiresIn: 900 }),
  head: async (key) => (objects.has(key) ? { size: objects.get(key).length, contentType: 'application/pdf' } : null),
  readPrefix: async (key, n) => objects.get(key).subarray(0, n),
  remove: async (key) => { removed.push(key); objects.delete(key); }
});

let mongod;
const tokens = {};
const ids = {};
const RANDOM_ID = new mongoose.Types.ObjectId().toString();
const SECRET_TITLE = 'مخطوط سري للمكتبة الإلكترونية';

const auth = (who) => (who === 'anon' ? {} : { Authorization: `Bearer ${tokens[who]}` });
const get = (path, who = 'anon') => request(app).get(path).set(auth(who));
const send = (method, path, who, body) => request(app)[method](path).set(auth(who)).send(body);

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Book.syncIndexes();

  const users = {
    // superadmin: manages users; always has the online library without holding the permission.
    super: await User.create({ email: 'super@test.local', username: 'super', password: 'pw-super-1', role: 'superadmin' }),
    // admin granted the online library: manages online books.
    admin: await User.create({ email: 'admin@test.local', username: 'admin', password: 'pw-admin-1', role: 'admin', permissions: ['online_library'] }),
    // admin of the physical library only: no online access, so online_only books don't exist for them.
    staff: await User.create({ email: 'staff@test.local', username: 'staff', password: 'pw-staff-1', role: 'admin' }),
    user: await User.create({ email: 'user@test.local', username: 'plain', password: 'pw-user-1' }),
    reader: await User.create({ email: 'reader@test.local', username: 'reader', password: 'pw-reader-1', permissions: ['online_library'] })
  };
  for (const [who, u] of Object.entries(users)) {
    tokens[who] = tokenService.generateAccessToken(u);
    ids[who] = u._id.toString();
  }

  const category = await Category.create({ title: 'الفقه', normalizedTitle: 'الفقه' });
  ids.category = category._id.toString();
  // The online library's own tree (D6): same title as a catalogue category, still a different one.
  const onlineSubject = await Subject.create({ title: 'فقه شافعي', normalizedTitle: 'فقه شافعي', scope: 'online' });
  const catalogueSubject = await Subject.create({ title: 'فقه شافعي', normalizedTitle: 'فقه شافعي' });
  const onlineCategory = await Category.create({
    title: 'الفقه', normalizedTitle: 'الفقه', scope: 'online',
    subjects: [{ _id: onlineSubject._id, title: onlineSubject.title, normalizedTitle: onlineSubject.normalizedTitle }]
  });
  ids.onlineCategory = onlineCategory._id.toString();
  ids.onlineSubject = onlineSubject._id.toString();
  ids.catalogueSubject = catalogueSubject._id.toString();

  const publicDoc = await Book.create({
    title: 'كتاب عام مع ملف', category, visibility: 'public',
    address: { roomNumber: '1', wallNumber: 'أ', shelfNumber: '1', bookNumber: '1' },
    documents: [{ key: 'books/public/a.pdf', fileName: 'عام.pdf', sizeBytes: 100 }]
  });
  const publicNoDoc = await Book.create({
    title: 'كتاب عام بلا ملف', category,
    address: { roomNumber: '1', wallNumber: 'أ', shelfNumber: '1', bookNumber: '2' }
  });
  const onlineOnly = await Book.create({
    title: SECRET_TITLE, category: onlineCategory, subject: onlineSubject, visibility: 'online_only',
    // An address on an online_only book must still never surface in the location views.
    address: { roomNumber: '99', wallNumber: 'ز', shelfNumber: '1', bookNumber: '1' },
    // Two volumes.
    documents: [
      { key: 'books/secret/b.pdf', fileName: 'سري 1.pdf', label: 'الجزء الأول', sizeBytes: 200 },
      { key: 'books/secret/c.pdf', fileName: 'سري 2.pdf', sizeBytes: 300 }
    ]
  });
  // A book saved before `visibility` existed counts as public.
  await Book.collection.insertOne({ title: 'كتاب قديم', category: category._id });

  ids.publicDoc = publicDoc._id.toString();
  ids.publicNoDoc = publicNoDoc._id.toString();
  ids.onlineOnly = onlineOnly._id.toString();
});

after(async () => {
  await mongoose.disconnect();
  if (mongod) await mongod.stop();
});

const titles = (res) => res.body.books.map(b => b.title);
const noKeyLeak = (res) => assert.ok(!JSON.stringify(res.body).includes('books/secret'), 'response leaks a B2 key');

// The same checks for an anonymous visitor, a logged-in user without the permission, and an admin
// without it.
for (const who of ['anon', 'user', 'staff']) {
  describe(`${who}: online_only books are invisible`, () => {
    test('GET /books never lists them (plain, searched, or probed through advanced fields)', async () => {
      let res = await get('/books?limit=100', who);
      assert.equal(res.status, 200);
      assert.ok(!titles(res).includes(SECRET_TITLE));
      assert.ok(titles(res).includes('كتاب قديم'), 'legacy book without visibility must stay public');
      assert.equal(res.body.totalBooks, 3);
      noKeyLeak(res);

      res = await get(`/books?query=title&searchTerm=${encodeURIComponent('سري')}`, who);
      assert.equal(res.body.filteredCount, 0);

      for (const field of ['visibility', 'document.key', 'documents.key', 'documents.0.key', 'documents', 'roomExact']) {
        const value = field === 'roomExact' ? '99' : field === 'visibility' ? 'online' : 'secret';
        const searchTerm = encodeURIComponent(JSON.stringify([{ field, value }]));
        res = await get(`/books?query=advanced&searchTerm=${searchTerm}`, who);
        assert.equal(res.status, 200);
        assert.equal(res.body.filteredCount, 0, `advanced search on ${field} found something`);
      }
    });

    test('GET /books/:id is 404 for an online_only id, exactly like a random or malformed id', async () => {
      for (const id of [ids.onlineOnly, RANDOM_ID, 'not-an-id']) {
        const res = await get(`/books/${id}`, who);
        assert.equal(res.status, 404, id);
        assert.deepEqual(Object.keys(res.body), ['error']);
      }
      const ok = await get(`/books/${ids.publicDoc}`, who);
      assert.equal(ok.status, 200);
      assert.equal(ok.body.hasDocument, true);
      assert.equal(ok.body.documentCount, 1);
      assert.equal(ok.body.documents[0].key, undefined);
      assert.equal(ok.body.document, undefined);
    });

    test('statistics, category counts, locations and rooms leave them out', async () => {
      const stats = await get('/books/statistics', who);
      assert.equal(stats.body.totalBooks, 3);

      const cats = await get('/categories', who);
      assert.equal(cats.body.find(c => c._id === ids.category).booksCount, 3);

      const loc = await get('/books/locations', who);
      assert.ok(!loc.body.rooms.some(r => r.room === '99'));
      const rooms = await get('/books/rooms', who);
      assert.ok(!rooms.body.includes('99'));
      const walls = await get('/books/walls?roomNumber=99', who);
      assert.deepEqual(walls.body, []);
    });

    test('the public PDF opens; the online_only PDF is 404 like a random id', async () => {
      const ok = await get(`/books/${ids.publicDoc}/document`, who);
      assert.equal(ok.status, 200);
      assert.match(ok.body.url, /^https:\/\/b2\.test\/download\/books\/public\/a\.pdf/);
      assert.ok(ok.body.expiresAt);

      for (const id of [ids.onlineOnly, RANDOM_ID, ids.publicNoDoc, 'garbage']) {
        const res = await get(`/books/${id}/document`, who);
        assert.equal(res.status, 404, id);
        noKeyLeak(res);
      }
      // Every volume of an online_only book is closed, not only the first.
      assert.equal((await get(`/books/${ids.onlineOnly}/document?v=2`, who)).status, 404);
    });

    test('the online library API is closed', async () => {
      const expected = who === 'anon' ? 401 : 404;
      for (const path of ['/online/books', `/online/books/${ids.onlineOnly}`, `/online/books/${RANDOM_ID}`]) {
        const res = await get(path, who);
        assert.equal(res.status, expected, path);
        noKeyLeak(res);
      }
    });

    test('managing online books is refused (404: the online library does not exist for them)', async () => {
      const expected = who === 'anon' ? 401 : 404;
      assert.equal((await send('post', '/online/books', who, { title: 'x' })).status, expected);
      assert.equal((await send('put', `/online/books/${ids.onlineOnly}`, who, { visibility: 'public' })).status, expected);
      assert.equal((await send('delete', `/online/books/${ids.onlineOnly}`, who)).status, expected);
      assert.equal((await send('post', `/online/books/${ids.onlineOnly}/document/upload-url`, who,
        { fileName: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10 })).status, expected);
      assert.equal((await send('post', `/online/books/${ids.onlineOnly}/document/complete`, who, { key: 'x' })).status, expected);
      assert.equal((await send('put', `/online/books/${ids.onlineOnly}/documents`, who, { volumes: [] })).status, expected);
      assert.equal((await send('delete', `/online/books/${ids.onlineOnly}/documents/1`, who)).status, expected);
    });

    test('the online taxonomy is hidden (404), and the catalogue lists never include it', async () => {
      assert.equal((await get('/categories?scope=online', who)).status, 404);
      assert.equal((await get('/subjects?scope=online', who)).status, 404);
      assert.equal((await get(`/categories/${ids.onlineCategory}`, who)).status, 404);
      assert.equal((await get(`/subjects/${ids.onlineSubject}`, who)).status, 404);
      assert.equal((await get(`/categories/${ids.category}`, who)).status, 200);

      const cats = await get('/categories', who);
      assert.ok(!cats.body.some(c => c._id === ids.onlineCategory));
      const subjects = await get('/subjects', who);
      assert.ok(!subjects.body.some(s => s._id === ids.onlineSubject));
      assert.ok(subjects.body.some(s => s._id === ids.catalogueSubject));
    });
  });
}

test('user: an online_only book cannot be borrowed (404)', async () => {
  const res = await send('post', '/borrows/borrow', 'user', { book: ids.onlineOnly });
  assert.equal(res.status, 404);
});

test('an invalid token on the document endpoint is 401 (the client refreshes), not anonymous', async () => {
  const res = await request(app).get(`/books/${ids.publicDoc}/document`).set('Authorization', 'Bearer nope');
  assert.equal(res.status, 401);
});

for (const who of ['reader', 'admin', 'super']) {
  describe(`${who}: full online library access`, () => {
    test('GET /online/books lists every book with a document, with badges', async () => {
      const res = await get('/online/books?limit=50', who);
      assert.equal(res.status, 200);
      assert.deepEqual(titles(res).sort(), ['كتاب عام مع ملف', SECRET_TITLE].sort());
      const secret = res.body.books.find(b => b.title === SECRET_TITLE);
      assert.equal(secret.visibility, 'online_only');
      assert.equal(secret.hasDocument, true);
      noKeyLeak(res);

      const onlyOnline = await get('/online/books?visibility=online_only', who);
      assert.deepEqual(titles(onlyOnline), [SECRET_TITLE]);
      const onlyPublic = await get('/online/books?visibility=public', who);
      assert.deepEqual(titles(onlyPublic), ['كتاب عام مع ملف']);

      const byCategory = (id) => encodeURIComponent(JSON.stringify([{ field: 'categoryId', value: id }]));
      assert.equal((await get(`/online/books?query=advanced&searchTerm=${byCategory(ids.category)}`, who)).body.filteredCount, 1);
      assert.equal((await get(`/online/books?query=advanced&searchTerm=${byCategory(ids.onlineCategory)}`, who)).body.filteredCount, 1);
      // Several comma-separated ids match any of them (a subcategory with its own subcategories).
      const both = `${ids.category}, ${ids.onlineCategory}`;
      assert.equal((await get(`/online/books?query=advanced&searchTerm=${byCategory(both)}`, who)).body.filteredCount, 2);
      // One malformed id, or too many ids, matches nothing.
      assert.equal((await get(`/online/books?query=advanced&searchTerm=${byCategory(`${ids.category},nope`)}`, who)).body.filteredCount, 0);
      const tooMany = Array.from({ length: 201 }, () => ids.category).map((id, i) => (i ? new mongoose.Types.ObjectId().toString() : id)).join(',');
      assert.equal((await get(`/online/books?query=advanced&searchTerm=${byCategory(tooMany)}`, who)).body.filteredCount, 0);

      assert.equal(secret.documentCount, 2);
      assert.deepEqual(secret.documents.map(d => d.label), ['الجزء الأول', '']);
    });

    test('the online taxonomy: only online categories/subjects, counted over the online library', async () => {
      const cats = await get('/categories?scope=online', who);
      assert.equal(cats.status, 200);
      assert.deepEqual(cats.body.map(c => c._id), [ids.onlineCategory]);
      assert.equal(cats.body[0].booksCount, 1);
      assert.equal(cats.body[0].subjectBookCounts[ids.onlineSubject], 1);

      const subjects = await get('/subjects?scope=online', who);
      assert.deepEqual(subjects.body.map(s => s._id), [ids.onlineSubject]);
      assert.equal((await get(`/categories/${ids.onlineCategory}`, who)).status, 200);
    });

    test('each volume has its own signed URL; out-of-range volumes are 404', async () => {
      const v1 = await get(`/books/${ids.onlineOnly}/document`, who);
      assert.match(v1.body.url, /books\/secret\/b\.pdf/);
      assert.equal(v1.body.volume, 1);
      assert.equal(v1.body.volumeCount, 2);
      const v2 = await get(`/books/${ids.onlineOnly}/document?v=2`, who);
      assert.match(v2.body.url, /books\/secret\/c\.pdf/);
      assert.equal(v2.body.volume, 2);
      for (const v of ['0', '3', '-1', '1.5', 'abc', '']) {
        assert.equal((await get(`/books/${ids.onlineOnly}/document?v=${v}`, who)).status, 404, `v=${v}`);
      }
    });

    test('GET /online/books/:id and its PDF', async () => {
      const book = await get(`/online/books/${ids.onlineOnly}`, who);
      assert.equal(book.status, 200);
      assert.equal(book.body.visibility, 'online_only');
      noKeyLeak(book);
      assert.equal((await get(`/online/books/${RANDOM_ID}`, who)).status, 404);

      const doc = await get(`/books/${ids.onlineOnly}/document`, who);
      assert.equal(doc.status, 200);
      assert.match(doc.body.url, /books\/secret\/b\.pdf/);
    });

    test('the public API still hides online_only books from them too', async () => {
      assert.equal((await get(`/books/${ids.onlineOnly}`, who)).status, 404);
    });
  });
}

test('staff (admin without online access) cannot see, change or delete online_only books through /books', async () => {
  // Editing or deleting through the physical library endpoints: 404, like any unknown id.
  assert.equal((await send('put', `/books/${ids.onlineOnly}`, 'staff', { title: 'x' })).status, 404);
  assert.equal((await send('delete', `/books/${ids.onlineOnly}`, 'staff')).status, 404);
  assert.equal((await Book.findById(ids.onlineOnly).lean()).title, SECRET_TITLE);

  // ...and cannot hide a public book from the public site, or create a hidden one.
  const put = await send('put', `/books/${ids.publicNoDoc}`, 'staff', { visibility: 'online_only' });
  assert.equal(put.status, 200);
  assert.equal((await get(`/books/${ids.publicNoDoc}`)).status, 200);
  const created = await send('post', '/books', 'staff', { title: 'كتاب من المشرف', category: ids.category, visibility: 'online_only' });
  assert.equal(created.status, 201);
  assert.equal(created.body.visibility, 'public');
  await Book.deleteOne({ _id: created.body._id });
});

test('the online library lists online_only records that have no PDF yet, with the books that have one', async () => {
  const record = await Book.create({
    title: 'سجل بلا ملف بعد', category: ids.onlineCategory, subject: ids.onlineSubject,
    visibility: 'online_only', seedKey: 'lib:bd120000001'
  });
  try {
    assert.equal((await get('/online/books?limit=100', 'anon')).status, 401);
    assert.equal((await get('/online/books?limit=100', 'user')).status, 404);

    for (const who of ['reader', 'admin']) {
      // "All": books with a PDF and online_only records without one, never a physical book without one.
      const all = await get('/online/books?limit=100', who);
      assert.equal(all.status, 200);
      assert.ok(titles(all).includes('سجل بلا ملف بعد'), who);
      assert.ok(titles(all).includes(SECRET_TITLE), who);
      assert.ok(titles(all).includes('كتاب عام مع ملف'), who);
      assert.ok(!titles(all).includes('كتاب عام بلا ملف'), who);
      assert.ok(!titles(all).includes('كتاب قديم'), who);
      assert.equal(all.body.books.find(b => b.title === 'سجل بلا ملف بعد').hasDocument, false);
      noKeyLeak(all);

      const onlineOnly = titles(await get('/online/books?visibility=online_only&limit=100', who));
      assert.ok(onlineOnly.includes('سجل بلا ملف بعد') && onlineOnly.includes(SECRET_TITLE), who);
      assert.ok(!titles(await get('/online/books?visibility=public&limit=100', who)).includes('سجل بلا ملف بعد'), who);

      assert.equal((await get(`/online/books/${record._id}`, who)).status, 200, who);
    }

    // The section counts of the online library include it too.
    const cats = await get('/categories?scope=online', 'reader');
    const fiqh = cats.body.find(c => c._id === ids.onlineCategory);
    assert.equal(fiqh.booksCount, 2);
    assert.equal(fiqh.subjectBookCounts[ids.onlineSubject], 2);

    // The public site still leaves it out, and it has nothing to read yet.
    assert.ok(!titles(await get('/books?limit=100')).includes('سجل بلا ملف بعد'));
    assert.equal((await get(`/books/${record._id}`)).status, 404);
    assert.equal((await get(`/books/${record._id}/document`, 'reader')).status, 404);
  } finally {
    await Book.deleteOne({ _id: record._id });
  }
});

test('reader (not admin) cannot manage online books (403)', async () => {
  assert.equal((await send('post', '/online/books', 'reader', { title: 'x' })).status, 403);
  assert.equal((await send('delete', `/online/books/${ids.onlineOnly}`, 'reader')).status, 403);
});

describe('admin: managing online books', () => {
  let bookId;

  test('a new online book defaults to online_only and stays out of the public API', async () => {
    const res = await send('post', '/online/books', 'admin', {
      title: 'كتاب إلكتروني جديد', category: ids.onlineCategory, authors: ['مؤلف تجريبي'],
      address: { roomNumber: '5' }
    });
    assert.equal(res.status, 201);
    assert.equal(res.body.visibility, 'online_only');
    assert.equal(res.body.hasDocument, false);
    assert.equal(res.body.address?.roomNumber, undefined, 'online form must not set a shelf address');
    bookId = res.body._id;
    assert.equal((await get(`/books/${bookId}`)).status, 404);
  });

  test('upload-url validates type, name and size', async () => {
    const url = `/online/books/${bookId}/document/upload-url`;
    const bad = [
      { fileName: 'a.docx', contentType: 'application/pdf', sizeBytes: 10 },
      { fileName: 'a.pdf', contentType: 'application/msword', sizeBytes: 10 },
      { fileName: 'a.pdf', contentType: 'application/pdf', sizeBytes: 11 * 1024 * 1024 },
      { fileName: 'a.pdf', contentType: 'application/pdf', sizeBytes: 0 }
    ];
    for (const body of bad) assert.equal((await send('post', url, 'admin', body)).status, 400, JSON.stringify(body));
    assert.equal((await send('post', `/online/books/${RANDOM_ID}/document/upload-url`, 'admin',
      { fileName: 'a.pdf', contentType: 'application/pdf', sizeBytes: 10 })).status, 404);
  });

  test('upload: complete checks the key, the size and the PDF signature, and replaces the old file', async () => {
    const ask = () => send('post', `/online/books/${bookId}/document/upload-url`, 'admin',
      { fileName: 'كتاب.pdf', contentType: 'application/pdf', sizeBytes: 1000 });
    const complete = (key, extra = {}) => send('post', `/online/books/${bookId}/document/complete`, 'admin', { key, fileName: 'كتاب.pdf', ...extra });

    const first = await ask();
    assert.equal(first.status, 200);
    assert.match(first.body.key, new RegExp(`^books/${bookId}/[0-9a-f-]{36}\\.pdf$`));
    assert.equal(first.body.headers['Content-Type'], 'application/pdf');

    // A key that belongs to another book, or no upload at all
    assert.equal((await complete(`books/${ids.onlineOnly}/00000000-0000-0000-0000-000000000000.pdf`)).status, 400);
    assert.equal((await complete('books/secret/b.pdf')).status, 400);
    assert.equal((await complete(first.body.key)).status, 400, 'nothing uploaded yet');

    // Not a PDF: rejected and deleted from B2
    objects.set(first.body.key, Buffer.from('PK\u0003\u0004 a zip file'));
    assert.equal((await complete(first.body.key)).status, 400);
    assert.ok(removed.includes(first.body.key));

    // A real PDF
    const second = await ask();
    objects.set(second.body.key, Buffer.from('%PDF-1.7 ...'));
    const done = await complete(second.body.key);
    assert.equal(done.status, 200);
    assert.equal(done.body.hasDocument, true);
    assert.equal(done.body.documents[0].fileName, 'كتاب.pdf');
    assert.equal(done.body.documents[0].key, undefined);
    assert.equal((await Book.findById(bookId).lean()).documents[0].key, second.body.key);

    // The same completion again (a retried request) attaches it once
    assert.equal((await complete(second.body.key)).body.documentCount, 1);

    // Another upload becomes the next volume
    const third = await ask();
    objects.set(third.body.key, Buffer.from('%PDF-1.4 ...'));
    const appended = await complete(third.body.key, { label: '  الجزء\nالثاني ' });
    assert.equal(appended.status, 200);
    assert.equal(appended.body.documentCount, 2);
    assert.equal(appended.body.documents[1].label, 'الجزء الثاني');
    assert.ok(!removed.includes(second.body.key));

    // replace=<n> swaps that volume, keeps its label unless a new one is sent, and deletes the old file
    const fourth = await ask();
    objects.set(fourth.body.key, Buffer.from('%PDF-1.5 ...'));
    for (const replace of [0, 3, 'x']) {
      assert.equal((await complete(fourth.body.key, { replace })).status, 400, `replace=${replace}`);
    }
    objects.set(fourth.body.key, Buffer.from('%PDF-1.5 ...'));
    const replaced = await complete(fourth.body.key, { replace: 2 });
    assert.equal(replaced.status, 200);
    assert.equal(replaced.body.documentCount, 2);
    assert.equal(replaced.body.documents[1].label, 'الجزء الثاني');
    const keys = (await Book.findById(bookId).lean()).documents.map(d => d.key);
    assert.deepEqual(keys, [second.body.key, fourth.body.key]);
    assert.ok(removed.includes(third.body.key));
  });

  test('volumes: reorder and relabel (every volume exactly once), then remove one', async () => {
    const url = `/online/books/${bookId}/documents`;
    const before = (await Book.findById(bookId).lean()).documents.map(d => d.key);
    for (const volumes of [[], [{ from: 1 }], [{ from: 1 }, { from: 1 }], [{ from: 1 }, { from: 3 }], 'x',
      [{ from: 1, key: 'books/secret/b.pdf' }, { from: 2 }].slice(0, 1)]) {
      assert.equal((await send('put', url, 'admin', { volumes })).status, 400, JSON.stringify(volumes));
    }
    const res = await send('put', url, 'admin', { volumes: [{ from: 2, label: 'المقدمة' }, { from: 1, key: 'books/secret/b.pdf' }] });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.documents.map(d => d.label), ['المقدمة', '']);
    assert.deepEqual((await Book.findById(bookId).lean()).documents.map(d => d.key), [before[1], before[0]], 'a key from the client is ignored');
    noKeyLeak(res);

    assert.equal((await send('delete', `/online/books/${bookId}/documents/3`, 'admin')).status, 404);
    const del = await send('delete', `/online/books/${bookId}/documents/1`, 'admin');
    assert.equal(del.status, 200);
    assert.equal(del.body.documentCount, 1);
    await new Promise(r => setImmediate(r));
    assert.ok(removed.includes(before[1]));
    assert.deepEqual((await Book.findById(bookId).lean()).documents.map(d => d.key), [before[0]]);
  });

  test('D6: online books use the online tree, catalogue books the catalogue tree', async () => {
    // An id from the other tree is refused, on create and on update, from either form
    assert.equal((await send('post', '/online/books', 'admin', { title: 'x', category: ids.category })).status, 400);
    assert.equal((await send('post', '/online/books', 'admin', { title: 'x', category: ids.onlineCategory, subject: ids.catalogueSubject })).status, 400);
    assert.equal((await send('put', `/online/books/${bookId}`, 'admin', { category: ids.category })).status, 400);
    assert.equal((await send('put', `/books/${bookId}`, 'admin', { subject: ids.catalogueSubject })).status, 400);
    assert.equal((await send('post', '/books', 'admin', { title: 'y', category: ids.onlineCategory })).status, 400);
    assert.equal((await send('put', `/online/books/${bookId}`, 'admin', { subject: ids.onlineSubject })).status, 200);

    // A typed name finds or creates the category in the book's own tree, never the other one
    const created = await send('post', '/online/books', 'admin', { title: 'z', category: 'الفقه', subject: 'موضوع رقمي جديد' });
    assert.equal(created.status, 201);
    assert.equal(created.body.category._id, ids.onlineCategory);
    assert.equal((await Subject.findById(created.body.subject._id).lean()).scope, 'online');
    const catalogueBook = await send('post', '/books', 'admin', { title: 'w', category: 'الفقه' });
    assert.equal(catalogueBook.body.category._id, ids.category);
    await Book.deleteMany({ _id: { $in: [created.body._id, catalogueBook.body._id] } });

    // POST /categories and /subjects: scope only at creation; same title, separate records
    const cat = await send('post', '/categories', 'admin', { title: 'الفقه', scope: 'online' });
    assert.equal(cat.body._id, ids.onlineCategory);
    const newCat = await send('post', '/categories', 'admin', { title: 'تصنيف رقمي', scope: 'online' });
    assert.equal(newCat.body.scope, 'online');
    const sub = await send('post', '/subjects', 'admin', { title: 'فقه شافعي' });
    assert.equal(sub.body._id, ids.catalogueSubject);

    // A category only lists subjects of its own tree
    const put = (id, subjects) => send('put', `/categories/${id}`, 'admin', { title: 'الفقه', subjects });
    assert.equal((await put(ids.category, [{ _id: ids.onlineSubject, title: 'فقه شافعي' }])).status, 400);
    assert.equal((await put(ids.onlineCategory, [ids.catalogueSubject])).status, 400);
    assert.equal((await put(ids.onlineCategory, [{ _id: ids.onlineSubject, title: 'فقه شافعي' }])).status, 200);
    const unchanged = await send('put', `/categories/${ids.onlineCategory}`, 'admin', { title: 'الفقه', scope: 'catalogue' });
    assert.equal(unchanged.body.scope, 'online', 'scope never changes after creation');

    // Bulk updates work on the catalogue only
    const bulk = await send('post', '/books/bulk-update-subjects', 'admin',
      { shelfNumber: '1', bookNumberFrom: 1, bookNumberTo: 2, subjectId: ids.onlineSubject });
    assert.ok(bulk.status >= 400, `bulk update with an online subject: ${bulk.status}`);
  });

  test('the existing edit endpoint cannot overwrite or wipe the documents', async () => {
    const before = (await Book.findById(bookId).lean()).documents.map(d => d.key);
    const res = await send('put', `/books/${bookId}`, 'admin', {
      title: 'كتاب إلكتروني جديد', document: { fileName: 'x.pdf' }, documents: [], documentCount: 0, hasDocument: false
    });
    assert.equal(res.status, 200);
    assert.deepEqual((await Book.findById(bookId).lean()).documents.map(d => d.key), before);
    assert.equal((await send('put', `/books/${bookId}`, 'admin', { visibility: 'secret' })).status, 400);
  });

  test('switching visibility moves the book between the online library and the public site', async () => {
    let res = await send('put', `/online/books/${bookId}`, 'admin', { visibility: 'public' });
    assert.equal(res.status, 200);
    assert.equal(res.body.visibility, 'public');
    assert.equal((await get(`/books/${bookId}`)).status, 200);
    assert.equal((await get(`/books/${bookId}/document`)).status, 200);

    res = await send('put', `/online/books/${bookId}`, 'admin', { visibility: 'online_only' });
    assert.equal(res.body.visibility, 'online_only');
    assert.equal((await get(`/books/${bookId}`)).status, 404);
    assert.equal((await get(`/books/${bookId}/document`)).status, 404);
  });

  test('exports never include online_only books', async () => {
    const res = await request(app).post('/books/export').set(auth('admin')).buffer(true)
      .parse((r, cb) => { const chunks = []; r.on('data', c => chunks.push(c)); r.on('end', () => cb(null, Buffer.concat(chunks))); });
    assert.equal(res.status, 200);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(res.body);
    const cells = [];
    wb.worksheets[0].eachRow(row => cells.push(String(row.getCell(1).value)));
    assert.ok(cells.includes('كتاب عام مع ملف'));
    assert.ok(!cells.includes(SECRET_TITLE));
    assert.ok(!cells.includes('كتاب إلكتروني جديد'));

    const loc = await request(app).post('/books/export-locations').set(auth('admin')).send({ roomNumber: '99' });
    assert.equal(loc.status, 200);
  });

  test('deleting a book deletes every volume in B2', async () => {
    await Book.updateOne({ _id: bookId }, { $push: { documents: { key: `books/${bookId}/extra.pdf`, fileName: 'x.pdf' } } });
    const keys = (await Book.findById(bookId).lean()).documents.map(d => d.key);
    assert.equal(keys.length, 2);
    assert.equal((await send('delete', `/online/books/${bookId}`, 'admin')).status, 200);
    await new Promise(r => setImmediate(r));
    for (const key of keys) assert.ok(removed.includes(key), key);
    assert.equal(await Book.exists({ _id: bookId }), null);
  });

  test('seedKey: unique, never set by the API, never returned', async () => {
    await Book.syncIndexes();
    const seeded = await Book.create({ title: 'كتاب مزروع', category: ids.onlineCategory, visibility: 'online_only', seedKey: 'lib:b0000000001' });
    await assert.rejects(Book.create({ title: 'نسخة', category: ids.onlineCategory, seedKey: 'lib:b0000000001' }), /E11000/);
    // Books without a seedKey don't collide (sparse).
    await Book.create({ title: 'بلا مفتاح 1', category: ids.category });
    await Book.create({ title: 'بلا مفتاح 2', category: ids.category });

    const res = await send('put', `/online/books/${seeded._id}`, 'admin', { title: 'كتاب مزروع', seedKey: 'lib:other' });
    assert.equal(res.status, 200);
    assert.equal(res.body.seedKey, undefined);
    await send('put', `/books/${seeded._id}`, 'admin', { seedKey: 'lib:other' });
    assert.equal((await Book.findById(seeded._id).lean()).seedKey, 'lib:b0000000001');
    const created = await send('post', '/online/books', 'admin', { title: 'جديد', category: ids.onlineCategory, seedKey: 'lib:x' });
    assert.equal((await Book.findById(created.body._id).lean()).seedKey, undefined);
    await Book.deleteMany({ title: { $in: ['كتاب مزروع', 'بلا مفتاح 1', 'بلا مفتاح 2', 'جديد'] } });
  });

  test('backfillDocuments moves an old single `document` into volume 1, once', async () => {
    const { insertedId } = await Book.collection.insertOne({
      title: 'كتاب قديم بملف', category: new mongoose.Types.ObjectId(ids.category),
      document: { key: 'books/old/x.pdf', fileName: 'x.pdf', sizeBytes: 5 }
    });
    assert.equal(await Book.backfillDocuments(), 1);
    assert.equal(await Book.backfillDocuments(), 0);
    const raw = await Book.collection.findOne({ _id: insertedId });
    assert.equal(raw.document, undefined);
    assert.deepEqual(raw.documents.map(d => d.key), ['books/old/x.pdf']);
    await Book.collection.deleteOne({ _id: insertedId });
  });
});

describe('superadmin: users dashboard', () => {
  test('only the superadmin can open it (admins and users get 403); passwords are never returned', async () => {
    for (const who of ['admin', 'staff', 'reader', 'user']) {
      assert.equal((await get('/users', who)).status, 403, who);
      assert.equal((await send('put', `/users/${ids.user}/permissions`, who, { permissions: ['online_library'] })).status, 403, who);
      assert.equal((await send('put', `/users/${ids.user}/role`, who, { role: 'admin' })).status, 403, who);
    }
    assert.equal((await get('/users')).status, 401);
    const res = await get('/users?search=pla', 'super');
    assert.equal(res.status, 200);
    assert.equal(res.body.total, 1);
    assert.equal(res.body.users[0].password, undefined);
  });

  test('summary counts and the access filter', async () => {
    const res = await get('/users?limit=100', 'super');
    assert.deepEqual(res.body.summary, { users: 5, admins: 2, superadmins: 1, withOnlineAccess: 3 });
    // superadmins first, then admins, then users
    assert.deepEqual(res.body.users.map(u => u.role), ['superadmin', 'admin', 'admin', 'user', 'user']);

    const withAccess = await get('/users?access=with', 'super');
    assert.deepEqual(withAccess.body.users.map(u => u.username).sort(), ['admin', 'reader', 'super']);
    const without = await get('/users?access=without', 'super');
    assert.deepEqual(without.body.users.map(u => u.username).sort(), ['plain', 'staff']);
    assert.equal(without.body.summary.users, 5, 'summary ignores the filter');
    const admins = await get('/users?role=admin', 'super');
    assert.deepEqual(admins.body.users.map(u => u.username).sort(), ['admin', 'staff']);
  });

  test('granting and revoking online_library takes effect immediately', async () => {
    assert.equal((await send('put', `/users/${ids.user}/permissions`, 'super', { permissions: ['superuser'] })).status, 400);

    const grant = await send('put', `/users/${ids.user}/permissions`, 'super', { permissions: ['online_library'] });
    assert.equal(grant.status, 200);
    assert.deepEqual(grant.body.permissions, ['online_library']);
    assert.equal((await get('/online/books', 'user')).status, 200);
    assert.equal((await get(`/books/${ids.onlineOnly}/document`, 'user')).status, 200);

    await send('put', `/users/${ids.user}/permissions`, 'super', { permissions: [] });
    assert.equal((await get('/online/books', 'user')).status, 404);
    assert.equal((await get(`/books/${ids.onlineOnly}/document`, 'user')).status, 404);
  });

  test('promoting and demoting admins', async () => {
    const promote = await send('put', `/users/${ids.user}/role`, 'super', { role: 'admin' });
    assert.equal(promote.status, 200);
    assert.equal(promote.body.role, 'admin');
    assert.equal(promote.body.password, undefined);
    // Takes effect on the next request (the role is read from the database, not the token).
    assert.equal((await send('post', '/books/export', 'user')).status, 200);
    // A new admin still has no online library until it is granted.
    assert.equal((await get('/online/books', 'user')).status, 404);

    const demote = await send('put', `/users/${ids.user}/role`, 'super', { role: 'user' });
    assert.equal(demote.body.role, 'user');
    assert.equal((await send('post', '/books/export', 'user')).status, 403);
  });

  test('no one becomes superadmin through the API, and superadmins cannot be demoted here', async () => {
    assert.equal((await send('put', `/users/${ids.user}/role`, 'super', { role: 'superadmin' })).status, 400);
    assert.equal((await send('put', `/users/${ids.super}/role`, 'super', { role: 'user' })).status, 400, 'own role');
    assert.equal((await send('put', `/users/${RANDOM_ID}/role`, 'super', { role: 'admin' })).status, 404);
    assert.equal((await send('put', '/users/garbage/role', 'super', { role: 'admin' })).status, 404);

    const other = await User.create({ email: 'super2@test.local', username: 'super2', password: 'pw-super-2', role: 'superadmin' });
    assert.equal((await send('put', `/users/${other._id}/role`, 'super', { role: 'user' })).status, 400);
    await User.deleteOne({ _id: other._id });

    // The legacy create endpoint is superadmin-only and never creates a superadmin.
    const body = { email: 'new@test.local', username: 'newbie', password: 'pw-new-123', role: 'superadmin' };
    assert.equal((await send('post', '/users/create', 'admin', body)).status, 403);
    const created = await send('post', '/users/create', 'super', body);
    assert.ok([200, 201].includes(created.status), String(created.status));
    assert.equal((await User.findOne({ username: 'newbie' }).lean()).role, 'user');
    await User.deleteOne({ username: 'newbie' });
  });

  test('login returns the permissions', async () => {
    const res = await request(app).post('/auth/login').send({ email: 'reader@test.local', password: 'pw-reader-1' });
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.user.permissions, ['online_library']);
  });
});
