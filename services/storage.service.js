// Book documents (PDFs) in Backblaze B2, through B2's S3-compatible API.
//
// MongoDB keeps only the object key; the bucket is private. The browser uploads directly to B2 with a
// short-lived signed PUT URL and reads through a short-lived signed GET URL, so files never pass
// through Express or touch the server's (ephemeral) disk.
//
// Settings (see .env.example): B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET, B2_ENDPOINT, B2_REGION.
const {
  S3Client, PutObjectCommand, GetObjectCommand, HeadObjectCommand, DeleteObjectCommand
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');

const UPLOAD_URL_TTL_SECONDS = 15 * 60;

function documentUrlTtl() {
  const n = parseInt(process.env.DOCUMENT_URL_TTL_SECONDS, 10);
  return Number.isFinite(n) && n >= 60 && n <= 24 * 3600 ? n : 600;
}

function maxPdfBytes() {
  const mb = parseInt(process.env.PDF_MAX_MB, 10);
  return (Number.isFinite(mb) && mb > 0 ? mb : 1024) * 1024 * 1024;
}

let client = null;
function getClient() {
  if (!client) {
    let endpoint = process.env.B2_ENDPOINT.trim();
    if (!/^https?:\/\//i.test(endpoint)) endpoint = `https://${endpoint}`;
    client = new S3Client({
      endpoint,
      region: process.env.B2_REGION,
      credentials: {
        accessKeyId: process.env.B2_KEY_ID,
        secretAccessKey: process.env.B2_APPLICATION_KEY
      },
      // B2 does not accept the flexible-checksum headers newer SDK versions add by default
      // (they would also have to be sent by the browser on a presigned PUT).
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED'
    });
  }
  return client;
}

const bucket = () => process.env.B2_BUCKET;

// RFC 5987 ext-value: encodeURIComponent leaves ' ( ) * ! unescaped, but they are not attr-chars, and
// B2 rejects the signed URL (400 "invalid b2-content-disposition") for a name like "كتاب (1).pdf".
const encodeExtValue = (s) => encodeURIComponent(s)
  .replace(/['()*!]/g, ch => '%' + ch.charCodeAt(0).toString(16).toUpperCase());

// RFC 6266 filename for Content-Disposition: ASCII fallback plus the UTF-8 (Arabic) name.
function contentDisposition(fileName) {
  const name = String(fileName || 'book.pdf').replace(/[\r\n"\\]/g, '');
  const ascii = name.replace(/[^\x20-\x7e]/g, '_') || 'book.pdf';
  return `inline; filename="${ascii}"; filename*=UTF-8''${encodeExtValue(name)}`;
}

const storage = {
  isConfigured() {
    return ['B2_KEY_ID', 'B2_APPLICATION_KEY', 'B2_BUCKET', 'B2_ENDPOINT', 'B2_REGION']
      .every(k => String(process.env[k] || '').trim());
  },

  maxPdfBytes,
  documentUrlTtl,

  // Signed PUT for one PDF of exactly `sizeBytes` bytes. Content-Type and Content-Length are part of
  // the signature, so B2 refuses the upload if the browser sends another type or a different size
  // (the browser sets Content-Length itself from the file).
  async presignUpload(key, sizeBytes) {
    const command = new PutObjectCommand({
      Bucket: bucket(), Key: key, ContentType: 'application/pdf', ContentLength: sizeBytes
    });
    const url = await getSignedUrl(getClient(), command, {
      expiresIn: UPLOAD_URL_TTL_SECONDS,
      signableHeaders: new Set(['content-type', 'content-length'])
    });
    return { url, headers: { 'Content-Type': 'application/pdf' }, expiresIn: UPLOAD_URL_TTL_SECONDS };
  },

  // Signed GET that opens the PDF in the browser (inline) instead of downloading it.
  async presignDownload(key, fileName) {
    const expiresIn = documentUrlTtl();
    const command = new GetObjectCommand({
      Bucket: bucket(),
      Key: key,
      ResponseContentType: 'application/pdf',
      ResponseContentDisposition: contentDisposition(fileName)
    });
    const url = await getSignedUrl(getClient(), command, { expiresIn });
    return { url, expiresAt: new Date(Date.now() + expiresIn * 1000).toISOString() };
  },

  // { size, contentType } or null when the object does not exist.
  async head(key) {
    try {
      const res = await getClient().send(new HeadObjectCommand({ Bucket: bucket(), Key: key }));
      return { size: Number(res.ContentLength) || 0, contentType: res.ContentType || '' };
    } catch (err) {
      if (err?.$metadata?.httpStatusCode === 404 || err?.name === 'NotFound') return null;
      throw err;
    }
  },

  // The first `length` bytes of the object (to check the PDF signature).
  async readPrefix(key, length) {
    const res = await getClient().send(new GetObjectCommand({
      Bucket: bucket(), Key: key, Range: `bytes=0-${length - 1}`
    }));
    const bytes = await res.Body.transformToByteArray();
    return Buffer.from(bytes);
  },

  async remove(key) {
    await getClient().send(new DeleteObjectCommand({ Bucket: bucket(), Key: key }));
  }
};

module.exports = storage;
