const mongoose = require('mongoose');

module.exports = mongoose.model(
  'Job',
  new mongoose.Schema(
    {
      recruiterId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
      title: { type: String, required: true, trim: true, maxlength: 120 },
      description: { type: String, default: '', maxlength: 4000 },
      department: { type: String, default: 'Engineering', trim: true, maxlength: 80 },
      location: { type: String, default: 'Remote', trim: true, maxlength: 100 },
      workplaceType: { type: String, enum: ['remote', 'hybrid', 'on_site'], default: 'remote' },
      seniority: { type: String, enum: ['junior', 'mid', 'senior', 'lead', 'principal'], default: 'mid' },
      salaryRange: { type: String, default: '', trim: true, maxlength: 60 },
      requiredSkills: [String], niceToHaveSkills: [String],
      status: { type: String, enum: ['open', 'closed'], default: 'open' },
      autoInterviewEnabled: { type: Boolean, default: true },
      autoInterviewThreshold: { type: Number, default: 60, min: 0, max: 100 },
      // Automated screening (recommendation only): score on apply, flag candidates at/above threshold.
      autoScreen: { type: Boolean, default: true },
      shortlistThreshold: { type: Number, min: 0, max: 100, default: 70 },
      autoDecisionEnabled: { type: Boolean, default: true },
      autoOfferThreshold: { type: Number, default: 75, min: 0, max: 100 },
      codingDifficulty: { type: String, enum: ['easy', 'medium', 'hard'], default: 'hard' },
      orgId: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', default: null, index: true },
      webhookUrl: { type: String, default: '', maxlength: 500, select: false },
      webhookSecret: { type: String, default: '', maxlength: 200, select: false },
    },
    { timestamps: true }
  )
);
