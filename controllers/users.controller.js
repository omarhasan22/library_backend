// Superadmin: the users dashboard — roles and access to the online library.
const mongoose = require('mongoose');
const User = require('../models/users.model');
const { parsePagination, escapeRegex } = require('../utils/text');

const USER_FIELDS = 'email username role permissions';
const ONLINE = 'online_library';

// Who can open the online library: superadmins always, everyone else only when granted.
const WITH_ONLINE = { $or: [{ role: 'superadmin' }, { permissions: ONLINE }] };
const WITHOUT_ONLINE = { role: { $ne: 'superadmin' }, permissions: { $ne: ONLINE } };

class UsersController {
  // GET /users?search=&access=with|without&role=superadmin|admin|user&page=&limit=
  // -> { users, total, page, totalPages, summary: { users, admins, superadmins, withOnlineAccess } }
  async listUsers(req, res) {
    try {
      const { page, limit, skip } = parsePagination(req.query, { defaultLimit: 20, maxLimit: 100 });
      const conditions = [];
      const search = String(req.query.search || '').trim();
      if (search) {
        const rx = { $regex: escapeRegex(search), $options: 'i' };
        conditions.push({ $or: [{ username: rx }, { email: rx }] });
      }
      if (req.query.access === 'with') conditions.push(WITH_ONLINE);
      if (req.query.access === 'without') conditions.push(WITHOUT_ONLINE);
      if (['superadmin', 'admin', 'user'].includes(req.query.role)) conditions.push({ role: req.query.role });
      const query = conditions.length ? { $and: conditions } : {};

      const [users, total, all, admins, superadmins, withOnlineAccess] = await Promise.all([
        // Superadmins first, then admins, then users; alphabetical within each.
        User.aggregate([
          { $match: query },
          { $addFields: { roleOrder: { $indexOfArray: [['superadmin', 'admin', 'user'], '$role'] } } },
          { $sort: { roleOrder: 1, username: 1 } },
          { $skip: skip },
          { $limit: limit },
          { $project: { email: 1, username: 1, role: 1, permissions: { $ifNull: ['$permissions', []] } } }
        ]),
        User.countDocuments(query),
        User.estimatedDocumentCount(),
        User.countDocuments({ role: 'admin' }),
        User.countDocuments({ role: 'superadmin' }),
        User.countDocuments(WITH_ONLINE)
      ]);
      res.json({
        users, total, page, totalPages: Math.max(1, Math.ceil(total / limit)),
        summary: { users: all, admins, superadmins, withOnlineAccess }
      });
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

  // PUT /users/:id/role { role: 'admin' | 'user' } -> the updated user.
  // Superadmins are made only with scripts/make-superadmin.js, and their role can't be changed here
  // (that includes your own), so the dashboard can never lock everyone out.
  async setRole(req, res) {
    try {
      const { id } = req.params;
      const role = req.body?.role;
      if (!User.ASSIGNABLE_ROLES.includes(role)) {
        return res.status(400).json({ error: `role must be one of: ${User.ASSIGNABLE_ROLES.join(', ')}` });
      }
      if (!mongoose.Types.ObjectId.isValid(id)) return res.status(404).json({ error: 'User not found' });
      if (String(req.user._id) === String(id)) {
        return res.status(400).json({ error: 'You cannot change your own role' });
      }
      const target = await User.findById(id).select('role').lean();
      if (!target) return res.status(404).json({ error: 'User not found' });
      if (target.role === 'superadmin') {
        return res.status(400).json({ error: "A superadmin's role cannot be changed here" });
      }
      const user = await User.findByIdAndUpdate(id, { $set: { role } }, { new: true, runValidators: true })
        .select(USER_FIELDS).lean();
      res.json(user);
    } catch (err) {
      res.status(400).json({ error: err.message });
    }
  }
}

module.exports = new UsersController();
