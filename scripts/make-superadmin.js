// Make an existing account a superadmin (or, with --demote, turn a superadmin back into an admin).
// Superadmins manage users (roles and online library access) and are made only here, never from the API.
//
//   node scripts/make-superadmin.js <username|email>             # uses MONGO_URI_LOCAL
//   NODE_ENV=production node scripts/make-superadmin.js <name>   # uses MONGO_URI_PROD
//   node scripts/make-superadmin.js <name> --demote
require('dotenv').config();
const mongoose = require('mongoose');
const User = require('../models/users.model');

const args = process.argv.slice(2);
const demote = args.includes('--demote');
const who = args.find(a => !a.startsWith('--'));

const mongoURI = process.env.NODE_ENV === 'production'
  ? process.env.MONGO_URI_PROD
  : process.env.MONGO_URI_LOCAL;

function hostOf(uri) {
  try { return new URL(uri).host; } catch { return '(unparsed URI)'; }
}

async function main() {
  if (!who) {
    console.error('Usage: node scripts/make-superadmin.js <username|email> [--demote]');
    process.exit(2);
  }
  if (!mongoURI) {
    console.error('❌ Database URI is missing (MONGO_URI_LOCAL, or MONGO_URI_PROD with NODE_ENV=production).');
    process.exit(2);
  }
  mongoose.set('strictQuery', true);
  await mongoose.connect(mongoURI);
  console.log(`Connected to ${hostOf(mongoURI)}`);

  const user = await User.findOne({ $or: [{ username: who }, { email: who.toLowerCase() }] });
  if (!user) {
    console.error(`❌ No user with username or email "${who}".`);
    process.exitCode = 1;
    return;
  }
  const next = demote ? 'admin' : 'superadmin';
  if (demote && user.role !== 'superadmin') {
    console.log(`${user.username} is ${user.role}, not a superadmin: nothing to do.`);
    return;
  }
  if (user.role === next) {
    console.log(`${user.username} is already ${next}.`);
    return;
  }
  await User.updateOne({ _id: user._id }, { $set: { role: next } });
  console.log(`✅ ${user.username} (${user.email}): ${user.role} → ${next}`);
}

main()
  .catch(err => { console.error('❌', err.message); process.exitCode = 1; })
  .finally(() => mongoose.disconnect());
