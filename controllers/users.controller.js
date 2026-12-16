// Admin: the users list and their permissions (e.g. access to the online library).
const mongoose = require('mongoose');
const User = require('../models/users.model');
const { parsePagination, escapeRegex } = require('../utils/text');

const USER_FIELDS = 'email username role permissions';

class UsersController {
  // GET /users?search=&page=&limit= -> { users, total, page, totalPages }
  async listUsers(req, res) {
    try {
      const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
      const search = String(req.query.search || '').trim();
      const query = search
        ? { $or: [{ username: { $regex: escapeRegex(search), $options: 'i' } }, { email: { $regex: escapeRegex(search), $options: 'i' } }] }
        : {};
      const [users, total] = await Promise.all([
        User.find(query).select(USER_FIELDS).sort({ username: 1 }).skip(skip).limit(limit).lean(),
        User.countDocuments(query)
      ]);
      res.json({ users, total, page, totalPages: Math.max(1, Math.ceil(total / limit)) });
    } catch (err) {
      res.status(500).json({ error: err.message });
    }
  }

  // PUT /users/:id/permissions { permissions: ['online_library'] | [] } -> the updated user
  async setPermissions(req, res) {
    try {
      const { id } = req.params;
      const requested = req.body?.permissions;
      if (!Array.isArray(requested) || !requested.every(p => User.PERMISSIONS.includes(p))) {
        return res.status(400).json({ error: `permissions must be an array of: ${User.PERMISSIONS.join(', ')}` });
      }
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json({ error: 'User not found' });
      const user = await User.findByIdAndUpdate(
        id, { $set: { permissions: [...new Set(requested)] } }, { new: true, runValidators: true }
      ).select(USER_FIELDS).lean();
      if (!user) return res.status(404).json({ error: 'User not found' });
      res.json(user);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }
}

module.exports = new UsersController();
