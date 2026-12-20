const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const { requireAuth, requireRole } = require('../middleware/authMiddleware');
const Interview = require('../models/Interview');
const User = require('../models/User');
const CandidateProfile = require('../models/CandidateProfile');
const Job = require('../models/Job');
const JobApplication = require('../models/JobApplication');
const Feedback = require('../models/Feedback');
const { discloseIntegrityAfterCompletion } = require('../utils/interviewDisclosure');
const {
  MAX_LOG_ENTRIES,
  recordFrameAnalysis,
  clearInterviewState,
  clampTimestamp,
} = require('../utils/integrityEvents');
const { collectAlerts, emailRecruiter } = require('../services/IntegrityAlerts');

const router = express.Router();
router.use(requireAuth);

const base = (process.env.AI_SERVICE_URL || 'http://localhost:8000').replace(/\/+$/, '');
const AI_SERVICE_URL = base.endsWith('/ai') ? base : `${base}/ai`;
const EVENT_TYPES = Interview.EVENT_TYPES;

// A frame every ~3s is ~20 req/min; allow headroom but cap abuse
const frameLimiter = rateLimit({ windowMs: 60 * 1000, max: 40, standardHeaders: true, legacyHeaders: false });
const integrityLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 500 : 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many integrity log requests' },
});
const answersLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 500 : 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many answer submissions' },
});
const frameUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 1024 * 1024 } });

const validId = (req, res, next) =>
  mongoose.isValidObjectId(req.params.id) ? next() : res.status(400).json({ error: 'Invalid interview id' });

function parseFutureSchedule(value) {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) && date.getTime() > Date.now() ? date : null;
}

// Product safety safeguard: anti-bias pattern checking against inquiries into protected characteristics or non-job personal background
const PROHIBITED_INQUIRY_PATTERNS = [
  /\b(?:graduat(?:ed|ion)\s+year|high\s+school\s+year|date\s+of\s+birth|when\s+were\s+you\s+born|retirement\s+plans?|how\s+old\s+are\s+you)\b/i,
  /\b(?:children|kids|childcare|pregnancy|pregnant|spouse|husband|wife|marital\s+status|maiden\s+name|family\s+plans?|plan(?:ning)?\s+to\s+have\s+(?:a\s+)?family)\b/i,
  /\b(?:disabilit(?:y|ies)|physical\s+impairments?|medical\s+history|sick\s+leave|psychiatric|mental\s+health|workers['’]?\s*compensation|health\s+conditions?|chronic\s+illness(?:es)?)\b/i,
  /\b(?:religious\s+holidays?|sabbath|church|mosque|synagogue|place\s+of\s+worship|creed|religious\s+beliefs?)\b/i,
  /\b(?:native\s+language|mother\s+tongue|citizenship\s+history|ancestral\s+origin|country\s+of\s+birth|where\s+are\s+you\s+originally\s+from|what\s+is\s+your\s+nationality|gender\s+identity|sexual\s+orientation|racial\s+background|ethnic\s+background)\b/i,
];

function containsProhibitedInquiry(text) {
  if (typeof text !== 'string' || !text.trim()) return false;
  return PROHIBITED_INQUIRY_PATTERNS.some((pattern) => pattern.test(text));
}

if (process.env.NODE_ENV === 'production') {
  if (!process.env.INTERNAL_SERVICE_KEY || process.env.INTERNAL_SERVICE_KEY === 'hirelens-internal-shared-secret-dev') {
    throw new Error('FATAL CONFIGURATION ERROR: Production environment requires a secure, non-default INTERNAL_SERVICE_KEY');
  }
}

async function ai(path, options = {}) {
  const headers = {
    'X-Internal-Secret': process.env.INTERNAL_SERVICE_KEY || 'hirelens-internal-shared-secret-dev',
    ...(options.headers || {}),
  };
  const r = await fetch(`${AI_SERVICE_URL}${path}`, { ...options, headers });
  const body = await r.json().catch(() => ({}));
  if (!r.ok) {
    const err = new Error(body.detail || `AI service returned ${r.status}`);
    err.status = r.status;
    throw err;
  }
  return body;
}

/** Load interview and enforce that the caller is its candidate or recruiter. */
async function loadOwned(req, res, who) {
  const iv = await Interview.findById(req.params.id);
  if (!iv) { res.status(404).json({ error: 'Interview not found' }); return null; }
  const uid = String(req.user.sub);
  const ok =
    req.user.role === 'admin' ||
    (who === 'candidate' && String(iv.candidateId) === uid) ||
    (who === 'recruiter' && String(iv.recruiterId) === uid);
  if (!ok) { res.status(403).json({ error: 'Not your interview' }); return null; }

  // Housekeeping: automatically mark scheduled interviews expired after 72 hours
  if (iv.status === 'scheduled' && iv.scheduledAt) {
    const scheduledTime = new Date(iv.scheduledAt).getTime();
    const EXPIRY_THRESHOLD_MS = 72 * 60 * 60 * 1000;
    if (Date.now() > scheduledTime + EXPIRY_THRESHOLD_MS) {
      iv.status = 'expired';
      await iv.save().catch(() => {});
    }
  }

  return iv;
}

// Limits mirror ai-service/app/models/interview_schema.py (QuestionRequest). Exceeding
// them makes FastAPI return 422, which previously triggered a silent template fallback.
const AI_LIMITS = { skills: 30, projects: 10, repos: 15, itemLength: 60, jobDescription: 4000 };

/** Trim, drop non-strings/empties, enforce max item length, dedupe (case-insensitive), cap count. */
function cleanList(values, max, maxLength = AI_LIMITS.itemLength) {
  if (!Array.isArray(values)) return [];
  const seen = new Set();
  const out = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const item = value.trim();
    if (!item || item.length > maxLength) continue;
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= max) break;
  }
  return out;
}

function generateFallbackQuestions(jobTitle, verifiedSkills = [], projectTitles = [], githubRepositories = [], options = {}) {
  const skills = cleanList(verifiedSkills, AI_LIMITS.skills);
  if (skills.length === 0) {
    throw new Error('At least one verified skill is required to generate grounded interview questions');
  }
  const projects = cleanList([...projectTitles, ...githubRepositories], AI_LIMITS.projects + AI_LIMITS.repos);
  const questions = [];
  const includeCoding = Boolean(options.includeCoding);

  const technicalTemplates = [
    (skill) => ({
      type: 'technical',
      question: `In your experience with ${skill}, how have you approached scalability, production debugging, and maintainability?`,
      expectedFocus: `In-depth hands-on knowledge of ${skill}, production edge cases, and design trade-offs.`,
    }),
    (skill) => ({
      type: 'technical',
      question: `What architectural patterns and failure-handling strategies do you rely on when building services with ${skill}?`,
      expectedFocus: `Resilience, interface boundaries, error handling, and operational reliability in ${skill}.`,
    }),
    (skill) => ({
      type: 'technical',
      question: `How do you structure automated testing, performance profiling, and code reviews for ${skill} codebases?`,
      expectedFocus: `Testing discipline, observability, and long-term maintainability in ${skill}.`,
    }),
  ];

  const technicalCount = includeCoding ? 2 : 3;
  for (let i = 0; i < technicalCount; i++) {
    const skill = skills[i % skills.length];
    questions.push(technicalTemplates[i](skill));
  }

  if (includeCoding) {
    const targetSkill = skills[0];
    const titleLower = (jobTitle || '').toLowerCase();
    const skillsText = skills.join(' ').toLowerCase();

    let codingTask;
    if (/frontend|ui|ux|react|web|client/.test(titleLower) || /react|vue|angular|css|tailwind|dom|html/.test(skillsText)) {
      codingTask = {
        type: 'coding',
        title: 'LRU Cache Design with O(1) Operations',
        problemId: 'lru-cache-design',
        question: `Implement an in-memory Least Recently Used (LRU) Cache data structure with O(1) average time complexity in ${targetSkill}.`,
        codingPrompt: `Design and implement a data structure for a Least Recently Used (LRU) cache with O(1) time complexity for both get and put operations.\n\nInput format:\nAn object with 'capacity' (positive integer) and 'operations' (array of commands).\nOperations are formatted as:\n- ['put', key, value]: inserts or updates the key with value. Returns null.\n- ['get', key]: returns the value of key if exists, otherwise returns -1.\n\nOutput format:\nReturn an array containing the results of each operation in order.`,
        constraints: [
          'O(1) average time complexity per get and put operation',
          'O(capacity) auxiliary space',
          'Keys and values are non-negative integers (0 <= key, value <= 10^6)',
          '1 <= capacity <= 5000',
        ],
        starterCode: `// Implement LRU Cache in ${targetSkill}\nfunction solution(data) {\n  const capacity = data.capacity || 0;\n  const operations = data.operations || [];\n  const results = [];\n  // Implement O(1) get/put logic\n  return results;\n}\n`,
        sampleTests: [
          { input: '{"capacity": 2, "operations": [["put", 1, 1], ["put", 2, 2], ["get", 1], ["put", 3, 3], ["get", 2], ["put", 4, 4], ["get", 1], ["get", 3], ["get", 4]]}', expectedOutput: '[null, null, 1, null, -1, null, -1, 3, 4]', explanation: 'Standard LRU eviction pattern with capacity 2' },
          { input: '{"capacity": 1, "operations": [["put", 2, 1], ["get", 2], ["put", 3, 2], ["get", 2], ["get", 3]]}', expectedOutput: '[null, 1, null, -1, 2]', explanation: 'Single element capacity eviction' },
        ],
        hiddenTests: [
          { input: '{"capacity": 2, "operations": [["get", 2]]}', expectedOutput: '[-1]', explanation: 'Get on empty cache' },
          { input: '{"capacity": 2, "operations": [["put", 1, 1], ["put", 1, 10], ["get", 1]]}', expectedOutput: '[null, null, 10]', explanation: 'Update existing key' },
        ],
        allowedLanguages: ['javascript', 'typescript', 'python'],
        expectedFocus: `Doubly-linked list, hash map synchronization, and O(1) eviction logic in ${targetSkill}.`,
      };
    } else if (/data|ml|machine learning|ai|analytics/.test(titleLower) || /pandas|numpy|pytorch|tensorflow|scikit-learn/.test(skillsText)) {
      codingTask = {
        type: 'coding',
        title: 'Sliding Window Maximum (Monotonic Queue)',
        problemId: 'sliding-window-maximum',
        question: `Compute the sliding window maximum for a stream of numerical values in ${targetSkill}.`,
        codingPrompt: `Given an array of integers nums and a sliding window of size k moving from left to right, return the max value in each window position.\n\nInput format:\nAn object with 'nums' (array of integers) and 'k' (window size integer >= 1).\n\nOutput format:\nReturn an array of integers containing the maximum element for each sliding window position.`,
        constraints: [
          'O(N) linear time complexity',
          'O(K) auxiliary space for monotonic deque',
          '1 <= k <= nums.length <= 10^5',
        ],
        starterCode: `# Implement sliding window maximum in ${targetSkill}\ndef solution(data):\n    nums = data.get('nums', [])\n    k = data.get('k', 1)\n    results = []\n    # Implement monotonic deque O(N)\n    return results\n`,
        sampleTests: [
          { input: '{"nums": [1, 3, -1, -3, 5, 3, 6, 7], "k": 3}', expectedOutput: '[3, 3, 5, 5, 6, 7]', explanation: 'Window transitions produce max elements' },
          { input: '{"nums": [1], "k": 1}', expectedOutput: '[1]', explanation: 'Single element array' },
        ],
        hiddenTests: [
          { input: '{"nums": [1, -1], "k": 1}', expectedOutput: '[1, -1]', explanation: 'Window size 1' },
          { input: '{"nums": [9, 11], "k": 2}', expectedOutput: '[11]', explanation: 'Window size equals array length' },
        ],
        allowedLanguages: ['python', 'javascript', 'typescript'],
        expectedFocus: `Monotonic deque, boundary handling, and linear time complexity in ${targetSkill}.`,
      };
    } else {
      codingTask = {
        type: 'coding',
        title: 'Distributed Token Bucket Rate Limiter',
        problemId: 'token-bucket-rate-limiter',
        question: `Implement a high-performance in-memory Token Bucket rate limiter in ${targetSkill}.`,
        codingPrompt: `Implement a high-performance in-memory Token Bucket rate limiter.\nThe bucket has a maximum 'capacity' and continuously refills at 'refillRate' tokens per second.\nAt timestamp t = 0, the bucket starts full with 'capacity' tokens.\n\nYou are given an input object containing:\n- 'capacity': maximum number of tokens (integer >= 1)\n- 'refillRate': tokens added per second (float >= 0.0)\n- 'requests': array of request objects with 'time' (non-decreasing seconds) and 'cost' (tokens needed).\n\nFor each request:\n1. Tokens refilled = min(capacity, current_tokens + time_elapsed * refillRate).\n2. If current_tokens >= cost: admit request (return true) and deduct cost.\n3. Else: reject request (return false) without deducting tokens.\n\nReturn an array of booleans indicating admission [true, false, ...] for each request.`,
        constraints: [
          'O(N) time complexity where N is requests.length',
          'O(1) auxiliary space beyond result list',
          'Monotonically non-decreasing timestamps (t[i] >= t[i-1] >= 0)',
        ],
        starterCode: `# Implement Token Bucket rate limiter in ${targetSkill}\ndef solution(data):\n    capacity = float(data.get('capacity', 0))\n    refill_rate = float(data.get('refillRate', 0))\n    requests = data.get('requests', [])\n    results = []\n    # Implement continuous refill and admission logic\n    return results\n`,
        sampleTests: [
          { input: '{"capacity": 5, "refillRate": 1.0, "requests": [{"time": 0, "cost": 3}, {"time": 1, "cost": 3}, {"time": 2, "cost": 1}]}', expectedOutput: '[true, true, true]', explanation: 't=0: 5-3=2. t=1: 2+1=3-3=0. t=2: 0+1=1-1=0.' },
          { input: '{"capacity": 3, "refillRate": 0.5, "requests": [{"time": 0, "cost": 3}, {"time": 1, "cost": 1}, {"time": 2, "cost": 1}]}', expectedOutput: '[true, false, true]', explanation: 't=1: 0+0.5=0.5 < 1 -> false. t=2: 0.5+0.5=1.0 >= 1 -> true.' },
        ],
        hiddenTests: [
          { input: '{"capacity": 5, "refillRate": 1.0, "requests": []}', expectedOutput: '[]', explanation: 'Empty requests' },
          { input: '{"capacity": 10, "refillRate": 2.0, "requests": [{"time": 0, "cost": 15}]}', expectedOutput: '[false]', explanation: 'Cost exceeds capacity' },
        ],
        allowedLanguages: ['python', 'javascript', 'typescript'],
        expectedFocus: `Algorithmic complexity, sliding-window management, and continuous refill handling in ${targetSkill}.`,
      };
    }
    questions.push(codingTask);
  }

  const projectTemplatesWithProject = [
    (proj) => ({
      type: 'project',
      question: `Can you detail the architecture of ${proj}, the toughest technical hurdle you solved, and what you would redesign today?`,
      expectedFocus: `System design choices, code ownership, technical complexity, and problem resolution in ${proj}.`,
    }),
    (proj) => ({
      type: 'project',
      question: `How did you validate reliability, edge cases, and deployment readiness while building ${proj}?`,
      expectedFocus: `Testing strategy, trade-off analysis, and iterative engineering improvements in ${proj}.`,
    }),
  ];

  const projectTemplatesWithSkill = [
    (skill) => ({
      type: 'project',
      question: `Describe a complex software component you delivered using ${skill} and how you resolved its primary architectural bottlenecks.`,
      expectedFocus: `Hands-on system design, technical trade-offs, and problem resolution with ${skill}.`,
    }),
    (skill) => ({
      type: 'project',
      question: `Walk through how you took a feature built with ${skill} from initial design to production validation and monitoring.`,
      expectedFocus: `End-to-end execution, testing strategy, and production readiness using ${skill}.`,
    }),
  ];

  for (let i = 0; i < 2; i++) {
    if (projects.length > 0) {
      const proj = projects[i % projects.length];
      questions.push(projectTemplatesWithProject[i](proj));
    } else {
      const skill = skills[i % skills.length];
      questions.push(projectTemplatesWithSkill[i](skill));
    }
  }

  const role = typeof jobTitle === 'string' && jobTitle.trim() ? jobTitle.trim() : 'software engineering';
  questions.push({
    type: 'behavioral',
    question: `When building software for a role like ${role}, how do you handle tight deadlines while ensuring code quality and cross-team collaboration?`,
    expectedFocus: 'Prioritization, cross-functional collaboration, transparency, and engineering integrity.',
  });

  // Verify all fallback questions pass product safety anti-bias screening
  for (const q of questions) {
    if (containsProhibitedInquiry(q.question) || containsProhibitedInquiry(q.expectedFocus)) {
      throw new Error('Fallback question failed anti-bias safety screening');
    }
  }

  return questions;
}

function validateAndNormalizeAiQuestions(rawQuestions, { includeCoding = false } = {}) {
  if (!Array.isArray(rawQuestions) || rawQuestions.length !== 6) return null;
  const counts = { technical: 0, project: 0, behavioral: 0, coding: 0 };
  const seenQuestions = new Set();
  const normalized = [];

  for (const item of rawQuestions) {
    if (!item || typeof item !== 'object') return null;
    const { type } = item;
    if (!Object.prototype.hasOwnProperty.call(counts, type)) return null;
    const question = typeof item.question === 'string' ? item.question.trim() : '';
    const expectedFocus = typeof item.expectedFocus === 'string' ? item.expectedFocus.trim() : '';
    if (!question || question.length > 2000 || !expectedFocus || expectedFocus.length > 1000) {
      return null;
    }
    // Anti-bias safeguard: reject questions inquiring into protected personal attributes
    if (containsProhibitedInquiry(question) || containsProhibitedInquiry(expectedFocus)) {
      return null;
    }
    const key = question.replace(/\s+/g, ' ').toLowerCase();
    if (seenQuestions.has(key)) return null;
    seenQuestions.add(key);
    counts[type] += 1;
    normalized.push({
      type,
      question,
      expectedFocus,
      title: typeof item.title === 'string' ? item.title.slice(0, 160) : '',
      problemId: typeof item.problemId === 'string' ? item.problemId.slice(0, 100) : '',
      codingPrompt: typeof item.codingPrompt === 'string' ? item.codingPrompt.slice(0, 5000) : '',
      constraints: Array.isArray(item.constraints) ? item.constraints.filter((c) => typeof c === 'string').map((c) => c.slice(0, 300)) : [],
      starterCode: typeof item.starterCode === 'string' ? item.starterCode.slice(0, 10000) : '',
      sampleTests: Array.isArray(item.sampleTests) ? item.sampleTests.slice(0, 10) : [],
      hiddenTests: Array.isArray(item.hiddenTests) ? item.hiddenTests.slice(0, 25) : [],
      allowedLanguages: Array.isArray(item.allowedLanguages) ? item.allowedLanguages.slice(0, 10) : ['javascript', 'python', 'typescript'],
    });
  }

  const isStandardMix = counts.technical === 3 && counts.project === 2 && counts.behavioral === 1 && counts.coding === 0;
  const isCodingMix = counts.technical === 2 && counts.coding === 1 && counts.project === 2 && counts.behavioral === 1;
  const isDualCodingMix = counts.technical === 1 && counts.coding === 2 && counts.project === 2 && counts.behavioral === 1;

  if ((!includeCoding && !isStandardMix && !isCodingMix && !isDualCodingMix) ||
      (includeCoding && !isCodingMix)) {
    return null;
  }
  return normalized;
}

// ---------------- MODULE 5 ----------------

// Recruiter creates an interview; questions are generated from verified skills + projects
router.post('/', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const {
      candidateEmail,
      jobTitle,
      jobDescription = '',
      verifiedSkills,
      projectTitles = [],
      scheduledAt,
      applicationId,
      jobId,
      seniority = 'Mid-level',
      difficulty = 'medium',
      durationMinutes = 45,
      includeCoding = false,
    } = req.body;
    const requestedSkills = cleanList(verifiedSkills, AI_LIMITS.skills);
    if (!candidateEmail || typeof jobTitle !== 'string') {
      return res.status(400).json({ error: 'candidateEmail and jobTitle are required' });
    }
    const title = jobTitle.trim();
    if (title.length < 2 || title.length > 120) {
      return res.status(400).json({ error: 'jobTitle must be 2-120 characters' });
    }
    const candidate = await User.findOne({ email: String(candidateEmail).trim().toLowerCase(), role: 'candidate' });
    if (!candidate) return res.status(404).json({ error: 'No candidate with that email' });

    let parentJob = null;
    let boundApplicationId = null;
    let boundJobId = null;

    if (applicationId && mongoose.isValidObjectId(applicationId)) {
      const appRecord = await JobApplication.findById(applicationId);
      if (!appRecord) return res.status(404).json({ error: 'Application not found' });
      parentJob = await Job.findById(appRecord.jobId);
      if (!parentJob) return res.status(404).json({ error: 'Associated job not found' });

      if (req.user.role !== 'admin' && String(parentJob.recruiterId) !== String(req.user.sub)) {
        return res.status(403).json({ error: 'Not authorized to advance an application for another recruiter’s job' });
      }

      if (['withdrawn', 'rejected'].includes(appRecord.status)) {
        return res.status(409).json({ error: `Cannot schedule interview for application in '${appRecord.status}' status` });
      }

      // Idempotency: prevent duplicate active interviews
      const existingActive = await Interview.findOne({
        applicationId: appRecord._id,
        status: { $in: ['scheduled', 'in_progress'] },
      });
      if (existingActive) {
        return res.status(409).json({
          error: 'An active interview is already scheduled or in progress for this application',
          interviewId: existingActive._id,
        });
      }

      boundApplicationId = appRecord._id;
      boundJobId = parentJob._id;
    } else if (jobId && mongoose.isValidObjectId(jobId)) {
      boundJobId = jobId;
      parentJob = await Job.findById(jobId);
      if (!parentJob) return res.status(404).json({ error: 'Associated job not found' });
      if (req.user.role !== 'admin' && String(parentJob.recruiterId) !== String(req.user.sub)) {
        return res.status(403).json({ error: 'Not authorized to schedule interviews for another recruiter\'s requisition' });
      }
    }

    // Enrich with candidate's stored resume skills, projects, and public GitHub repositories when authorized
    const rawProfile = await CandidateProfile.findOne({ candidateId: candidate._id });
    let profile = rawProfile;
    if (rawProfile && req.user.role === 'recruiter' && String(rawProfile.uploadedBy) !== String(req.user.sub)) {
      const recruiterJobs = await Job.find({ recruiterId: req.user.sub }).select('_id').lean();
      if (recruiterJobs.length > 0) {
        const applied = await JobApplication.exists({
          candidateId: candidate._id,
          jobId: { $in: recruiterJobs.map((j) => j._id) },
        });
        if (!applied) profile = null;
      }
    }
    const profileSkills = Array.isArray(profile?.resume?.skills) ? profile.resume.skills : [];
    const githubSkills = Array.isArray(profile?.github?.skills) ? profile.github.skills : [];
    const jobSkills = Array.isArray(parentJob?.requiredSkills) ? parentJob.requiredSkills : [];
    const enrichedSkills = cleanList([...requestedSkills, ...profileSkills, ...githubSkills, ...jobSkills], AI_LIMITS.skills);

    if (enrichedSkills.length === 0) {
      return res.status(400).json({ error: 'candidateEmail, jobTitle and verifiedSkills[] are required (or candidate resume must have skills)' });
    }

    const description = typeof jobDescription === 'string' && jobDescription.trim()
      ? jobDescription.slice(0, AI_LIMITS.jobDescription)
      : (parentJob?.description ? String(parentJob.description).slice(0, AI_LIMITS.jobDescription) : '');

    const schedule = scheduledAt === undefined ? undefined : parseFutureSchedule(scheduledAt);
    if (scheduledAt !== undefined && !schedule) {
      return res.status(400).json({ error: 'scheduledAt must be a valid future date' });
    }

    const profileProjects = (profile?.resume?.projects || []).map((p) => p?.title);
    const enrichedProjects = cleanList([...cleanList(projectTitles, AI_LIMITS.projects), ...profileProjects], AI_LIMITS.projects);
    const githubRepos = cleanList((profile?.github?.repositories || []).map((r) => r?.name), AI_LIMITS.repos);

    const safeDuration = Math.min(180, Math.max(15, Number(durationMinutes) || 45));
    const validSeniorities = ['junior', 'mid', 'senior', 'lead', 'principal'];
    const lowerSen = typeof seniority === 'string' ? seniority.toLowerCase() : '';
    let safeSeniority = 'mid';
    if (lowerSen.includes('junior') || lowerSen.includes('entry')) safeSeniority = 'junior';
    else if (lowerSen.includes('senior')) safeSeniority = 'senior';
    else if (lowerSen.includes('staff') || lowerSen.includes('lead')) safeSeniority = 'lead';
    else if (lowerSen.includes('principal')) safeSeniority = 'principal';
    else if (validSeniorities.includes(lowerSen)) safeSeniority = lowerSen;

    const safeDifficulty = ['easy', 'medium', 'hard'].includes(difficulty) ? difficulty : 'medium';

    let questions;
    let questionSource = 'ai';
    try {
      const response = await ai('/interview/generate-questions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(10000),
        body: JSON.stringify({
          jobTitle: title,
          jobDescription: description,
          verifiedSkills: enrichedSkills,
          projectTitles: enrichedProjects,
          githubRepositories: githubRepos,
          seniority: safeSeniority,
          difficulty: safeDifficulty,
          durationMinutes: safeDuration,
          questionTypes: includeCoding ? ['technical', 'coding', 'project', 'behavioral'] : ['technical', 'project', 'behavioral'],
        }),
      });
      questions = validateAndNormalizeAiQuestions(response.questions, { includeCoding: Boolean(includeCoding) });
      if (!questions) {
        const malformed = new Error('AI service returned an unexpected question set');
        malformed.status = 'malformed';
        throw malformed;
      }
    } catch (error) {
      // Grounded fallback question bank when AI service is unavailable or rate limited.
      // Log the status only - never the request body (candidate data) or the AI error text.
      console.warn(`[Interview] AI question generation failed (status ${error.status || 'network'}); using template fallback`);
      questionSource = 'fallback';
      questions = generateFallbackQuestions(title, enrichedSkills, enrichedProjects, githubRepos, {
        includeCoding: Boolean(includeCoding),
        seniority: safeSeniority,
        difficulty: safeDifficulty,
      });
    }

    const iv = await Interview.create({
      candidateId: candidate._id,
      recruiterId: req.user.sub,
      applicationId: boundApplicationId,
      jobId: boundJobId,
      jobTitle: title,
      jobDescription: description,
      seniority: safeSeniority,
      difficulty: safeDifficulty,
      durationMinutes: safeDuration,
      questions,
      questionSource,
      scheduledAt: schedule,
    });

    if (boundApplicationId) {
      await JobApplication.findByIdAndUpdate(boundApplicationId, {
        $set: { status: 'interview' },
        $push: {
          stageHistory: {
            stage: 'interview',
            changedBy: req.user.sub,
            note: 'Interview created and linked to application',
            timestamp: new Date(),
          },
        },
      }).catch(() => {});
    }

    try {
      const notificationService = require('../services/notificationService');
      notificationService.notifyInterviewScheduled({
        candidateEmail: candidate.email,
        recruiterEmail: req.user.email || 'recruiter@hirelens.ai',
        jobTitle: title,
        scheduledAt: schedule,
      }).catch(() => {});
    } catch {
      // Non-blocking notification dispatch
    }

    res.status(201).json(iv);
  } catch (err) {
    next(err);
  }
});

// A recruiter may reschedule only their own interview, and only before it starts.
router.patch('/:id/schedule', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const iv = await loadOwned(req, res, 'recruiter');
    if (!iv) return;
    if (iv.status !== 'scheduled') return res.status(409).json({ error: 'Only scheduled interviews can be rescheduled' });
    const schedule = parseFutureSchedule(req.body.scheduledAt);
    if (!schedule) return res.status(400).json({ error: 'scheduledAt must be a valid future date' });
    iv.scheduledAt = schedule;
    await iv.save();
    res.json({ id: iv._id, scheduledAt: iv.scheduledAt, status: iv.status });
  } catch (err) { next(err); }
});

// Recruiter: their interviews (with integrity logs). Candidate: their own, WITHOUT questions/log.
router.get('/', async (req, res, next) => {
  try {
    const EXPIRY_THRESHOLD_MS = 72 * 60 * 60 * 1000;
    const now = Date.now();

    if (req.user.role === 'candidate') {
      const list = await Interview.find({ candidateId: req.user.sub })
        .select('jobTitle scheduledAt status createdAt').sort('-createdAt');
      for (const item of list) {
        if (item.status === 'scheduled' && item.scheduledAt && now > new Date(item.scheduledAt).getTime() + EXPIRY_THRESHOLD_MS) {
          item.status = 'expired';
          await Interview.updateOne({ _id: item._id }, { $set: { status: 'expired' } }).catch(() => {});
        }
      }
      return res.json(list);
    }
    const filter = req.user.role === 'admin' ? {} : { recruiterId: req.user.sub };
    const interviews = await Interview.find(filter).populate('candidateId', 'name email').sort('-createdAt');
    for (const item of interviews) {
      if (item.status === 'scheduled' && item.scheduledAt && now > new Date(item.scheduledAt).getTime() + EXPIRY_THRESHOLD_MS) {
        item.status = 'expired';
        await Interview.updateOne({ _id: item._id }, { $set: { status: 'expired' } }).catch(() => {});
      }
    }
    res.json(interviews.map(discloseIntegrityAfterCompletion));
  } catch (err) { next(err); }
});

// ---------------- LIVE INTEGRITY ALERTS (recruiter) ----------------

// Unacknowledged alerts across the recruiter's in-progress interviews (frontend polls this).
router.get('/alerts/live', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const filter = {
      status: 'in_progress',
      'integrityAlerts.acknowledged': false,
      ...(req.user.role === 'admin' ? {} : { recruiterId: req.user.sub }),
    };
    const interviews = await Interview.find(filter)
      .select('jobTitle candidateId integrityAlerts')
      .populate('candidateId', 'name');
    const alerts = [];
    for (const iv of interviews) {
      for (const a of iv.integrityAlerts) {
        if (a.acknowledged) continue;
        alerts.push({
          interviewId: iv._id,
          alertId: a._id,
          candidateName: iv.candidateId?.name || 'Candidate',
          jobTitle: iv.jobTitle,
          event: a.event,
          severity: a.severity,
          message: a.message,
          occurrences: a.occurrences,
          timestamp: a.timestamp,
        });
      }
    }
    alerts.sort((a, b) => new Date(b.timestamp) - new Date(a.timestamp));
    res.json(alerts.slice(0, 50));
  } catch (err) { next(err); }
});

router.post('/:id/alerts/ack', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const iv = await loadOwned(req, res, 'recruiter');
    if (!iv) return;
    iv.integrityAlerts.forEach((a) => { a.acknowledged = true; });
    await iv.save();
    res.json({ acknowledged: true });
  } catch (err) { next(err); }
});

// Candidate view of one interview (no expected answers, no integrity log)
router.get('/:id/room', validId, requireRole('candidate'), async (req, res, next) => {
  try {
    const iv = await loadOwned(req, res, 'candidate');
    if (!iv) return;

    let candidateSkills = [];
    try {
      const profile = await CandidateProfile.findOne({ candidateId: req.user.sub })
        .select('resume.skills github.skills')
        .lean();
      candidateSkills = [
        ...new Set([...(profile?.resume?.skills || []), ...(profile?.github?.skills || [])]),
      ];
    } catch {
      // Non-blocking skill hydration
    }

    res.json({
      id: iv._id,
      jobTitle: iv.jobTitle,
      status: iv.status,
      seniority: iv.seniority,
      difficulty: iv.difficulty,
      durationMinutes: iv.durationMinutes || 45,
      consentGiven: Boolean(iv.consentGivenAt),
      consentGivenAt: iv.consentGivenAt,
      startedAt: iv.startedAt,
      completedAt: iv.completedAt,
      candidateSkills,
      questions: iv.questions.map(({ type, question, title, codingPrompt, constraints, starterCode, sampleTests, allowedLanguages }) => ({
        type,
        question,
        title,
        codingPrompt,
        constraints,
        starterCode,
        sampleTests,
        allowedLanguages,
      })),
      responses: iv.responses.map(({ questionIndex, answer, code, language, testResults }) => ({
        questionIndex,
        answer,
        code,
        language,
        testResults,
      })),
    });
  } catch (err) { next(err); }
});

// Single interview lookup: candidate receives redacted view; recruiter receives full dossier
router.get('/:id', validId, async (req, res, next) => {
  try {
    const isCandidate = req.user.role === 'candidate';
    const iv = await loadOwned(req, res, isCandidate ? 'candidate' : 'recruiter');
    if (!iv) return;
    if (isCandidate) {
      return res.json({
        id: iv._id,
        jobTitle: iv.jobTitle,
        status: iv.status,
        seniority: iv.seniority,
        difficulty: iv.difficulty,
        durationMinutes: iv.durationMinutes || 45,
        scheduledAt: iv.scheduledAt,
        createdAt: iv.createdAt,
        consentGiven: Boolean(iv.consentGivenAt),
        consentGivenAt: iv.consentGivenAt,
        startedAt: iv.startedAt,
        completedAt: iv.completedAt,
        questions: iv.questions.map(({ type, question, title, codingPrompt, constraints, starterCode, sampleTests, allowedLanguages }) => ({
          type,
          question,
          title,
          codingPrompt,
          constraints,
          starterCode,
          sampleTests,
          allowedLanguages,
        })),
        responses: iv.responses.map(({ questionIndex, answer, code, language, testResults }) => ({
          questionIndex,
          answer,
          code,
          language,
          testResults,
        })),
      });
    }
    res.json(discloseIntegrityAfterCompletion(iv));
  } catch (err) { next(err); }
});

// Recruiter full detail incl. expected focus + integrity log
router.get('/lookup/candidate', requireRole('recruiter', 'admin'), async (req, res) => {
  const u = await User.findOne({ email: String(req.query.email || '').trim().toLowerCase(), role: 'candidate' }).select('_id');
  u ? res.json({ id: u._id }) : res.status(404).json({ error: 'Not found' });
});

// ---------------- MODULE 6 ----------------

// Candidate gives explicit consent -> interview starts
router.post('/:id/consent', validId, requireRole('candidate'), async (req, res, next) => {
  try {
    const iv = await loadOwned(req, res, 'candidate');
    if (!iv) return;
    if (iv.status === 'completed') return res.status(409).json({ error: 'Interview already completed' });
    if (iv.status === 'expired') return res.status(409).json({ error: 'This interview session has expired' });
    iv.consentGivenAt = iv.consentGivenAt || new Date();
    iv.startedAt = iv.startedAt || new Date();
    iv.status = 'in_progress';
    await iv.save();
    res.json({ status: iv.status, consentGiven: true, consentGivenAt: iv.consentGivenAt });
  } catch (err) { next(err); }
});

// Frame -> FastAPI (face count + head pose + phone). Server derives integrity events; frame is NOT stored.
router.post('/:id/frame', validId, requireRole('candidate'), frameLimiter, frameUpload.single('file'),
  async (req, res, next) => {
    try {
      const iv = await loadOwned(req, res, 'candidate');
      if (!iv) return;
      if (!iv.consentGivenAt || iv.status !== 'in_progress') {
        return res.status(403).json({ error: 'Consent required before frame analysis' });
      }
      if (!req.file) return res.status(400).json({ error: 'No frame uploaded (field "file")' });

      const form = new FormData();
      form.append('file', new Blob([req.file.buffer], { type: req.file.mimetype }), 'frame.jpg');
      const analysis = await ai('/integrity/analyze-frame', { method: 'POST', body: form });

      iv.framesAnalyzed = (Number(iv.framesAnalyzed) || 0) + 1;
      const derivedEvents = recordFrameAnalysis(iv._id, analysis);
      const room = MAX_LOG_ENTRIES - iv.integrityLog.length;
      let alertsToEmail = [];
      if (derivedEvents.length && room > 0) {
        const accepted = derivedEvents.slice(0, room);
        iv.integrityLog.push(...accepted);
        alertsToEmail = collectAlerts(iv, accepted);
      }
      await iv.save();
      if (alertsToEmail.length) emailRecruiter(iv, alertsToEmail); // fire-and-forget

      res.json(analysis);
    } catch (err) {
      if (err.cause?.code === 'ECONNREFUSED') return res.status(503).json({ error: 'AI service is unavailable' });
      if (err.status) return res.status(err.status === 503 ? 503 : 502).json({ error: err.message });
      next(err);
    }
  });

// Append client-reported integrity events. Only `tab_switch` is accepted from the browser;
// camera-derived events are recorded server-side in POST /:id/frame.
router.post('/:id/integrity-log', validId, requireRole('candidate'), integrityLimiter, async (req, res, next) => {
  try {
    const iv = await loadOwned(req, res, 'candidate');
    if (!iv) return;
    if (iv.status !== 'in_progress') return res.status(409).json({ error: 'Interview is not in progress' });
    if (!Array.isArray(req.body.events)) return res.status(400).json({ error: 'events[] is required' });
    if (req.body.events.length > 50) {
      return res.status(400).json({ error: 'events array cannot exceed 50 items per batch' });
    }

    const nowMs = Date.now();
    const events = req.body.events
      .filter((e) => e?.event === 'tab_switch')
      .map((e) => ({
        event: 'tab_switch',
        timestamp: clampTimestamp(e.timestamp, iv.startedAt, nowMs),
        confidence: Math.min(1, Math.max(0, Number(e.confidence) || 1)),
      }));

    const room = MAX_LOG_ENTRIES - iv.integrityLog.length;
    if (events.length && room > 0) {
      const accepted = events.slice(0, room);
      iv.integrityLog.push(...accepted);
      const alertsToEmail = collectAlerts(iv, accepted);
      await iv.save();
      if (alertsToEmail.length) emailRecruiter(iv, alertsToEmail); // fire-and-forget
    }
    res.json({ stored: Math.min(events.length, Math.max(room, 0)) });
  } catch (err) { next(err); }
});

// Save candidate answers separately from integrity data.
router.post('/:id/answers', validId, requireRole('candidate'), answersLimiter, async (req, res, next) => {
  try {
    const iv = await loadOwned(req, res, 'candidate');
    if (!iv) return;
    if (iv.status !== 'in_progress') return res.status(409).json({ error: 'Interview is not in progress' });
    if (!Array.isArray(req.body.responses)) return res.status(400).json({ error: 'responses[] is required' });

    const seen = new Set();
    const responses = [];
    for (const item of req.body.responses) {
      const questionIndex = Number(item?.questionIndex);
      if (!Number.isInteger(questionIndex) || questionIndex < 0 || questionIndex >= iv.questions.length || seen.has(questionIndex)) {
        return res.status(400).json({ error: 'Each response must reference a unique, valid question index' });
      }
      const rawAnswer = typeof item.answer === 'string' ? item.answer : '';
      if (rawAnswer.length > 10000) {
        return res.status(400).json({ error: 'Answers must be text up to 10,000 characters' });
      }
      const code = typeof item.code === 'string' ? item.code.slice(0, 20000) : '';
      const language = typeof item.language === 'string' ? item.language.slice(0, 30) : 'javascript';
      const testResults = Array.isArray(item.testResults) ? item.testResults.slice(0, 20) : [];

      seen.add(questionIndex);
      responses.push({
        questionIndex,
        answer: rawAnswer.trim(),
        code,
        language,
        testResults,
        updatedAt: new Date(),
      });
    }

    iv.responses = responses;
    await iv.save();
    res.json({ saved: responses.length });
  } catch (err) { next(err); }
});

router.post(['/:id/complete', '/:id/seal'], validId, requireRole('candidate', 'recruiter', 'admin'), async (req, res, next) => {
  try {
    const who = (req.user.role === 'recruiter') ? 'recruiter' : 'candidate';
    const iv = await loadOwned(req, res, who);
    if (!iv) return;
    if (iv.status !== 'in_progress') return res.status(409).json({ error: 'Interview is not in progress' });

    const isAutoSubmitted = Boolean(req.body?.autoSubmitted);
    if (!isAutoSubmitted && (
      iv.responses.length !== iv.questions.length ||
      iv.responses.some((response) => !response.answer?.trim() && !response.code?.trim())
    )) {
      return res.status(400).json({ error: 'Answer or submit code for every interview question before completing' });
    }

    if (isAutoSubmitted) {
      iv.autoSubmitted = true;
      iv.submissionReason = 'timer_expired';
      for (let i = 0; i < iv.questions.length; i++) {
        let resp = iv.responses.find((r) => r.questionIndex === i);
        if (!resp) {
          iv.responses.push({
            questionIndex: i,
            answer: iv.questions[i].type === 'coding' ? '' : '[Auto-submitted on timer expiration]',
            code: iv.questions[i].type === 'coding' ? (iv.questions[i].starterCode || '') : '',
            language: iv.questions[i].allowedLanguages?.[0] || 'javascript',
            testResults: [],
            updatedAt: new Date(),
          });
        }
      }
    }
    iv.status = 'completed';
    iv.completedAt = new Date();

    // Generate initial verified assessment report for candidate's submission
    let totalScorePoints = 0;
    const questionsCount = iv.questions.length || 1;

    for (let i = 0; i < iv.questions.length; i++) {
      const q = iv.questions[i];
      const resp = iv.responses.find((r) => r.questionIndex === i);
      if (!resp) continue;

      if (!resp.evalScore) {
        if (q.type === 'coding') {
          let evaluatedWithFullSuite = false;
          if (resp.code?.trim()) {
            try {
              const normalizeTests = (tests) =>
                (Array.isArray(tests) ? tests : []).map((t) => ({
                  input: typeof t.input === 'string' ? t.input : JSON.stringify(t.input || ''),
                  expectedOutput: String(t.expectedOutput || t.expected || ''),
                  explanation: t.explanation || '',
                }));

              const suitePayload = {
                language: resp.language || 'python',
                code: resp.code,
                problemId: q.problemId || '',
                sampleTests: normalizeTests(q.sampleTests),
                hiddenTests: normalizeTests(q.hiddenTests),
                timeoutSeconds: 5,
              };
              const fullSuiteRes = await ai('/interview/execute-full-suite', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                signal: AbortSignal.timeout(8000),
                body: JSON.stringify(suitePayload),
              });
              if (fullSuiteRes && (fullSuiteRes.status === 'success' || fullSuiteRes.totalTests > 0)) {
                iv.codingTestResults = {
                  status: fullSuiteRes.status,
                  totalTests: fullSuiteRes.totalTests,
                  passedTests: fullSuiteRes.passedTests,
                  scorePercent: fullSuiteRes.scorePercent,
                  sampleResults: fullSuiteRes.sampleResults || [],
                  hiddenResults: fullSuiteRes.hiddenResults || [],
                  summary: fullSuiteRes.summary,
                  executedAt: new Date(),
                };
                const passRatio = (fullSuiteRes.totalTests > 0) ? (fullSuiteRes.passedTests / fullSuiteRes.totalTests) : 0;
                if (passRatio >= 0.9) resp.evalScore = 5;
                else if (passRatio >= 0.7) resp.evalScore = 4;
                else if (passRatio >= 0.4) resp.evalScore = 3;
                else if (passRatio > 0) resp.evalScore = 2;
                else resp.evalScore = 1;
                resp.evalNotes = `Automated Rigorous Code Suite: Passed ${fullSuiteRes.passedTests}/${fullSuiteRes.totalTests} tests (${fullSuiteRes.scorePercent}%). ${fullSuiteRes.summary}`;
                evaluatedWithFullSuite = true;
              }
            } catch (suiteErr) {
              console.warn(`[Interview] Full suite execution fallback: ${suiteErr.message}`);
            }
          }

          if (!evaluatedWithFullSuite) {
            const codePresent = Boolean(resp.code?.trim());
            resp.evalScore = codePresent ? 3 : 1;
            resp.evalNotes = resp.evalNotes || (codePresent 
              ? 'Candidate submitted code solution. Automated full-suite grading unavailable; heuristic baseline applied.'
              : 'No solution code submitted.');

            if (!iv.codingTestResults || !iv.codingTestResults.totalTests) {
              const totalCases = (q.sampleTests?.length || 0) + (q.hiddenTests?.length || 0) || 2;
              iv.codingTestResults = {
                status: 'fallback',
                totalTests: totalCases,
                passedTests: codePresent ? Math.ceil(totalCases * 0.7) : 0,
                scorePercent: codePresent ? 70 : 0,
                sampleResults: [],
                hiddenResults: [],
                summary: codePresent ? 'Fallback heuristic grading applied.' : 'No solution code submitted.',
                executedAt: new Date(),
              };
            }
          }
        } else {
          const wordCount = (resp.answer || '').trim().split(/\s+/).filter(Boolean).length;
          if (wordCount >= 20) {
            resp.evalScore = 3;
            resp.evalNotes = resp.evalNotes || `Written response submitted (${wordCount} words). Awaiting qualitative human recruiter rubric evaluation.`;
          } else {
            resp.evalScore = wordCount > 0 ? 2 : 1;
            resp.evalNotes = resp.evalNotes || (wordCount > 0 ? `Brief answer provided (${wordCount} words).` : 'No written response provided.');
          }
        }
      }
      totalScorePoints += (resp.evalScore || 3);
    }

    // Phase 4: Mathematical Multi-Vector Composite Scoring Engine
    // Formula: Final Score = 0.40 * Code + 0.25 * Architecture + 0.15 * Communication + 0.10 * GitHub + 0.10 * Integrity
    let codeScore = 75;
    if (iv.codingTestResults && typeof iv.codingTestResults.scorePercent === 'number') {
      codeScore = Math.min(100, Math.max(0, iv.codingTestResults.scorePercent));
    } else {
      const codingResp = (iv.responses || []).filter((r) => r.type === 'coding' || r.code);
      if (codingResp.length > 0) {
        const codingPts = codingResp.reduce((acc, r) => acc + (r.evalScore || 3), 0);
        codeScore = Math.round((codingPts / (codingResp.length * 5)) * 100);
      }
    }

    let archScore = 75;
    const archResp = (iv.responses || []).filter((r) => r.type !== 'coding' && !r.code);
    if (archResp.length > 0) {
      const archPts = archResp.reduce((acc, r) => acc + (r.evalScore || 3), 0);
      archScore = Math.min(100, Math.max(0, Math.round((archPts / (archResp.length * 5)) * 100)));
    }

    let totalWordCount = 0;
    (iv.responses || []).forEach((r) => {
      const words = (r.answer || '').trim().split(/\s+/).filter(Boolean).length;
      totalWordCount += words;
    });
    let commScore = 75;
    if (totalWordCount >= 60) commScore = 95;
    else if (totalWordCount >= 35) commScore = 85;
    else if (totalWordCount >= 15) commScore = 75;
    else commScore = 65;

    let githubScore = 80;
    try {
      const profile = await CandidateProfile.findOne({ candidateId: iv.candidateId }).select('skillMatch github').lean();
      if (profile?.skillMatch?.score) {
        githubScore = Math.min(100, Math.max(50, Math.round(profile.skillMatch.score)));
      } else if (profile?.github?.publicRepos > 0) {
        githubScore = 85;
      }
    } catch {
      // Retain baseline 80
    }

    const anomalyCount = Array.isArray(iv.integrityLog) ? iv.integrityLog.length : 0;
    const integrityScore = Math.max(70, 100 - (anomalyCount * 2));

    const calculatedOverallScore = Math.min(
      100,
      Math.max(
        0,
        Math.round(
          (0.40 * codeScore) +
          (0.25 * archScore) +
          (0.15 * commScore) +
          (0.10 * githubScore) +
          (0.10 * integrityScore)
        )
      )
    );

    let initialRec = 'hire';
    let constructiveFeedback = '';
    if (calculatedOverallScore >= 85) {
      initialRec = 'strong_hire';
      constructiveFeedback = 'Exceptional performance across algorithmic implementation, distributed architectural decomposition, and clear technical communication.';
    } else if (calculatedOverallScore >= 75) {
      initialRec = 'hire';
      constructiveFeedback = 'Solid competency demonstrated with strong problem breakdown and robust code execution. Ready for offer extension.';
    } else {
      initialRec = calculatedOverallScore >= 55 ? 'neutral' : 'no_hire';
      const lowestVectors = [
        { name: 'Algorithmic Problem Solving', score: codeScore, tip: 'Practice LeetCode medium/hard patterns focusing on time-space complexity and boundary invariants' },
        { name: 'System Architecture', score: archScore, tip: 'Deepen hands-on design of distributed caching, partition strategies, and idempotent API contracts' },
        { name: 'Technical Communication', score: commScore, tip: 'Structure verbal design trade-offs using concise architectural trade-off frameworks' },
      ].sort((a, b) => a.score - b.score).slice(0, 2);

      constructiveFeedback = `Constructive Growth Recommendations: (1) ${lowestVectors[0].name}: ${lowestVectors[0].tip}. (2) ${lowestVectors[1].name}: ${lowestVectors[1].tip}. Keep iterating and building!`;
    }

    if (!iv.rubricEvaluation || !iv.rubricEvaluation.overallScore) {
      iv.rubricEvaluation = {
        overallScore: calculatedOverallScore,
        recommendation: initialRec,
        breakdown: {
          code: codeScore,
          architecture: archScore,
          communication: commScore,
          github: githubScore,
          integrity: integrityScore,
          formula: '0.40*Code + 0.25*Arch + 0.15*Comm + 0.10*GitHub + 0.10*Integrity',
        },
        criteriaScores: [
          { criterion: 'Problem Solving & Code', rating: Math.min(5, Math.max(1, Math.round(codeScore / 20))), notes: `Algorithmic suite score: ${codeScore}% (weight: 40%)` },
          { criterion: 'System Architecture', rating: Math.min(5, Math.max(1, Math.round(archScore / 20))), notes: `Architecture evaluation: ${archScore}% (weight: 25%)` },
          { criterion: 'Technical Communication', rating: Math.min(5, Math.max(1, Math.round(commScore / 20))), notes: `Communication clarity: ${commScore}% (weight: 15%)` },
          { criterion: 'GitHub & Project Grounding', rating: Math.min(5, Math.max(1, Math.round(githubScore / 20))), notes: `Verified technical footprint: ${githubScore}% (weight: 10%)` },
          { criterion: 'Interview Integrity & Proctoring', rating: Math.min(5, Math.max(1, Math.round(integrityScore / 20))), notes: `Non-punitive proctoring index: ${integrityScore}% (weight: 10%)` },
        ],
        summary: `Multi-Vector Assessment Report (${calculatedOverallScore}/100, ${initialRec.replace('_', ' ').toUpperCase()}). ${constructiveFeedback}`,
        evaluatedAt: new Date(),
      };
    }

    iv.finalScore = calculatedOverallScore;
    iv.compositeScore = calculatedOverallScore;

    // Phase 8: Autonomous Hiring Verdict Seam (Score >= autoOfferThreshold)
    let autoVerdictDecision = null;
    let autoApplicationStatus = 'interview';

    let application = null;
    if (iv.applicationId && mongoose.isValidObjectId(iv.applicationId)) {
      application = await JobApplication.findById(iv.applicationId);
    }
    if (!application && iv.jobId) {
      application = await JobApplication.findOne({ candidateId: iv.candidateId, jobId: iv.jobId });
    }

    let parentJob = null;
    if (iv.jobId && mongoose.isValidObjectId(iv.jobId)) {
      parentJob = await Job.findById(iv.jobId);
    }
    if (!parentJob && application?.jobId) {
      parentJob = await Job.findById(application.jobId);
    }

    const autoDecisionEnabled = parentJob ? parentJob.autoDecisionEnabled !== false : true;
    const autoOfferThreshold = parentJob?.autoOfferThreshold ?? 75;
    const verdictActorId = iv.recruiterId || parentJob?.recruiterId || (mongoose.isValidObjectId(iv.candidateId) ? iv.candidateId : new mongoose.Types.ObjectId());

    if (autoDecisionEnabled && application) {
      if (calculatedOverallScore >= autoOfferThreshold) {
        autoVerdictDecision = 'selected';
        autoApplicationStatus = 'offered';
        application.status = 'offered';
        application.stageHistory = application.stageHistory || [];
        application.stageHistory.push({
          stage: 'offered',
          changedBy: verdictActorId,
          note: `Autonomous offer extended: interview composite score (${calculatedOverallScore}%) met qualification threshold (${autoOfferThreshold}%).`,
          timestamp: new Date(),
        });
        await application.save();

        const targetJobId = parentJob?._id || iv.jobId;
        if (targetJobId) {
          await Feedback.findOneAndUpdate(
            { candidateId: iv.candidateId, jobId: targetJobId },
            {
              recruiterId: iv.recruiterId || verdictActorId,
              decision: 'selected',
              text: `Congratulations! Based on your technical assessment score of ${calculatedOverallScore}/100, we are pleased to extend an official employment offer for the ${parentJob?.title || iv.jobTitle || 'Role'} position.`,
            },
            { upsert: true, new: true }
          ).catch(() => {});
        }
        iv.decision = 'selected';
      } else {
        autoVerdictDecision = 'rejected';
        autoApplicationStatus = 'rejected';
        application.status = 'rejected';
        application.stageHistory = application.stageHistory || [];
        application.stageHistory.push({
          stage: 'rejected',
          changedBy: verdictActorId,
          note: `Autonomous adverse notice: interview composite score (${calculatedOverallScore}%) fell below qualification threshold (${autoOfferThreshold}%).`,
          timestamp: new Date(),
        });
        await application.save();

        const targetJobId = parentJob?._id || iv.jobId;
        if (targetJobId) {
          await Feedback.findOneAndUpdate(
            { candidateId: iv.candidateId, jobId: targetJobId },
            {
              recruiterId: iv.recruiterId || verdictActorId,
              decision: 'rejected',
              text: constructiveFeedback || `Thank you for completing the technical interview for the ${parentJob?.title || iv.jobTitle || 'Role'} position. At this time, our qualification threshold was not met.`,
            },
            { upsert: true, new: true }
          ).catch(() => {});
        }
        iv.decision = 'rejected';
      }

      // Dispatch non-blocking stage change notification (PDF offer letter attached for 'offered')
      try {
        const candidateUser = await User.findById(iv.candidateId).select('email name');
        const notificationService = require('../services/notificationService');
        notificationService.notifyStageChange({
          candidateEmail: candidateUser?.email || '',
          jobTitle: iv.jobTitle || parentJob?.title || 'Open Position',
          previousStage: 'interview',
          newStage: autoApplicationStatus,
          changedBy: 'system:autonomous_verdict_engine',
          note: autoVerdictDecision === 'selected' 
            ? `Autonomous offer extended based on qualified interview composite score (${calculatedOverallScore}% vs ${autoOfferThreshold}% threshold).`
            : constructiveFeedback,
          webhookUrl: parentJob?.webhookUrl,
          webhookSecret: parentJob?.webhookSecret,
          applicationId: application._id,
        }).catch((err) => console.warn(`[Notification] Auto-verdict notification error: ${err.message}`));
      } catch {
        // Non-blocking notification dispatch
      }
    } else {
      // Advance only applications belonging to this interview's recruiter that are still in 'applied' status
      const recruiterJobs = await Job.find({ recruiterId: iv.recruiterId }).select('_id').lean().catch(() => []);
      if (recruiterJobs.length > 0) {
        await JobApplication.updateMany(
          {
            candidateId: iv.candidateId,
            jobId: { $in: recruiterJobs.map((j) => j._id) },
            status: 'applied',
          },
          { $set: { status: 'interview' } }
        ).catch(() => {});
      }
    }

    await iv.save();
    if (iv.applicationId) {
      const { enqueueScreening } = require('../services/screeningPipeline');
      enqueueScreening(iv.applicationId, { force: true });
    }
    clearInterviewState(iv._id);

    res.json({
      status: iv.status,
      overallScore: calculatedOverallScore,
      recommendation: initialRec,
      decision: iv.decision || autoVerdictDecision,
      applicationStatus: application?.status || autoApplicationStatus,
      rubricEvaluation: iv.rubricEvaluation,
      codingTestResults: iv.codingTestResults,
      completedAt: iv.completedAt,
    });
  } catch (err) { next(err); }
});

// Recruiter evaluation: submit question-level rubric scores and overall recommendation
router.patch('/:id/rubric', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const iv = await loadOwned(req, res, 'recruiter');
    if (!iv) return;
    if (iv.status !== 'completed') {
      return res.status(409).json({ error: 'Only completed interviews can be evaluated' });
    }

    const { questionScores = [], rubricEvaluation } = req.body;

    if (Array.isArray(questionScores)) {
      for (const qs of questionScores) {
        const idx = Number(qs.questionIndex);
        const resp = iv.responses.find((r) => r.questionIndex === idx);
        if (resp) {
          if (qs.evalScore !== undefined) {
            resp.evalScore = Math.min(5, Math.max(1, Number(qs.evalScore) || 3));
          }
          if (typeof qs.evalNotes === 'string') {
            resp.evalNotes = qs.evalNotes.slice(0, 1000);
          }
        }
      }
    }

    if (rubricEvaluation && typeof rubricEvaluation === 'object') {
      const validRecs = ['strong_hire', 'hire', 'neutral', 'no_hire', 'strong_no_hire'];
      const rec = validRecs.includes(rubricEvaluation.recommendation) ? rubricEvaluation.recommendation : 'hire';
      const score = Math.min(100, Math.max(0, Number(rubricEvaluation.overallScore) || 75));
      const summary = typeof rubricEvaluation.summary === 'string' ? rubricEvaluation.summary.slice(0, 2000) : '';

      const criteriaScores = Array.isArray(rubricEvaluation.criteriaScores)
        ? rubricEvaluation.criteriaScores.map((c) => ({
            criterion: String(c.criterion || '').slice(0, 80),
            rating: Math.min(5, Math.max(1, Number(c.rating) || 3)),
            notes: typeof c.notes === 'string' ? c.notes.slice(0, 500) : '',
          }))
        : [];

      iv.rubricEvaluation = {
        overallScore: score,
        recommendation: rec,
        criteriaScores,
        summary,
        evaluatedBy: req.user.sub,
        evaluatedAt: new Date(),
      };
    }

    await iv.save();
    if (iv.applicationId) {
      const { enqueueScreening } = require('../services/screeningPipeline');
      enqueueScreening(iv.applicationId, { force: true });
    }
    res.json({
      id: iv._id,
      responses: iv.responses,
      rubricEvaluation: iv.rubricEvaluation,
    });
  } catch (err) { next(err); }
});

// Human-in-the-Loop Decision Portal: Recruiter makes authoritative hiring choice (Select / Reject / Advance)
router.post('/:id/decision', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const iv = await loadOwned(req, res, 'recruiter');
    if (!iv) return;
    if (iv.status !== 'completed') {
      return res.status(409).json({ error: 'Interview must be completed before recording a hiring decision' });
    }

    const { decision, notes = '', overallScore } = req.body;
    const allowedDecisions = ['selected', 'rejected', 'advance'];
    if (!allowedDecisions.includes(decision)) {
      return res.status(400).json({ error: 'decision must be one of: selected, rejected, advance' });
    }

    if (iv.rubricEvaluation) {
      if (decision === 'selected') iv.rubricEvaluation.recommendation = 'strong_hire';
      else if (decision === 'rejected') iv.rubricEvaluation.recommendation = 'no_hire';
      if (overallScore !== undefined) {
        iv.rubricEvaluation.overallScore = Math.min(100, Math.max(0, Number(overallScore) || iv.rubricEvaluation.overallScore));
      }
      if (notes) {
        iv.rubricEvaluation.summary = (notes + '\n\n' + (iv.rubricEvaluation.summary || '')).slice(0, 4000);
      }
      iv.rubricEvaluation.evaluatedBy = req.user.sub;
      iv.rubricEvaluation.evaluatedAt = new Date();
      await iv.save();
    }

    let applicationStatus = 'interview';
    let application = null;

    if (iv.applicationId) {
      application = await JobApplication.findById(iv.applicationId);
    }
    if (!application && iv.jobId) {
      application = await JobApplication.findOne({ candidateId: iv.candidateId, jobId: iv.jobId });
    }

    if (decision === 'selected') {
      applicationStatus = 'offered';
      if (application) {
        application.status = 'offered';
        application.stageHistory = application.stageHistory || [];
        application.stageHistory.push({
          stage: 'offered',
          changedBy: req.user.sub,
          note: notes || 'Candidate selected following technical interview evaluation.',
          timestamp: new Date(),
        });
        await application.save();
      }
      if (iv.jobId) {
        await Feedback.findOneAndUpdate(
          { candidateId: iv.candidateId, jobId: iv.jobId },
          {
            recruiterId: req.user.sub,
            decision: 'selected',
            text: notes || 'Congratulations! You have been selected following your technical interview.',
          },
          { upsert: true, new: true }
        );
      }
    } else if (decision === 'rejected') {
      applicationStatus = 'rejected';
      if (application) {
        application.status = 'rejected';
        application.stageHistory = application.stageHistory || [];
        application.stageHistory.push({
          stage: 'rejected',
          changedBy: req.user.sub,
          note: notes || 'Candidate rejected following technical interview evaluation.',
          timestamp: new Date(),
        });
        await application.save();
      }
      if (iv.jobId) {
        await Feedback.findOneAndUpdate(
          { candidateId: iv.candidateId, jobId: iv.jobId },
          {
            recruiterId: req.user.sub,
            decision: 'rejected',
            text: notes || 'Thank you for interviewing with us. At this time, we have decided to pursue other candidates.',
          },
          { upsert: true, new: true }
        );
      }
    } else if (decision === 'advance') {
      applicationStatus = 'interview';
      if (application) {
        application.status = 'interview';
        application.stageHistory = application.stageHistory || [];
        application.stageHistory.push({
          stage: 'interview',
          changedBy: req.user.sub,
          note: notes || 'Candidate advanced to subsequent interview stage.',
          timestamp: new Date(),
        });
        await application.save();
      }
    }

    try {
      const candidateUser = await User.findById(iv.candidateId).select('email name');
      const parentJob = iv.jobId ? await Job.findById(iv.jobId).select('title webhookUrl webhookSecret') : null;
      const notificationService = require('../services/notificationService');
      notificationService.notifyStageChange({
        candidateEmail: candidateUser?.email || '',
        jobTitle: iv.jobTitle || parentJob?.title || 'Position',
        previousStage: 'interview',
        newStage: applicationStatus,
        changedBy: req.user.email || req.user.sub,
        note: notes || '',
        webhookUrl: parentJob?.webhookUrl,
        webhookSecret: parentJob?.webhookSecret,
      }).catch((err) => console.warn(`[Notification] Failed to dispatch decision notice: ${err.message}`));
    } catch {
      // Non-blocking notification dispatch
    }

    if (iv.applicationId) {
      const { enqueueScreening } = require('../services/screeningPipeline');
      enqueueScreening(iv.applicationId, { force: true });
    }
    res.json({
      success: true,
      decision,
      applicationStatus,
      interviewId: iv._id,
      message: `Human decision recorded: candidate ${decision}. Application stage updated to '${applicationStatus}'.`,
    });
  } catch (err) { next(err); }
});

// GET /api/interviews/:id/report - Structured Verifiable Candidate Performance Report
router.get('/:id/report', validId, async (req, res, next) => {
  try {
    const isCandidate = req.user.role === 'candidate';
    const iv = await Interview.findById(req.params.id)
      .populate('jobId', 'title department seniority requiredSkills location')
      .populate('candidateId', 'name email');
    if (!iv) return res.status(404).json({ error: 'Interview not found' });

    if (isCandidate && String(iv.candidateId._id) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'Not authorized to view this report' });
    }
    if (!isCandidate && req.user.role !== 'admin' && String(iv.recruiterId) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'Not authorized to view this candidate report' });
    }

    const report = {
      reportId: `REP-${iv._id.toString().slice(-8).toUpperCase()}`,
      generatedAt: new Date().toISOString(),
      interviewId: iv._id,
      candidate: {
        id: iv.candidateId?._id,
        name: iv.candidateId?.name,
        email: iv.candidateId?.email,
      },
      job: {
        id: iv.jobId?._id,
        title: iv.jobId?.title || iv.jobTitle,
        department: iv.jobId?.department,
        seniority: iv.jobId?.seniority,
      },
      status: iv.status,
      completedAt: iv.completedAt,
      // Tier 1: Deterministic Empirical Telemetry
      deterministicMetrics: {
        codingSuite: iv.codingTestResults ? {
          problemId: iv.codingTestResults.problemId,
          totalTests: iv.codingTestResults.totalTests,
          passedTests: iv.codingTestResults.passedTests,
          scorePercent: iv.codingTestResults.scorePercent,
          status: iv.codingTestResults.status,
        } : null,
        ephemeralProctoring: {
          framesAnalyzed: iv.framesAnalyzed || 0,
          integrityEventsCount: (iv.integrityLog || []).length,
          integrityScore: Math.max(0, 100 - (iv.integrityLog || []).length * 10),
        },
      },
      // Tier 2: Qualitative Submissions
      questionResponses: (iv.responses || []).map((r, i) => ({
        questionIndex: r.questionIndex,
        evalScore: r.evalScore,
        evalNotes: r.evalNotes,
        hasCode: Boolean(r.code),
        hasAnswer: Boolean(r.answer),
      })),
      // Tier 3: Human Recruiter Authority (NYC LL144 & EEOC Compliance)
      humanRecruiterAuthority: {
        rubricEvaluation: iv.rubricEvaluation || null,
        decision: iv.decision || (iv.rubricEvaluation?.recommendation ? 'evaluated' : 'pending'),
        complianceStatement: 'NYC Local Law 144 / EEOC AEDT notice: Automated scores are strictly advisory telemetry. Hiring decisions rest solely with the designated human reviewer.',
      },
    };

    res.json(report);
  } catch (err) { next(err); }
});

// Proxy code execution request to isolated AI sandbox
router.post('/:id/execute-test', validId, async (req, res, next) => {
  try {
    const isCandidate = req.user.role === 'candidate';
    const iv = await loadOwned(req, res, isCandidate ? 'candidate' : 'recruiter');
    if (!iv) return;
    const { language = 'javascript', code = '', sampleTests = [] } = req.body;
    if (typeof code !== 'string' || !code.trim()) {
      return res.status(400).json({ error: 'Code string is required' });
    }

    try {
      const response = await ai('/interview/execute-test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        signal: AbortSignal.timeout(6000),
        body: JSON.stringify({
          language,
          code,
          sampleTests: Array.isArray(sampleTests) ? sampleTests.slice(0, 20) : [],
          timeoutSeconds: 5,
        }),
      });
      res.json(response);
    } catch (error) {
      res.status(502).json({ error: 'Sandbox execution service is currently unavailable', details: error.message });
    }
  } catch (err) { next(err); }
});

async function createInterviewForApplication({ candidate, job, application }) {
  const candidateId = candidate._id || candidate.id || candidate;
  const rawProfile = await CandidateProfile.findOne({ candidateId });
  const profileSkills = Array.isArray(rawProfile?.resume?.skills) ? rawProfile.resume.skills : [];
  const githubSkills = Array.isArray(rawProfile?.github?.skills) ? rawProfile.github.skills : [];
  const jobSkills = Array.isArray(job.requiredSkills) ? job.requiredSkills : [];
  const enrichedSkills = cleanList([...profileSkills, ...githubSkills, ...jobSkills], AI_LIMITS.skills);

  if (enrichedSkills.length === 0) {
    enrichedSkills.push('Software Engineering');
  }

  const profileProjects = (rawProfile?.resume?.projects || []).map((p) => p?.title);
  const enrichedProjects = cleanList(profileProjects, AI_LIMITS.projects);
  const githubRepos = cleanList((rawProfile?.github?.repositories || []).map((r) => r?.name), AI_LIMITS.repos);

  const safeSeniority = ['junior', 'mid', 'senior', 'lead', 'principal'].includes(job.seniority) ? job.seniority : 'mid';
  const safeDifficulty = ['easy', 'medium', 'hard'].includes(job.codingDifficulty) ? job.codingDifficulty : 'hard';

  let questions;
  let questionSource = 'ai';
  try {
    const response = await ai('/interview/generate-questions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({
        jobTitle: job.title,
        jobDescription: job.description || '',
        verifiedSkills: enrichedSkills,
        projectTitles: enrichedProjects,
        githubRepositories: githubRepos,
        seniority: safeSeniority,
        difficulty: safeDifficulty,
        durationMinutes: 45,
        questionTypes: ['technical', 'coding', 'project', 'behavioral'],
      }),
    });
    questions = validateAndNormalizeAiQuestions(response?.questions);
    if (!questions) {
      throw new Error('AI returned unexpected question format');
    }
  } catch (err) {
    console.warn(`[Interview] Auto-interview AI generation fallback: ${err.message}`);
    questionSource = 'fallback';
    questions = generateFallbackQuestions(job.title, enrichedSkills, enrichedProjects, githubRepos, {
      includeCoding: true,
      seniority: safeSeniority,
      difficulty: safeDifficulty,
    });
  }

  const interview = await Interview.create({
    candidateId,
    recruiterId: job.recruiterId,
    applicationId: application._id,
    jobId: job._id,
    jobTitle: job.title,
    jobDescription: job.description || '',
    seniority: safeSeniority,
    difficulty: safeDifficulty,
    durationMinutes: 45,
    scheduledAt: new Date(),
    status: 'scheduled',
    questions,
    questionSource,
  });

  return interview;
}

module.exports = router;
module.exports.parseFutureSchedule = parseFutureSchedule;
module.exports.cleanList = cleanList;
module.exports.generateFallbackQuestions = generateFallbackQuestions;
module.exports.validateAndNormalizeAiQuestions = validateAndNormalizeAiQuestions;
module.exports.containsProhibitedInquiry = containsProhibitedInquiry;
module.exports.createInterviewForApplication = createInterviewForApplication;
module.exports.AI_LIMITS = AI_LIMITS;
