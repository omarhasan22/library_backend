// The real B2 presigner, offline: signing is local, so dummy keys are enough to check the URLs.
const { test } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  B2_KEY_ID: 'dummyKeyId',
  B2_APPLICATION_KEY: 'dummyApplicationKey',
  B2_BUCKET: 'library-books',
  B2_ENDPOINT: 's3.eu-central-003.backblazeb2.com',
  B2_REGION: 'eu-central-003',
  DOCUMENT_URL_TTL_SECONDS: '600'
});
const storage = require('../services/storage.service');

test('isConfigured needs every B2 variable', () => {
  assert.equal(storage.isConfigured(), true);
  const saved = process.env.B2_BUCKET;
  delete process.env.B2_BUCKET;
  assert.equal(storage.isConfigured(), false);
  process.env.B2_BUCKET = saved;
});

test('download URL: signed, 10 minutes, opens inline as a PDF with the Arabic file name', async () => {
  const { url, expiresAt } = await storage.presignDownload('books/abc/x.pdf', 'كتاب "الفقه".pdf');
  const u = new URL(url);
  assert.equal(u.host, 'library-books.s3.eu-central-003.backblazeb2.com');
  assert.equal(u.pathname, '/books/abc/x.pdf');
  assert.equal(u.searchParams.get('X-Amz-Expires'), '600');
  assert.ok(u.searchParams.get('X-Amz-Signature'));
  assert.equal(u.searchParams.get('response-content-type'), 'application/pdf');
  const disposition = u.searchParams.get('response-content-disposition');
  assert.match(disposition, /^inline; filename="[^"]*"; filename\*=UTF-8''/);
  assert.ok(disposition.endsWith(encodeURIComponent('كتاب الفقه.pdf')), disposition);
  assert.ok(!url.includes('x-amz-checksum') && !url.includes('x-amz-sdk-checksum'), 'no checksum params (B2)');
  assert.ok(Math.abs(new Date(expiresAt) - Date.now() - 600e3) < 5000);
});

test('download URL: parentheses, quotes and * in the file name are percent-encoded (B2 rejects them raw)', async () => {
  const { url } = await storage.presignDownload('books/abc/x.pdf', "كتاب (1) it's *new*!.pdf");
  const disposition = new URL(url).searchParams.get('response-content-disposition');
  const ext = disposition.split("filename*=UTF-8''")[1];
  assert.ok(ext, disposition);
  assert.match(ext, /^[A-Za-z0-9%\-._~]+$/, `only attr-chars and %XX in the encoded name: ${ext}`);
  assert.equal(decodeURIComponent(ext), "كتاب (1) it's *new*!.pdf");
});

test('upload URL: signed PUT bound to application/pdf and the exact size, without checksum headers', async () => {
  const { url, headers } = await storage.presignUpload('books/abc/y.pdf', 12345);
  const u = new URL(url);
  assert.equal(u.pathname, '/books/abc/y.pdf');
  assert.equal(u.searchParams.get('X-Amz-SignedHeaders'), 'content-length;content-type;host');
  assert.ok(!/checksum/i.test(url), url);
  assert.deepEqual(headers, { 'Content-Type': 'application/pdf' });
});
