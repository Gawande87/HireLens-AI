const mongoose = require("mongoose");


const scoreRecordSchema =
  new mongoose.Schema(

    {
      candidateId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "User",
        required: true,
      },

      jobId: {
        type: mongoose.Schema.Types.ObjectId,
        ref: "Job",
        required: true,
      },

      weightedScore: { type: Number, min: 0, max: 100, required: true },

      breakdown: {
        resumeQuality: Number,
        githubVerification: Number,
        skillMatch: Number,
        experienceRelevance: Number,
        interview: Number
      },

      weights: {
        resumeQuality: Number,
        githubVerification: Number,
        skillMatch: Number,
        experienceRelevance: Number,
        interview: Number
      },

      explanation: String,

      // Provenance, so audits can tell automated scores from recruiter-entered ones.
      source: { type: String, enum: ['manual', 'auto'], default: 'manual' },
      scoredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
      scoreVersion: { type: String, default: '2.0.0' },
      notes: { type: [String], default: [] },

      biasAuditFlags: {
        type: [String],
        default: []
      },

      biasAuditStatus: {
        type: String,
        enum: ['not_performed', 'completed'],
        default: 'not_performed'
      }
    },

    {
      timestamps: true
    }
  );

scoreRecordSchema.index({ candidateId: 1, jobId: 1, source: 1 });


module.exports =
  mongoose.model(
    "ScoreRecord",
    scoreRecordSchema
  );
