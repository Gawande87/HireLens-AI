const mongoose = require('mongoose');

const EVENT_TYPES = ['multiple_faces', 'face_absent', 'phone_detected', 'looking_away', 'tab_switch'];

const interviewSchema = new mongoose.Schema(
  {
    candidateId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    recruiterId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    applicationId: { type: mongoose.Schema.Types.ObjectId, ref: 'JobApplication', default: null, index: true },
    jobId: { type: mongoose.Schema.Types.ObjectId, ref: 'Job', default: null, index: true },
    jobTitle: { type: String, required: true, trim: true, maxlength: 120 },
    jobDescription: { type: String, default: '', maxlength: 4000 },
    seniority: { type: String, enum: ['junior', 'mid', 'senior', 'lead', 'principal'], default: 'mid' },
    difficulty: { type: String, enum: ['easy', 'medium', 'hard'], default: 'medium' },
    durationMinutes: { type: Number, default: 45, min: 15, max: 180 },

    // Module 5 & Practical Coding
    questions: [
      {
        type: { type: String, enum: ['technical', 'project', 'behavioral', 'coding'] },
        question: String,
        title: { type: String, default: '' },
        problemId: { type: String, default: '' },
        codingPrompt: { type: String, default: '' },
        constraints: [String],
        starterCode: { type: String, default: '' },
        sampleTests: [
          {
            input: { type: String, default: '' },
            expectedOutput: { type: String, default: '' },
            explanation: { type: String, default: '' },
            _id: false,
          },
        ],
        hiddenTests: [
          {
            input: { type: String, default: '' },
            expectedOutput: { type: String, default: '' },
            explanation: { type: String, default: '' },
            _id: false,
          },
        ],
        allowedLanguages: {
          type: [String],
          default: ['javascript', 'python', 'typescript'],
        },
        expectedFocus: String,
        _id: false,
      },
    ],
    // Whether questions came from the AI generator or the deterministic template fallback
    questionSource: { type: String, enum: ['ai', 'fallback'], default: 'ai' },
    responses: [
      {
        questionIndex: { type: Number, required: true, min: 0 },
        answer: { type: String, maxlength: 10000, default: '' },
        language: { type: String, default: 'javascript' },
        code: { type: String, maxlength: 20000, default: '' },
        testResults: [
          {
            testIndex: Number,
            passed: Boolean,
            output: String,
            _id: false,
          },
        ],
        evalScore: { type: Number, min: 1, max: 5 },
        evalNotes: { type: String, maxlength: 2000, default: '' },
        updatedAt: { type: Date, default: Date.now },
        _id: false,
      },
    ],
    rubricEvaluation: {
      overallScore: { type: Number, min: 0, max: 100 },
      recommendation: {
        type: String,
        enum: ['strong_hire', 'hire', 'neutral', 'no_hire', 'strong_no_hire'],
      },
      criteriaScores: [
        {
          criterion: { type: String, required: true },
          rating: { type: Number, min: 1, max: 5 },
          notes: { type: String, maxlength: 1000, default: '' },
          _id: false,
        },
      ],
      breakdown: { type: mongoose.Schema.Types.Mixed },
      summary: { type: String, maxlength: 4000, default: '' },
      evaluatedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
      evaluatedAt: Date,
    },
    scheduledAt: Date,
    status: { type: String, enum: ['scheduled', 'in_progress', 'completed', 'expired'], default: 'scheduled' },

    codingTestResults: {
      status: { type: String, default: '' },
      totalTests: { type: Number, default: 0 },
      passedTests: { type: Number, default: 0 },
      scorePercent: { type: Number, default: 0 },
      sampleResults: { type: Array, default: [] },
      hiddenResults: { type: Array, default: [] },
      summary: { type: String, default: '' },
    },

    // Module 6 - kept apart from ScoreRecord on purpose: integrity flags must never feed the hiring score
    consentGivenAt: Date,
    startedAt: Date,
    completedAt: Date,
    framesAnalyzed: { type: Number, default: 0, min: 0 },
    integrityLog: [
      {
        timestamp: { type: Date, default: Date.now },
        event: { type: String, enum: EVENT_TYPES, required: true },
        confidence: { type: Number, min: 0, max: 1, default: 1 },
        _id: false,
        // Detector score, or null when the event comes from a rule.
confidence: {
    type: Number,
    min: 0,max: 1,default: 1},

// Evidence source.
basis: {type: String,enum: ['detector', 'rule', 'client'],default: 'client'
},

durationMs: {
    type: Number,min: 0
},
      },
    ],
    // Live recruiter alerts raised from integrity events (advisory; never feeds scoring)
    integrityAlerts: [
      {
        event: { type: String, enum: EVENT_TYPES, required: true },
        severity: { type: String, enum: ['low', 'medium', 'high'], default: 'low' },
        message: { type: String, maxlength: 200 },
        occurrences: { type: Number, default: 1, min: 1 },
        confidence: { type: Number, min: 0, max: 1, default: 1 },
        timestamp: { type: Date, default: Date.now },
        acknowledged: { type: Boolean, default: false },
      },
    ],
    autoSubmitted: { type: Boolean, default: false },
    submissionReason: { type: String, default: 'manual' },
    finalScore: { type: Number, min: 0, max: 100 },
    compositeScore: { type: Number, min: 0, max: 100 },
    decision: { type: String, enum: ['selected', 'rejected', 'advance', 'pending'], default: 'pending' },
  },
  { timestamps: true }
);

module.exports = mongoose.model('Interview', interviewSchema);
module.exports.EVENT_TYPES = EVENT_TYPES;
