const mongoose = require('mongoose');

// Recruiter-only. `select: false` keeps these out of every default query, so a candidate's
// own-application endpoints cannot leak scores or shortlist flags.
const screeningSchema = new mongoose.Schema({
  status: { type: String, enum: ['pending', 'running', 'done', 'skipped', 'failed'] },
  attempts: { type: Number, default: 0 },
  startedAt: Date,
  completedAt: Date,
  weightedScore: Number,
  reason: String,
  error: String,
}, { _id: false });

const jobApplicationSchema = new mongoose.Schema({
  candidateId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'Job', required: true, index: true },
  status: {
    type: String,
    enum: ['applied', 'reviewing', 'interview', 'rejected', 'offered'],
    default: 'applied',
  },
  appealStatus: {
    type: String,
    enum: ['none', 'requested', 'reviewed'],
    default: 'none',
  },
  appealReason: { type: String, default: null },
  appealedAt: { type: Date, default: null },
  screening: { type: screeningSchema, select: false },
  shortlistRecommended: { type: Boolean, select: false },
  resumeForwardedAt: Date,
  resumeSnapshot: {
    skills: [String],
    education: [{ degree: String, institute: String, year: String, _id: false }],
    experience: [{ role: String, company: String, duration: String, _id: false }],
    projects: [{ title: String, description: String, techStack: [String], _id: false }],
    githubUsername: String,
    authenticityScore: Number,
    parsingMode: String,
    parsedAt: Date,
    _id: false,
  },
  appealSubmittedAt: { type: Date, default: null },
  humanReviewerId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  humanReviewNotes: { type: String, default: null },
  reviewedAt: { type: Date, default: null },
  stageHistory: [
    {
      stage: { type: String, required: true },
      changedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      note: { type: String, default: '' },
      timestamp: { type: Date, default: Date.now },
      _id: false,
    },
  ],
}, { timestamps: true });

jobApplicationSchema.index({ candidateId: 1, jobId: 1 }, { unique: true });

module.exports = mongoose.model('JobApplication', jobApplicationSchema);
