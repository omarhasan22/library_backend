const express = require('express');
const router = express.Router();
const rateLimit = require('express-rate-limit');
const User = require('../models/users.model');

const registrationCtrl = require('../controllers/registration.controller');
const loginCtrl = require('../controllers/login.controller');
const refreshCtrl = require('../controllers/refresh.controller');
const {
  isAuthenticate, optionalAuthenticate, requireAdmin, requireSuperadmin, requirePermission, hasOnlineAccess
} = require('../middlewares/authenticate');

const bookController = require('../controllers/book.controller');
const BorrowController = require('../controllers/borrow.controller');
const AuthorController = require('../controllers/author.controller');
const PublisherController = require('../controllers/publisher.controller');
const CategoryController = require('../controllers/category.controller');
const SubjectController = require('../controllers/subject.controller');
const DisplayController = require('../controllers/display.controller');
const displayUpload = require('../middlewares/display-upload');
const OnlineController = require('../controllers/online.controller');
const UsersController = require('../controllers/users.controller');

// Shorthand for routes that change data or expose other users' data.
const admin = [isAuthenticate, requireAdmin];
// The online library (online_only books): superadmins, and admins/users granted 'online_library'.
// Anyone else gets 404.
const online = [isAuthenticate, requirePermission('online_library')];
// Managing online books: online library access (404 without it) and an admin role (403 without it).
const onlineAdmin = [...online, requireAdmin];
// Managing users: superadmins only.
const superadmin = [isAuthenticate, requireSuperadmin];

// ?scope=online asks for the online library's own categories/subjects (D6): online library users
// only; anyone else gets 404, as for the rest of the online library. The token is only looked at for
// that scope, so the public lists behave exactly as before for every visitor.
const onlineScope = (req, res, next) => {
  if (req.query.scope !== 'online') return next();
  return optionalAuthenticate(req, res, () => {
    if (!hasOnlineAccess(req.user)) return res.status(404).json({ error: 'Not found' });
    return next();
  });
};

// Slow down password guessing / account spam.
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 20,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many attempts, please try again later.' }
});

// Signed document URLs: enough for real reading, too few to harvest the library.
const documentLimiter = rateLimit({
  windowMs: 60 * 1000,
  limit: 60,
  standardHeaders: 'draft-7',
  legacyHeaders: false,
  message: { error: 'Too many requests, please try again later.' }
});

// AUTH ROUTES
router.post('/auth/register', authLimiter, registrationCtrl.register);
router.post('/auth/login', authLimiter, loginCtrl.login);
router.post('/auth/refresh', refreshCtrl.refresh);
router.get('/auth/profile', isAuthenticate, loginCtrl.getProfile);
router.put('/auth/profile', isAuthenticate, loginCtrl.updateProfile);

// USERS DASHBOARD (superadmin page /admin/users): roles and online library access
router.get('/users', superadmin, UsersController.listUsers);
router.put('/users/:id/permissions', superadmin, UsersController.setPermissions);
router.put('/users/:id/role', superadmin, UsersController.setRole);

// USER ADMIN OPERATIONS (not used by the frontend; superadmin-only)
router.post('/users/create', superadmin, async (req, res) => {
  try {
    const { email, username, password } = req.body;
    // Superadmins are only made with scripts/make-superadmin.js.
    const role = User.ASSIGNABLE_ROLES.includes(req.body.role) ? req.body.role : 'user';
    // The users model pre-save hook hashes the password.
    const result = await User.create({ email, username, password, role });
    res.json({ message: `${result.username} successfully created!` });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

router.get('/users/userId/:userId', superadmin, loginCtrl.getUser);

router.get('/users/:username', superadmin, async (req, res) => {
  try {
    const user = await User.findOne({ username: String(req.params.username) }).select('-password');
    if (!user) return res.status(404).json({ error: 'User not found' });
    res.json(user);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.delete('/users/delete', superadmin, async (req, res) => {
  try {
    const result = await User.deleteOne({ username: String(req.body.username) });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// BOOK ROUTES (static paths must stay above /books/:id)
router.get('/books', bookController.getAllBooks);
router.get('/books/statistics', bookController.getStatistics);
router.get('/books/rooms', bookController.getUniqueRoomNumbers);
router.get('/books/walls', bookController.getUniqueWallNumbers);
router.get('/books/locations', bookController.getLocationSummary);
router.post('/books', admin, bookController.createBook);
router.post('/books/export', admin, bookController.exportBooks);
router.post('/books/export-locations', admin, bookController.exportBookLocations);
router.post('/books/bulk-update-preview', admin, bookController.previewBulkUpdate);
router.post('/books/bulk-update-subjects', admin, bookController.bulkUpdateSubjects);
router.post('/books/bulk-update-categories', admin, bookController.bulkUpdateCategories);
router.post('/books/undo-bulk-update-subjects', admin, bookController.undoBulkUpdateSubjects);
router.get('/books/bulk-update-history', admin, bookController.getBulkUpdateHistory);
router.get('/books/bulk-update-history/:id', admin, bookController.getHistoryById);
router.get('/books/:id', bookController.getBookById);
// A short-lived signed URL for the book's PDF. Public books: anyone; online_only: online library users.
router.get('/books/:id/document', documentLimiter, optionalAuthenticate, OnlineController.getDocumentUrl);
router.put('/books/:id', admin, bookController.updateBook);
router.delete('/books/:id', admin, bookController.deleteBook);

// ONLINE LIBRARY ROUTES (books with a PDF in B2; reading needs the permission, managing needs admin)
router.get('/online/books', online, OnlineController.listBooks);
router.get('/online/books/:id', online, OnlineController.getBook);
router.post('/online/books', onlineAdmin, OnlineController.createBook);
router.put('/online/books/:id', onlineAdmin, OnlineController.updateBook);
router.delete('/online/books/:id', onlineAdmin, OnlineController.deleteBook);
router.post('/online/books/:id/document/upload-url', onlineAdmin, OnlineController.createUploadUrl);
router.post('/online/books/:id/document/complete', onlineAdmin, OnlineController.completeUpload);
router.put('/online/books/:id/documents', onlineAdmin, OnlineController.reorderDocuments);
router.delete('/online/books/:id/documents/:n', onlineAdmin, OnlineController.removeDocument);

// CATEGORY ROUTES
// GET/POST /categories use the book controller (array response + Arabic-normalized de-duplication),
// which is what the frontend expects. Static paths stay above /:id.
router.get('/categories', onlineScope, bookController.getCategories);
router.post('/categories', admin, bookController.createCategory);
router.get('/categories/stats', CategoryController.getCategoryStats);
router.get('/categories/:id', optionalAuthenticate, CategoryController.getCategoryById);
router.put('/categories/:id', admin, CategoryController.updateCategory);
router.delete('/categories/:id', admin, CategoryController.deleteCategory);

// SUBJECT ROUTES
router.get('/subjects', onlineScope, bookController.getsubjects);
router.post('/subjects', admin, bookController.createSubject);
router.get('/subjects/stats', SubjectController.getSubjectStats);
router.get('/subjects/:id', optionalAuthenticate, SubjectController.getSubjectById);
router.put('/subjects/:id', admin, SubjectController.updateSubject);
router.delete('/subjects/:id', admin, SubjectController.deleteSubject);

// PUBLISHER ROUTES
// GET /publishers returns a plain array, or a paginated object with ?isPagination=true (dashboard).
router.get('/publishers', bookController.getPublishers);
router.post('/publishers', admin, bookController.createPublisher);
router.get('/publishers/stats', PublisherController.getPublisherStats);
router.get('/publishers/:id', PublisherController.getPublisherById);
router.put('/publishers/:id', admin, PublisherController.updatePublisher);
router.delete('/publishers/:id', admin, PublisherController.deletePublisher);

// PEOPLE ROUTES (authors, commentators, editors, ... used by the book forms)
router.get('/people', bookController.getPeople);
router.post('/people', admin, bookController.createPerson);

// AUTHOR ROUTES (dashboard)
router.get('/authors', AuthorController.getAllAuthors);
router.get('/authors/stats', AuthorController.getAuthorStats);
router.get('/authors/:id', AuthorController.getAuthorById);
router.post('/authors', admin, AuthorController.createAuthor);
router.put('/authors/:id', admin, AuthorController.updateAuthor);
router.delete('/authors/:id', admin, AuthorController.deleteAuthor);

// BORROW ROUTES
// Any logged-in user can borrow, list their own borrows, and return their own borrow
// (ownership is checked in the controller; admins can return any borrow).
router.post('/borrows/borrow', isAuthenticate, BorrowController.borrowBook);
router.put('/borrows/return/:id', isAuthenticate, BorrowController.returnBook);
router.get('/borrows/my-borrows', isAuthenticate, BorrowController.getMyBorrows);

// Admin borrow routes (expose other users' names/emails or send mass email)
router.get('/borrows/borrowed', admin, BorrowController.getBorrowedBooks);
router.get('/borrows/all', admin, BorrowController.getAllBorrows);
router.get('/borrows/user/:userId', admin, BorrowController.getUserBorrows);
router.get('/borrows/overdue', admin, BorrowController.getOverdueBooks);
router.get('/borrows/statistics', admin, BorrowController.getBorrowStatistics);
router.post('/borrows/send-reminders', admin, BorrowController.sendDueDateReminders);
router.post('/borrows/send-overdue-notifications', admin, BorrowController.sendOverdueNotifications);

// DISPLAY SCREEN ROUTES (the slideshow shown on the library screen)
// The screen itself is public (a TV just opens the page); managing it is admin-only.
// Static paths stay above /display/slides/:id.
router.get('/display', DisplayController.getScreen);
router.get('/display/media/:id', DisplayController.getMedia);
router.get('/display/admin', admin, DisplayController.getAdminData);
router.put('/display/settings', admin, DisplayController.updateSettings);
router.put('/display/slides/reorder', admin, DisplayController.reorderSlides);
router.post('/display/slides', admin, displayUpload, DisplayController.createSlide);
router.put('/display/slides/:id', admin, displayUpload, DisplayController.updateSlide);
router.delete('/display/slides/:id', admin, DisplayController.deleteSlide);

module.exports = router;
