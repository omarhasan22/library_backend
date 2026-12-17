const mongoose = require('mongoose');

const category = mongoose.Schema({
   title: {
      type: String,
      required: true,
   },
   normalizedTitle: { type: String, required: false },
   // Which catalogue this belongs to: 'catalogue' (the physical library) or 'online' (the online
   // library's own tree, kept fully separate). A missing value means 'catalogue', so query with
   // { scope: { $ne: 'online' } }. Set on creation only, never changed.
   scope: {
      type: String,
      enum: ['catalogue', 'online'],
      default: 'catalogue'
   },
   // Embedded copies of subjects ({ _id, title, normalizedTitle }). Stored as Mixed, which is what
   // the previous `[subject]` declaration resolved to (that import was always undefined).
   subjects: {
      type: [mongoose.Schema.Types.Mixed],
      default: []
   }
});

// Index for Category model
category.index({ normalizedTitle: 1 });
category.index({ scope: 1, normalizedTitle: 1 });

module.exports = mongoose.model('Category', category);
