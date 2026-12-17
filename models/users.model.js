const mongoose = require('mongoose');
const bcrypt = require('bcrypt');

const userSchema = new mongoose.Schema({
  email: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
  },
  username: { type: String, required: true, unique: true },
  password: { type: String, required: true },
  // superadmin: everything an admin can do, plus managing users (roles and online library access).
  // There is no API to create one: promote an account with scripts/make-superadmin.js.
  role: { type: String, enum: ['superadmin', 'admin', 'user'], default: 'user' },
  // Extra capabilities granted by a superadmin, independent of the role (superadmins have them all).
  // 'online_library': may open the online library, including books marked online_only.
  permissions: { type: [{ type: String, enum: ['online_library'] }], default: [] },
});

userSchema.statics.PERMISSIONS = ['online_library'];
// Roles a superadmin may give from the users dashboard (superadmin itself only via the script).
userSchema.statics.ASSIGNABLE_ROLES = ['admin', 'user'];

userSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  this.password = await bcrypt.hash(this.password, 10);
  next();
});

module.exports = mongoose.model('User', userSchema);
