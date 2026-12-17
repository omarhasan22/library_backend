const mongoose = require('mongoose');

const subject = mongoose.Schema({
   title: {
      type: String,
      required: true,
   },
   normalizedTitle: {
      type: String,
      required: false
   },
   // Which catalogue this belongs to: 'catalogue' (the physical library) or 'online' (the online
   // library's own tree, kept fully separate). A missing value means 'catalogue', so query with
   // { scope: { $ne: 'online' } }. Set on creation only, never changed.
   scope: {
      type: String,
      enum: ['catalogue', 'online'],
      default: 'catalogue'
   }
});

// Index for Subject model
subject.index({ normalizedTitle: 1 });
subject.index({ scope: 1, normalizedTitle: 1 });

// Export the author model
module.exports = mongoose.model('Subject', subject);