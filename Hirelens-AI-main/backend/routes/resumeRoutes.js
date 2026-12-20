const express = require('express');
const multer = require('multer');
const mongoose = require('mongoose');
const rateLimit = require('express-rate-limit');
const { requireAuth, requireRole } = require('../middleware/authMiddleware');
const User = require('../models/User');
const CandidateProfile = require('../models/CandidateProfile');
const Job = require('../models/Job');
const JobApplication = require('../models/JobApplication');
const Interview = require('../models/Interview');
const { normalizeResumeEdits, ResumeEditValidationError } = require('../utils/resumeEditor');
const { storeResume, downloadResume, removeResume, sanitizeOriginalName, ResumeStorageError } = require('../services/resumeObjectStorage');
const { canDownloadResume } = require('../utils/resumeAccess');
const { enqueueResumeParse, recoverPendingParses } = require('../services/resumeParsingQueue');
const { refreshForwardedResume } = require('../services/resumeForwarding');
const { notifyResumeForwarded } = require('../services/pipelineNotifications');
const { scheduleGithubVerification } = require('../services/githubVerification');

const router = express.Router();
router.use(requireAuth);

async function candidateAppliedToRecruiterJob(candidateId, recruiterId) {
  const jobs = await Job.find({ recruiterId }).select('_id').lean();
  if (!jobs.length) return false;
  return Boolean(await JobApplication.exists({
    candidateId,
    jobId: { $in: jobs.map((job) => job._id) },
  }));
}

const MAX_MB = Number(process.env.MAX_UPLOAD_MB || 5);
const base = (process.env.AI_SERVICE_URL || 'http://localhost:8000').replace(/\/+$/, '');
const AI_SERVICE_URL = base.endsWith('/ai') ? base : `${base}/ai`;
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || 'hirelens-internal-shared-secret-dev';

const parseLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: process.env.NODE_ENV === 'test' ? 100 : 10,
  keyGenerator: (req) => (req.user?.sub ? String(req.user.sub) : (req.ip || 'global')),
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many resume parse attempts. Please wait a few minutes before trying again.' },
});

const ALLOWED = new Set([
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
]);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    if (ALLOWED.has(file.mimetype)) return cb(null, true);
    const error = new Error('Only PDF or DOCX files are allowed');
    error.code = 'UNSUPPORTED_RESUME_TYPE';
    return cb(error);
  },
});

function profileForApi(profile) {
  const data = profile.toObject ? profile.toObject() : profile;
  if (data.github) {
    data.github.confirmed = Boolean(data.resume?.githubConfirmedAt && data.github.confirmedAt);
    data.github.confirmedAt = data.github.confirmedAt || null;
  }
  return data;
}

// Candidates upload and parse their own resumes. Recruiters receive parsed data through
// candidate/application endpoints after the candidate applies.
router.post('/parse', parseLimiter, upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded (field name: "file")' });
    if (req.user.role !== 'candidate') {
      return res.status(403).json({ error: 'Candidates must upload and parse their own resume' });
    }

    const candidate = await User.findById(req.user.sub);

    if (!candidate) return res.status(404).json({ error: 'No candidate registered with that email' });

    const oldProfile = await CandidateProfile.findOne({ candidateId: candidate._id }).select('uploadedBy resume.storageKey');

    const storedFile = await storeResume(req.file.buffer, req.file.originalname, req.file.mimetype);
    let profile;
    try {
      profile = await CandidateProfile.findOneAndUpdate(
        { candidateId: candidate._id },
        {
          $set: {
            uploadedBy: req.user.sub,
            resume: {
              fileName: storedFile.originalName,
              storageKey: storedFile.storageKey,
              previousStorageKey: oldProfile?.resume?.storageKey || undefined,
              mimeType: storedFile.mimeType,
              fileSize: storedFile.size,
              parseStatus: 'queued',
              parseErrorCode: null,
              parseAttempts: 0,
              parseStartedAt: null,
              parseCompletedAt: null,
            },
          },
          $unset: { github: 1, skillMatch: 1, skillVerification: 1 },
        },
        { new: true, upsert: true, setDefaultsOnInsert: true }
      );
    } catch (error) {
      await removeResume(storedFile.storageKey).catch(() => {});
      throw error;
    }
    enqueueResumeParse(profile._id, candidate._id);
    res.status(202).json({
      candidate: { id: candidate._id, name: candidate.name, email: candidate.email },
      profile: profileForApi(profile),
      parseStatus: 'queued',
    });
  } catch (err) {
    if (err instanceof ResumeStorageError) {
      const storageCode = err.code || 'GRIDFS_OPERATION_FAILED';
      console.error(`[Resume storage] ${storageCode}`);
      const safeErrors = {
        GRIDFS_UNAVAILABLE: 'MongoDB resume storage is unavailable. Check the database connection and try again.',
        GRIDFS_OPERATION_FAILED: 'Could not store the resume in MongoDB. Check database availability and storage limits.',
        INVALID_FILE_TYPE: 'Only PDF and DOCX resumes can be stored.',
      };
      return res.status(storageCode === 'INVALID_FILE_TYPE' ? 400 : 503).json({
        error: safeErrors[storageCode] || safeErrors.GRIDFS_OPERATION_FAILED,
        code: storageCode,
      });
    }
    next(err);
  }
});

router.get('/:candidateId/status', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
    if (req.user.role === 'candidate' && String(req.user.sub) !== req.params.candidateId) {
      return res.status(403).json({ error: 'You can only view your own resume status' });
    }
    const profile = await CandidateProfile.findOne({ candidateId: req.params.candidateId })
      .select('candidateId uploadedBy resume.parseStatus resume.parseErrorCode resume.parseAttempts resume.parseCompletedAt');
    if (!profile) return res.status(404).json({ error: 'No profile yet', code: 'PROFILE_NOT_FOUND' });
    if (req.user.role === 'recruiter' && String(profile.uploadedBy) !== String(req.user.sub)
      && !await candidateAppliedToRecruiterJob(req.params.candidateId, req.user.sub)) {
      return res.status(403).json({ error: 'Candidate has not applied to one of your jobs' });
    }
    res.json({
      candidateId: profile.candidateId,
      parseStatus: profile.resume?.parseStatus || 'queued',
      parseErrorCode: profile.resume?.parseErrorCode || null,
      parseAttempts: profile.resume?.parseAttempts || 0,
      parseCompletedAt: profile.resume?.parseCompletedAt || null,
    });
  } catch (error) { next(error); }
});

// Download the original resume via an authenticated, ownership-checked route.
router.get(['/file', '/profile/file', '/me/file', '/:candidateId/file'], async (req, res, next) => {
  try {
    const rawId = req.params.candidateId;
    const candidateId = (!rawId || rawId === 'file' || rawId === 'profile' || rawId === 'me')
      ? req.user.sub
      : rawId;

    if (!mongoose.isValidObjectId(candidateId)) return res.status(400).json({ error: 'Invalid candidate id' });
    if (req.user.role === 'candidate' && String(req.user.sub) !== String(candidateId)) {
      return res.status(403).json({ error: 'You are not allowed to download this resume' });
    }
    const profile = await CandidateProfile.findOne({ candidateId });
    if (!profile?.resume?.storageKey) return res.status(404).json({ error: 'Stored resume not found' });

    const hasRelationship = req.user.role === 'recruiter'
      ? (await candidateAppliedToRecruiterJob(candidateId, req.user.sub)) || Boolean(await Interview.exists({ candidateId, recruiterId: req.user.sub }))
      : false;
    if (!canDownloadResume(req.user, candidateId, profile, hasRelationship)) {
      return res.status(403).json({ error: 'You are not allowed to download this resume' });
    }

    const object = await downloadResume(profile.resume.storageKey);
    if (!object?.Body) return res.status(404).json({ error: 'Stored resume file is missing' });
    res.set('Cache-Control', 'no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    res.type(profile.resume.mimeType || 'application/octet-stream');
    res.attachment(sanitizeOriginalName(profile.resume.fileName || 'resume'));
    object.Body.on('error', next).pipe(res);
  } catch (error) {
    if (error instanceof ResumeStorageError) {
      if (error.code === 'INVALID_STORAGE_KEY') return res.status(404).json({ error: 'Stored resume file not found' });
      return res.status(503).json({ error: 'Resume storage is unavailable' });
    }
    next(error);
  }
});

// Candidate edits only their own parsed fields; authenticity metadata remains server-owned.
router.patch(['/profile', '/me', '/:candidateId'], requireRole('candidate'), async (req, res, next) => {
  try {
    const rawId = req.params.candidateId;
    const candidateId = (!rawId || rawId === 'profile' || rawId === 'me')
      ? req.user.sub
      : rawId;

    if (!mongoose.isValidObjectId(candidateId)) {
      return res.status(400).json({ error: 'Invalid candidate id' });
    }
    if (String(req.user.sub) !== String(candidateId)) {
      return res.status(403).json({ error: 'You can only edit your own resume profile' });
    }

    let edits;
    try {
      edits = normalizeResumeEdits(req.body);
    } catch (error) {
      if (error instanceof ResumeEditValidationError) {
        return res.status(400).json({ error: error.message });
      }
      throw error;
    }

    const now = new Date();
    const setUpdate = { 'resume.confirmedAt': now };
    const unsetUpdate = {};
    if (edits.skills !== undefined) setUpdate['resume.skills'] = edits.skills;
    if (edits.education !== undefined) setUpdate['resume.education'] = edits.education;
    if (edits.experience !== undefined) setUpdate['resume.experience'] = edits.experience;
    if (edits.projects !== undefined) setUpdate['resume.projects'] = edits.projects;
    if (edits.githubUsername !== undefined) {
      setUpdate['resume.githubUsername'] = edits.githubUsername;
      setUpdate['resume.githubConfirmedAt'] = edits.githubUsername ? now : null;
      unsetUpdate.github = 1;
      unsetUpdate.skillMatch = 1;
      unsetUpdate.skillVerification = 1;
    }
    if (edits.confirmGithub === true) {
      setUpdate['resume.githubConfirmedAt'] = now;
      unsetUpdate.github = 1;
      unsetUpdate.skillMatch = 1;
      unsetUpdate.skillVerification = 1;
    } else if (edits.confirmGithub === false) {
      setUpdate['resume.githubConfirmedAt'] = null;
      unsetUpdate.github = 1;
      unsetUpdate.skillMatch = 1;
      unsetUpdate.skillVerification = 1;
    }

    const profileUpdate = { $set: setUpdate };
    if (Object.keys(unsetUpdate).length) profileUpdate.$unset = unsetUpdate;
    const profile = await CandidateProfile.findOneAndUpdate(
      { candidateId: req.user.sub },
      profileUpdate,
      { new: true, runValidators: true }
    );
    if (!profile) return res.status(404).json({ error: 'Parse a resume before editing its fields' });

    const githubUser = profile.resume?.githubUsername;
    const shouldAnalyzeGithub = Boolean(
      githubUser
      && profile.resume?.githubConfirmedAt
      && (edits.confirmGithub === true || edits.githubUsername !== undefined)
    );
    if (shouldAnalyzeGithub) {
      try {
        const ghRes = await fetch(`${AI_SERVICE_URL}/github/${encodeURIComponent(githubUser)}/analyze`, {
          headers: { 'X-Internal-Secret': INTERNAL_SERVICE_KEY },
          signal: AbortSignal.timeout(8000),
        });
        if (ghRes.ok) {
          const ghData = await ghRes.json();
          const { normalizeGitHubAnalysis } = require('./AI_routes');
          const canonical = normalizeGitHubAnalysis(ghData, githubUser);
          if (canonical) {
            profile.github = {
              ...canonical,
              analyzedBy: req.user.sub,
              analyzedAt: new Date(),
              confirmedAt: profile.resume.githubConfirmedAt,
            };
          }
        }
      } catch {
        // Non-fatal if AI GitHub service is unreachable
      }
    }

    const currentSkills = edits.skills !== undefined ? edits.skills : profile.resume?.skills;
    if (profile.resume?.githubConfirmedAt && Array.isArray(currentSkills) && currentSkills.length > 0
      && Array.isArray(profile.github?.skills) && profile.github.skills.length > 0) {
      try {
        const matchRes = await fetch(`${AI_SERVICE_URL}/github/match`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Internal-Secret': INTERNAL_SERVICE_KEY,
          },
          body: JSON.stringify({
            resumeSkills: currentSkills,
            githubSkills: profile.github.skills,
          }),
          signal: AbortSignal.timeout(5000),
        });
        if (matchRes.ok) {
          const matchData = await matchRes.json();
          if (matchData && Array.isArray(matchData.matches)) {
            profile.skillMatch = {
              score: typeof matchData.score === 'number' ? matchData.score : 0,
              matches: matchData.matches,
              computedAt: new Date(),
            };
          }
        }
      } catch {
        // Non-fatal if skill matching service is busy
      }
    }

    await profile.save();
    await refreshForwardedResume(profile);
    // Re-verify skills against GitHub in the background when the handle, the skills, or the confirmation changed.
    if (githubUser && (edits.skills !== undefined || edits.githubUsername !== undefined || edits.confirmGithub !== undefined)) {
      scheduleGithubVerification(profile._id, {
        trigger: edits.confirmGithub === true ? 'candidate_confirm' : 'candidate_edit',
        actorId: req.user.sub,
      });
    }
    const applications = await JobApplication.find({ candidateId: req.user.sub }).select('_id jobId').lean();
    await Promise.all(applications.map((application) => notifyResumeForwarded({
      candidateId: req.user.sub,
      jobId: application.jobId,
    }).catch((error) => console.warn(`[Notification] resume-forward update failed (${error?.name || 'Error'})`))));

    if (profile.resume?.githubConfirmedAt) {
      const { enqueueScreening } = require('../services/screeningPipeline');
      for (const application of applications) enqueueScreening(application._id, { force: true });
    }

    res.json({ profile: profileForApi(profile) });
  } catch (error) { next(error); }
});

// DELETE /api/resume/:candidateId - purge resume document and GridFS binary chunks (GDPR Right to Erasure)
router.delete('/:candidateId', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.candidateId)) {
      return res.status(400).json({ error: 'Invalid candidate id' });
    }
    const isSelf = String(req.user.sub) === String(req.params.candidateId);
    if (!isSelf && req.user.role !== 'admin') {
      return res.status(403).json({ error: 'You can only delete your own resume' });
    }

    const profile = await CandidateProfile.findOne({ candidateId: req.params.candidateId });
    if (!profile || !profile.resume?.storageKey) {
      return res.status(404).json({ error: 'No stored resume found to delete' });
    }

    if (profile.resume.storageKey) {
      await removeResume(profile.resume.storageKey).catch((err) => {
        console.warn(`[Resume storage] GridFS file removal warning: ${err.message}`);
      });
    }

    profile.resume = undefined;
    profile.skillMatch = undefined;
    profile.skillVerification = undefined;
    if (!profile.github?.username) {
      await CandidateProfile.deleteOne({ _id: profile._id });
    } else {
      await profile.save();
    }

    res.json({ message: 'Resume purged successfully' });
  } catch (err) {
    next(err);
  }
});

// GET /api/resume/profile or /api/resume/me or /api/resume/:candidateId - stored profile (used to prefill interview + scoring forms)
router.get(['/profile', '/me', '/:candidateId'], async (req, res, next) => {
  try {
    const rawId = req.params.candidateId;
    const candidateId = (!rawId || rawId === 'profile' || rawId === 'me')
      ? req.user.sub
      : rawId;

    if (!mongoose.isValidObjectId(candidateId)) return res.status(400).json({ error: 'Invalid id' });
    if (req.user.role === 'candidate' && String(req.user.sub) !== String(candidateId)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    const profile = await CandidateProfile.findOne({ candidateId });
    if (!profile) return res.status(404).json({ error: 'No profile yet', code: 'PROFILE_NOT_FOUND' });
    if (req.user.role === 'recruiter' && String(profile.uploadedBy) !== String(req.user.sub)) {
      const applied = await candidateAppliedToRecruiterJob(candidateId, req.user.sub);
      const hasInterview = await Interview.exists({ candidateId, recruiterId: req.user.sub });
      if (!applied && !hasInterview) return res.status(403).json({ error: 'Candidate has not applied to one of your jobs' });
    }
    if (req.user.role === 'candidate' && String(req.user.sub) !== String(candidateId)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    res.json(profileForApi(profile));
  } catch (err) { next(err); }
});

module.exports = router;
