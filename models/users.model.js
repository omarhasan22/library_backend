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
  role: { type: String, enum: ['admin', 'user'], default: 'user' },
  // Extra capabilities granted by an admin, independent of the role (an admin can also hold them).
  // 'online_library': may open the online library, including books marked online_only.
  permissions: { type: [{ type: String, enum: ['online_library'] }], default: [] },
});

userSchema.statics.PERMISSIONS = ['online_library'];

userSchema.pre('save', async function (next) {
  if (!this.isModified('password')) return next();
  this.password = await bcrypt.hash(this.password, 10);
  next();
});

module.exports = mongoose.model('User', userSchema);
