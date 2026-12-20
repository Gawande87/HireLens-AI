const mongoose = require('mongoose');

// Optional multi-tenant workspace. jobRoutes resolves a recruiter's org via ownerId / members.userId
// and stores it on Job.orgId. Everything works without any Organization documents.
const organizationSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    ownerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    members: [
      {
        userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
        role: { type: String, enum: ['owner', 'admin', 'recruiter'], default: 'recruiter' },
        addedAt: { type: Date, default: Date.now },
        _id: false,
      },
    ],
  },
  { timestamps: true }
);

organizationSchema.index({ 'members.userId': 1 });

module.exports = mongoose.model('Organization', organizationSchema);
