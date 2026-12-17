const tokenService = require('../services/token.service');
const User = require('../models/users.model');

// Resolves the Bearer token to a user (without password). Throws on a bad token or unknown user.
async function userFromToken(token) {
  const decoded = tokenService.verifyAccessToken(token);
  const user = await User.findById(decoded.userId).select('-password');
  if (!user) {
    const err = new Error('User not found');
    err.name = 'UserNotFound';
    throw err;
  }
  return user;
}

function authFailure(res, err) {
  if (err.name === 'UserNotFound') return res.status(401).json({ message: 'User not found' });
  if (err.name === 'TokenExpiredError') return res.status(401).json({ message: 'Token expired' });
  return res.status(401).json({ message: 'Invalid token' });
}

// Verifies the Bearer access token and attaches the user (without password) to req.user.
// Responds 401 for any authentication failure so the client knows to refresh / log in again.
module.exports.isAuthenticate = async (req, res, next) => {
  const [scheme, token] = (req.headers.authorization || '').split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ message: 'Authorization token missing' });
  }
  try {
    req.user = await userFromToken(token);
    next();
  } catch (err) {
    return authFailure(res, err);
  }
};

// For routes anyone may call, whose answer depends on who is asking. No Authorization header means
// anonymous (req.user stays undefined). A token that is sent but invalid/expired still gets 401, so the
// client refreshes it and retries instead of silently being treated as anonymous.
module.exports.optionalAuthenticate = async (req, res, next) => {
  const header = req.headers.authorization;
  if (!header) return next();
  const [scheme, token] = header.split(' ');
  if (scheme !== 'Bearer' || !token) {
    return res.status(401).json({ message: 'Invalid token' });
  }
  try {
    req.user = await userFromToken(token);
    next();
  } catch (err) {
    return authFailure(res, err);
  }
};

// Admins and superadmins (a superadmin can do everything an admin can).
function isAdminRole(user) {
  return !!user && (user.role === 'admin' || user.role === 'superadmin');
}
module.exports.isAdminRole = isAdminRole;

// Must run after isAuthenticate.
module.exports.requireAdmin = (req, res, next) => {
  if (isAdminRole(req.user)) return next();
  return res.status(403).json({ message: 'Admin access required' });
};

// Must run after isAuthenticate. Managing users (roles, online library access) is for superadmins only.
module.exports.requireSuperadmin = (req, res, next) => {
  if (req.user && req.user.role === 'superadmin') return next();
  return res.status(403).json({ message: 'Superadmin access required' });
};

// True when the user holds the permission. Superadmins hold every permission; admins and users only
// what a superadmin granted them.
function hasPermission(user, permission) {
  if (!user) return false;
  if (user.role === 'superadmin') return true;
  return Array.isArray(user.permissions) && user.permissions.includes(permission);
}
module.exports.hasPermission = hasPermission;
module.exports.hasOnlineAccess = (user) => hasPermission(user, 'online_library');

// Must run after isAuthenticate. Users without the permission get 404, not 403: the online library's
// endpoints look exactly like routes that don't exist, so nothing about online_only books leaks.
module.exports.requirePermission = (permission) => (req, res, next) => {
  if (hasPermission(req.user, permission)) return next();
  return res.status(404).json({ error: 'Not found' });
};
