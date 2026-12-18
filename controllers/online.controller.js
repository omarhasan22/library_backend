// The online library: books with a PDF in Backblaze B2.
//
// Access rules (enforced here and by the route middleware, never only by the frontend):
//   - public book with a document: anyone can open its PDF (GET /books/:id/document), no login.
//   - online_only book: only admins and users with the 'online_library' permission. Everyone else
//     gets 404, exactly as for a book that does not exist.
//   - managing online books and uploading PDFs: admins only.
const crypto = require('crypto');
const mongoose = require('mongoose');
const Book = require('../models/book.model');
const { BookService } = require('../services/book.service');
const storage = require('../services/storage.service');
const { hasOnlineAccess, isAdminRole } = require('../middlewares/authenticate');

const NOT_FOUND = { error: 'Not found' };
const STORAGE_OFF = { error: 'Document storage is not configured' };

// Book fields the online form may set (no shelf address; the document is set by the upload flow).
const ONLINE_BOOK_FIELDS = [
  'title', 'authors', 'commentators', 'editors', 'caretakers', 'muhashis', 'category', 'subject',
  'publishers', 'publicationYear', 'editionNumber', 'numberOfVolumes', 'pageCount', 'notes', 'visibility'
];

function pickOnlineFields(body = {}) {
  const out = {};
  for (const key of ONLINE_BOOK_FIELDS) {
    if (Object.hasOwn(body, key)) out[key] = body[key];
  }
  return out;
}

// "كتاب.pdf" stays as typed; paths, control characters and quotes are dropped.
function cleanFileName(name) {
  const base = String(name || '').split(/[\\/]/).pop().replace(/[\u0000-\u001f\u007f"]/g, '').trim();
  return base.slice(0, 200);
}

const isPdfName = (name) => /\.pdf$/i.test(name);
const keyPattern = (bookId) => new RegExp(`^books/${bookId}/[0-9a-f-]{36}\\.pdf$`);

// More volumes than any real book has; stops a runaway client from growing a book without bound.
const MAX_VOLUMES = 1000;

// A volume label as typed ("الجزء الأول", "المقدمة"); empty means the reader shows "الجزء n".
function cleanLabel(label) {
  return String(label ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 120);
}

// A 1-based volume number from the client, or null.
function volumeNumber(value) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1 ? n : null;
}

const bookDocuments = (id) => Book.findById(id).select('documents').lean();

class OnlineController {
  // GET /books/:id/document?v=<n> (optional login) -> { url, expiresAt, volume, volumeCount }: a
  // short-lived signed URL for volume n (1-based, default 1).
  async getDocumentUrl(req, res) {
    try {
      const book = await BookService.getBookDocumentInfo(req.params.id);
      const docs = ((book && book.documents) || []).filter(d => d && d.key);
      if (!docs.length) return res.status(404).json(NOT_FOUND);
      if (book.visibility === 'online_only' && !hasOnlineAccess(req.user)) {
        return res.status(404).json(NOT_FOUND);
      }
      const volume = req.query.v === undefined ? 1 : volumeNumber(req.query.v);
      if (!volume || volume > docs.length) return res.status(404).json(NOT_FOUND);
      if (!storage.isConfigured()) return res.status(503).json(STORAGE_OFF);

      const doc = docs[volume - 1];
      const signed = await storage.presignDownload(doc.key, doc.fileName || `${book.title}.pdf`);
      res.set('Cache-Control', 'no-store');
      return res.status(200).json({ ...signed, volume, volumeCount: docs.length });
    } catch (err) {
      console.error('getDocumentUrl error:', err);
      return res.status(500).json({ error: 'Failed to open the document' });
    }
  }

  // GET /online/books: every book with a document (public and online_only). Same parameters as
  // GET /books, plus visibility=public|online_only, and for admins documents=missing: the online_only
  // records that have no PDF yet (D12), so their titles can be checked before the PDFs arrive.
  async listBooks(req, res) {
    try {
      const page = parseInt(req.query.page, 10) || 1;
      const limit = Math.min(100, parseInt(req.query.limit, 10) || 24);
      const sortDirection = req.query.sortDirection === 'desc' ? 'desc' : 'asc';
      const sort = req.query.sort === 'recent' ? 'recent' : '';
      const visibility = ['public', 'online_only'].includes(req.query.visibility) ? req.query.visibility : '';
      const documents = req.query.documents === 'missing' ? 'missing' : '';
      if (documents && !isAdminRole(req.user)) return res.status(403).json({ error: 'Admin access required' });

      const result = await BookService.getAllBooks(
        String(req.query.query || ''), String(req.query.searchTerm || ''), page, limit, sortDirection, sort,
        { scope: 'online', visibility, documents }
      );
      return res.status(200).json(result);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // GET /online/books/:id: any book, whatever its visibility (the route already checked access).
  async getBook(req, res) {
    try {
      const book = await BookService.getBookById(req.params.id, { includeOnlineOnly: true });
      if (!book) return res.status(404).json(NOT_FOUND);
      return res.status(200).json(book);
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // POST /online/books (admin): new books from the online library are online_only unless chosen otherwise.
  async createBook(req, res) {
    try {
      const data = pickOnlineFields(req.body);
      if (!data.title || !String(data.title).trim()) return res.status(400).json({ error: 'Title is required' });
      data.visibility = data.visibility || 'online_only';
      if (!['public', 'online_only'].includes(data.visibility)) {
        return res.status(400).json({ error: 'Invalid visibility' });
      }
      // Its category/subject come from the online library's own tree (D6).
      const book = await BookService.createBook(data, { taxonomyScope: 'online' });
      return res.status(201).json(book);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  // PUT /online/books/:id (admin): metadata and/or visibility (the public <-> online_only switch).
  async updateBook(req, res) {
    try {
      const data = pickOnlineFields(req.body);
      if (Object.hasOwn(data, 'title') && !String(data.title || '').trim()) {
        return res.status(400).json({ error: 'Title is required' });
      }
      const book = await BookService.updateBook(req.params.id, data);
      if (!book) return res.status(404).json(NOT_FOUND);
      return res.status(200).json(book);
    } catch (err) {
      return res.status(400).json({ error: err.message });
    }
  }

  // DELETE /online/books/:id (admin): the book and its files in B2.
  async deleteBook(req, res) {
    try {
      const book = await BookService.deleteBook(req.params.id);
      if (!book) return res.status(404).json(NOT_FOUND);
      return res.status(200).json({ message: 'Book deleted successfully' });
    } catch (err) {
      return res.status(500).json({ error: err.message });
    }
  }

  // POST /online/books/:id/document/upload-url (admin) { fileName, contentType, sizeBytes }
  // -> { uploadUrl, key, headers, expiresIn, maxBytes }. The browser PUTs the file straight to B2.
  async createUploadUrl(req, res) {
    try {
      const { id } = req.params;
      const fileName = cleanFileName(req.body?.fileName);
      const contentType = String(req.body?.contentType || '').toLowerCase();
      const sizeBytes = Number(req.body?.sizeBytes);
      const maxBytes = storage.maxPdfBytes();

      if (!fileName || !isPdfName(fileName) || contentType !== 'application/pdf') {
        return res.status(400).json({ error: 'Only PDF files can be uploaded' });
      }
      if (!Number.isFinite(sizeBytes) || sizeBytes <= 0) {
        return res.status(400).json({ error: 'File size is required' });
      }
      if (sizeBytes > maxBytes) {
        return res.status(400).json({ error: `File is too large (max ${Math.round(maxBytes / 1048576)} MB)`, maxBytes });
      }
      if (!mongoose.Types.ObjectId.isValid(id) || !(await Book.exists({ _id: id }))) {
        return res.status(404).json(NOT_FOUND);
      }
      if (!storage.isConfigured()) return res.status(503).json(STORAGE_OFF);

      const key = `books/${id}/${crypto.randomUUID()}.pdf`;
      const signed = await storage.presignUpload(key, sizeBytes);
      return res.status(200).json({
        uploadUrl: signed.url, key, headers: signed.headers, expiresIn: signed.expiresIn, maxBytes
      });
    } catch (err) {
      console.error('createUploadUrl error:', err);
      return res.status(500).json({ error: 'Failed to prepare the upload' });
    }
  }

  // POST /online/books/:id/document/complete (admin) { key, fileName, label?, replace? }: checks the
  // uploaded object in B2 (exists, within the size limit, really a PDF), then attaches it to the book as a
  // new last volume, or with replace=<n> in place of volume n (whose old file is deleted).
  async completeUpload(req, res) {
    try {
      const { id } = req.params;
      const key = String(req.body?.key || '');
      const fileName = cleanFileName(req.body?.fileName) || 'book.pdf';
      const label = cleanLabel(req.body?.label);
      const replace = req.body?.replace === undefined || req.body?.replace === null ? null : volumeNumber(req.body.replace);

      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json(NOT_FOUND);
      // Only a key issued for this book: an admin can't attach another book's file (or any other object).
      if (!keyPattern(id).test(key)) return res.status(400).json({ error: 'Invalid upload key' });
      if (req.body?.replace !== undefined && req.body?.replace !== null && !replace) {
        return res.status(400).json({ error: 'Invalid volume number' });
      }
      const current = await bookDocuments(id);
      if (!current) return res.status(404).json(NOT_FOUND);
      const docs = current.documents || [];
      // The same completion sent twice (a retried request) attaches the file once.
      if (docs.some(d => d.key === key)) {
        return res.status(200).json(await BookService.getBookById(id, { includeOnlineOnly: true }));
      }
      if (replace && replace > docs.length) return res.status(400).json({ error: 'Invalid volume number' });
      if (!replace && docs.length >= MAX_VOLUMES) return res.status(400).json({ error: `Too many volumes (max ${MAX_VOLUMES})` });
      if (!storage.isConfigured()) return res.status(503).json(STORAGE_OFF);

      const head = await storage.head(key);
      if (!head) return res.status(400).json({ error: 'The uploaded file was not found in storage' });

      const reject = async (message, status = 400) => {
        await storage.remove(key).catch(err => console.error(`Failed to delete rejected upload ${key}:`, err));
        return res.status(status).json({ error: message });
      };
      if (head.size > storage.maxPdfBytes()) return reject('File is too large');
      if (head.size < 5) return reject('The file is not a valid PDF');
      const prefix = await storage.readPrefix(key, 5);
      if (prefix.toString('latin1') !== '%PDF-') return reject('The file is not a valid PDF');

      const entry = { key, fileName, sizeBytes: head.size, uploadedAt: new Date() };
      let result;
      let oldKey = null;
      if (replace) {
        // Swap exactly the file that was volume n when we read it; a concurrent change makes this miss.
        const old = docs[replace - 1];
        oldKey = old.key;
        entry.label = Object.hasOwn(req.body, 'label') ? label : (old.label || '');
        result = await Book.updateOne({ _id: id, 'documents.key': oldKey }, { $set: { 'documents.$': entry } });
      } else {
        entry.label = label;
        // $push: two uploads finishing together both land, in completion order.
        result = await Book.updateOne({ _id: id, 'documents.key': { $ne: key } }, { $push: { documents: entry } });
      }
      if (!result.matchedCount) {
        if (!(await Book.exists({ _id: id }))) return reject('Not found', 404); // deleted while uploading
        return reject('The volumes changed while uploading; reload and try again', 409);
      }
      if (oldKey) {
        storage.remove(oldKey).catch(err => console.error(`Failed to delete replaced B2 object ${oldKey}:`, err));
      }

      const book = await BookService.getBookById(id, { includeOnlineOnly: true });
      return res.status(200).json(book);
    } catch (err) {
      console.error('completeUpload error:', err);
      return res.status(500).json({ error: 'Failed to attach the document' });
    }
  }

  // DELETE /online/books/:id/documents/:n (admin): removes volume n (1-based) and its file in B2.
  async removeDocument(req, res) {
    try {
      const { id } = req.params;
      const n = volumeNumber(req.params.n);
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json(NOT_FOUND);
      const current = await bookDocuments(id);
      const docs = (current && current.documents) || [];
      if (!current || !n || n > docs.length) return res.status(404).json(NOT_FOUND);

      const { key } = docs[n - 1];
      const result = await Book.updateOne({ _id: id, 'documents.key': key }, { $pull: { documents: { key } } });
      if (!result.modifiedCount) return res.status(409).json({ error: 'The volumes changed; reload and try again' });
      if (storage.isConfigured()) {
        storage.remove(key).catch(err => console.error(`Failed to delete B2 object ${key}:`, err));
      }
      return res.status(200).json(await BookService.getBookById(id, { includeOnlineOnly: true }));
    } catch (err) {
      console.error('removeDocument error:', err);
      return res.status(500).json({ error: 'Failed to remove the volume' });
    }
  }

  // PUT /online/books/:id/documents (admin) { volumes: [{ from: n, label? }] }: the new order (and
  // labels) of the current volumes. Every volume must be listed exactly once; files are never added or
  // removed here, and keys never come from the client.
  async reorderDocuments(req, res) {
    try {
      const { id } = req.params;
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json(NOT_FOUND);
      const current = await bookDocuments(id);
      if (!current) return res.status(404).json(NOT_FOUND);
      const docs = current.documents || [];
      if (!docs.length) return res.status(404).json(NOT_FOUND);

      const volumes = req.body?.volumes;
      if (!Array.isArray(volumes) || volumes.length !== docs.length) {
        return res.status(400).json({ error: 'List every volume exactly once' });
      }
      const seen = new Set();
      const next = [];
      for (const v of volumes) {
        const from = volumeNumber(v && v.from);
        if (!from || from > docs.length || seen.has(from)) {
          return res.status(400).json({ error: 'List every volume exactly once' });
        }
        seen.add(from);
        const doc = { ...docs[from - 1] };
        if (Object.hasOwn(v, 'label')) doc.label = cleanLabel(v.label);
        next.push(doc);
      }

      // Only if the volumes are still the ones we read (same keys, same count).
      const keys = docs.map(d => d.key);
      const result = await Book.updateOne(
        { _id: id, documents: { $size: keys.length }, 'documents.key': { $all: keys } },
        { $set: { documents: next } },
        { runValidators: true }
      );
      if (!result.matchedCount) return res.status(409).json({ error: 'The volumes changed; reload and try again' });
      return res.status(200).json(await BookService.getBookById(id, { includeOnlineOnly: true }));
    } catch (err) {
      console.error('reorderDocuments error:', err);
      return res.status(500).json({ error: 'Failed to save the volumes' });
    }
  }
}

module.exports = new OnlineController();
