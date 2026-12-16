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
const { hasOnlineAccess } = require('../middlewares/authenticate');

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

class OnlineController {
  // GET /books/:id/document (optional login) -> { url, expiresAt }: a short-lived signed URL.
  async getDocumentUrl(req, res) {
    try {
      const book = await BookService.getBookDocumentInfo(req.params.id);
      if (!book || !book.document || !book.document.key) return res.status(404).json(NOT_FOUND);
      if (book.visibility === 'online_only' && !hasOnlineAccess(req.user)) {
        return res.status(404).json(NOT_FOUND);
      }
      if (!storage.isConfigured()) return res.status(503).json(STORAGE_OFF);

      const signed = await storage.presignDownload(book.document.key, book.document.fileName || `${book.title}.pdf`);
      res.set('Cache-Control', 'no-store');
      return res.status(200).json(signed);
    } catch (err) {
      console.error('getDocumentUrl error:', err);
      return res.status(500).json({ error: 'Failed to open the document' });
    }
  }

  // GET /online/books: every book with a document (public and online_only). Same parameters as
  // GET /books, plus visibility=public|online_only.
  async listBooks(req, res) {
    try {
      const page = parseInt(req.query.page, 10) || 1;
      const limit = Math.min(100, parseInt(req.query.limit, 10) || 24);
      const sortDirection = req.query.sortDirection === 'desc' ? 'desc' : 'asc';
      const sort = req.query.sort === 'recent' ? 'recent' : '';
      const visibility = ['public', 'online_only'].includes(req.query.visibility) ? req.query.visibility : '';

      const result = await BookService.getAllBooks(
        String(req.query.query || ''), String(req.query.searchTerm || ''), page, limit, sortDirection, sort,
        { scope: 'online', visibility }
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
      const book = await BookService.createBook(data);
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

  // DELETE /online/books/:id (admin): the book and its file in B2.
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

  // POST /online/books/:id/document/complete (admin) { key, fileName }: checks the uploaded object in B2
  // (exists, within the size limit, really a PDF), then attaches it to the book. The replaced file is deleted.
  async completeUpload(req, res) {
    try {
      const { id } = req.params;
      const key = String(req.body?.key || '');
      const fileName = cleanFileName(req.body?.fileName) || 'book.pdf';

      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json(NOT_FOUND);
      // Only a key issued for this book: an admin can't attach another book's file (or any other object).
      if (!keyPattern(id).test(key)) return res.status(400).json({ error: 'Invalid upload key' });
      if (!(await Book.exists({ _id: id }))) return res.status(404).json(NOT_FOUND);
      if (!storage.isConfigured()) return res.status(503).json(STORAGE_OFF);

      const head = await storage.head(key);
      if (!head) return res.status(400).json({ error: 'The uploaded file was not found in storage' });

      const reject = async (message) => {
        await storage.remove(key).catch(err => console.error(`Failed to delete rejected upload ${key}:`, err));
        return res.status(400).json({ error: message });
      };
      if (head.size > storage.maxPdfBytes()) return reject('File is too large');
      if (head.size < 5) return reject('The file is not a valid PDF');
      const prefix = await storage.readPrefix(key, 5);
      if (prefix.toString('latin1') !== '%PDF-') return reject('The file is not a valid PDF');

      const previous = await Book.findByIdAndUpdate(id, {
        $set: { document: { key, fileName, sizeBytes: head.size, uploadedAt: new Date() } }
      }, { new: false }).select('document').lean();
      if (!previous) {
        // Book deleted while uploading: don't leave the file behind.
        await storage.remove(key).catch(() => {});
        return res.status(404).json(NOT_FOUND);
      }

      const oldKey = previous.document && previous.document.key;
      if (oldKey && oldKey !== key) {
        storage.remove(oldKey).catch(err => console.error(`Failed to delete replaced B2 object ${oldKey}:`, err));
      }

      const book = await BookService.getBookById(id, { includeOnlineOnly: true });
      return res.status(200).json(book);
    } catch (err) {
      console.error('completeUpload error:', err);
      return res.status(500).json({ error: 'Failed to attach the document' });
    }
  }
}

module.exports = new OnlineController();
