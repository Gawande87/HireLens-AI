const express = require('express');
const mongoose = require('mongoose');
const { requireAuth, requireRole } = require('../middleware/authMiddleware');
const ScoreRecord = require('../models/ScoreRecord');
const Interview = require('../models/Interview');
const Feedback = require('../models/Feedback');
const Job = require('../models/Job');
const JobApplication = require('../models/JobApplication');
const User = require('../models/User');
const CandidateProfile = require('../models/CandidateProfile');
const RefreshToken = require('../models/RefreshToken');
const { discloseIntegrityAfterCompletion } = require('../utils/interviewDisclosure');
const { candidateCode } = require('../utils/candidateCode');
const { verifyProfileGithub } = require('../services/githubVerification');
const { DECISIONS, sendFeedbackToCandidate, previewFeedbackForCandidate, replyToForActor } = require('../services/Feedbackservice');

const router = express.Router();
router.use(requireAuth);

const validId = (req, res, next) =>
  mongoose.isValidObjectId(req.params.id) ? next() : res.status(400).json({ error: 'Invalid candidate id' });

// PATCH /api/candidates/pipeline/:applicationId/stage - Recruiter transitions application stage directly
router.patch('/pipeline/:applicationId/stage', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const { applicationId } = req.params;
    if (!mongoose.isValidObjectId(applicationId)) {
      return res.status(400).json({ error: 'Invalid applicationId' });
    }

    const { stage, note } = req.body;
    const allowedStages = ['applied', 'reviewing', 'interview', 'offered', 'rejected'];
    if (!stage || !allowedStages.includes(stage)) {
      return res.status(400).json({ error: `stage must be one of: ${allowedStages.join(', ')}` });
    }

    const application = await JobApplication.findById(applicationId).populate('jobId');
    if (!application) {
      return res.status(404).json({ error: 'Application not found' });
    }

    const isAdmin = req.user.role === 'admin';
    const job = application.jobId;
    if (!isAdmin && job && String(job.recruiterId) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'Not authorized to manage this application requisition' });
    }

    const prevStage = application.status;
    application.status = stage;
    application.stageHistory = application.stageHistory || [];
    application.stageHistory.push({
      stage,
      changedBy: req.user.sub,
      note: typeof note === 'string' && note.trim()
        ? note.trim().slice(0, 500)
        : `Stage transitioned to ${stage} by recruiter.`,
      timestamp: new Date(),
    });
    await application.save();

    const targetJobId = job?._id || application.jobId;
    if (stage === 'offered' && targetJobId) {
      await Feedback.findOneAndUpdate(
        { candidateId: application.candidateId, jobId: targetJobId },
        {
          recruiterId: req.user.sub,
          decision: 'selected',
          text: typeof note === 'string' && note.trim()
            ? note.trim()
            : `Congratulations! An employment offer has been extended for ${job?.title || 'the position'}.`,
        },
        { upsert: true, new: true }
      ).catch(() => {});
    } else if (stage === 'rejected' && targetJobId) {
      await Feedback.findOneAndUpdate(
        { candidateId: application.candidateId, jobId: targetJobId },
        {
          recruiterId: req.user.sub,
          decision: 'rejected',
          text: typeof note === 'string' && note.trim()
            ? note.trim()
            : `Thank you for your interest in the ${job?.title || 'position'}. At this time, we are moving forward with other candidates.`,
        },
        { upsert: true, new: true }
      ).catch(() => {});
    }

    try {
      const candidateUser = await User.findById(application.candidateId).select('email name');
      const notificationService = require('../services/notificationService');
      notificationService.notifyStageChange({
        candidateEmail: candidateUser?.email || '',
        jobTitle: job?.title || 'Position',
        previousStage: prevStage || 'applied',
        newStage: stage,
        changedBy: req.user.email || req.user.sub,
        note: typeof note === 'string' ? note : '',
        applicationId: application._id,
        webhookUrl: job?.webhookUrl,
        webhookSecret: job?.webhookSecret,
      }).catch((err) => console.warn(`[Notification] Stage notice warning: ${err.message}`));
    } catch {
      // Non-blocking notification dispatch
    }

    res.json({ success: true, application });
  } catch (e) {
    next(e);
  }
});

// GET /api/candidates/pipeline - Real candidate pipeline scoped to the recruiter's jobs & interviews
router.get('/pipeline', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const jobFilter = isAdmin ? {} : { recruiterId: req.user.sub };
    const jobs = await Job.find(jobFilter).select('_id title status').lean();
    const jobIds = jobs.map((j) => j._id);
    const jobTitleById = new Map(jobs.map((j) => [String(j._id), j.title]));

    const [applications, interviews, feedbacks, uploadedProfiles] = await Promise.all([
      isAdmin
        ? JobApplication.find({}).populate('candidateId', 'name email').populate('jobId', 'title').sort('-createdAt').lean()
        : jobIds.length
          ? JobApplication.find({ jobId: { $in: jobIds } }).populate('candidateId', 'name email').populate('jobId', 'title').sort('-createdAt').lean()
          : [],
      Interview.find(isAdmin ? {} : { recruiterId: req.user.sub })
        .populate('candidateId', 'name email')
        .sort('-createdAt')
        .lean(),
      Feedback.find(isAdmin ? {} : { recruiterId: req.user.sub })
        .populate('jobId', 'title')
        .select('candidateId decision jobId')
        .sort('-createdAt')
        .lean(),
      CandidateProfile.find(isAdmin ? {} : { uploadedBy: req.user.sub })
        .populate('candidateId', 'name email')
        .select('candidateId resume.skills resume.fileName github.username')
        .sort('-createdAt')
        .lean(),
    ]);

    const pipeline = {
      applied: [],
      screening: [],
      interviewing: [],
      offer: [],
    };

    // Index feedbacks by `candidateId:jobId`
    const fbByCandidateJob = new Map();
    for (const fb of feedbacks) {
      const cid = String(fb.candidateId);
      const jid = String(fb.jobId?._id || fb.jobId);
      const key = `${cid}:${jid}`;
      if (!fbByCandidateJob.has(key)) fbByCandidateJob.set(key, fb);
    }

    // Index interviews by `candidateId:jobTitle` and `candidateId`
    const ivByCandidateJob = new Map();
    const ivByCandidate = new Map();
    for (const iv of interviews) {
      const cid = String(iv.candidateId?._id || iv.candidateId);
      const title = (iv.jobTitle || '').trim().toLowerCase();
      const key = `${cid}:${title}`;
      if (!ivByCandidateJob.has(key)) ivByCandidateJob.set(key, iv);
      if (!ivByCandidate.has(cid)) ivByCandidate.set(cid, iv);
    }

    const processedCandidatesWithApps = new Set();

    // 1. Process application-level cards
    for (const app of applications) {
      if (!app.candidateId || !app.jobId) continue;
      const cid = String(app.candidateId._id || app.candidateId);
      const jid = String(app.jobId._id || app.jobId);
      const jobTitle = app.jobId.title || jobTitleById.get(jid) || 'Open Role';
      processedCandidatesWithApps.add(cid);

      const fb = fbByCandidateJob.get(`${cid}:${jid}`);
      const iv = ivByCandidateJob.get(`${cid}:${jobTitle.trim().toLowerCase()}`);

      // If this specific application or its feedback is rejected, omit THIS application card.
      // Other applications for the same candidate remain unaffected.
      if (app.status === 'rejected' || fb?.decision === 'rejected') {
        continue;
      }

      const card = {
        id: String(app._id),
        candidateId: cid,
        name: app.candidateId.name || 'Candidate',
        email: app.candidateId.email || '',
        jobTitle,
        stage: '',
      };

      if (app.status === 'offered' || fb?.decision === 'selected') {
        card.stage = `Offer extended · ${jobTitle}`;
        pipeline.offer.push(card);
      } else if (app.status === 'interview' || (iv && iv.status !== 'cancelled')) {
        card.stage = iv
          ? `${jobTitle} (${iv.status.replace('_', ' ')})`
          : `Interview · ${jobTitle}`;
        pipeline.interviewing.push(card);
      } else if (app.status === 'reviewing') {
        card.stage = `Screening · ${jobTitle}`;
        pipeline.screening.push(card);
      } else {
        card.stage = `Applied · ${jobTitle}`;
        pipeline.applied.push(card);
      }
    }

    // 2. Process uploaded profiles or direct interviewees without formal applications
    for (const prof of uploadedProfiles) {
      const cid = String(prof.candidateId?._id || prof.candidateId);
      if (processedCandidatesWithApps.has(cid)) continue;
      if (!prof.candidateId || typeof prof.candidateId !== 'object') continue;

      const iv = ivByCandidate.get(cid);
      const card = {
        id: `profile-${cid}`,
        candidateId: cid,
        name: prof.candidateId.name || 'Candidate',
        email: prof.candidateId.email || '',
        jobTitle: iv?.jobTitle || 'Uploaded Candidate',
        stage: iv
          ? `${iv.jobTitle} (${iv.status.replace('_', ' ')})`
          : prof.resume?.skills?.length
            ? `Resume verified (${prof.resume.skills.length} skills)`
            : 'Uploaded Resume',
      };

      if (iv && iv.status !== 'cancelled') {
        pipeline.interviewing.push(card);
      } else if (prof.resume?.skills?.length) {
        pipeline.screening.push(card);
      } else {
        pipeline.applied.push(card);
      }
    }

    res.json(pipeline);
  } catch (e) {
    next(e);
  }
});

// GET /api/candidates/pipeline/metrics - Funnel conversion & time-in-stage operational metrics
router.get('/pipeline/metrics', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const isAdmin = req.user.role === 'admin';
    const jobFilter = isAdmin ? {} : { recruiterId: req.user.sub };
    if (req.query.jobId) {
      if (!mongoose.isValidObjectId(req.query.jobId)) {
        return res.status(400).json({ error: 'Invalid jobId filter' });
      }
      jobFilter._id = req.query.jobId;
    }
    const jobs = await Job.find(jobFilter).select('_id').lean();
    const jobIds = jobs.map((j) => j._id);

    const apps = await JobApplication.find(isAdmin && !req.query.jobId ? {} : { jobId: { $in: jobIds } }).lean();

    const counts = { applied: 0, reviewing: 0, interview: 0, offered: 0, rejected: 0 };
    let totalOfferTimeDays = 0;
    let offerCount = 0;

    for (const app of apps) {
      if (Object.prototype.hasOwnProperty.call(counts, app.status)) {
        counts[app.status] += 1;
      }
      if (app.status === 'offered' && app.createdAt) {
        const historyOffer = (app.stageHistory || []).find((h) => h.stage === 'offered');
        const offerDate = historyOffer ? new Date(historyOffer.timestamp) : new Date(app.updatedAt);
        const days = Math.max(0, (offerDate.getTime() - new Date(app.createdAt).getTime()) / (1000 * 60 * 60 * 24));
        totalOfferTimeDays += days;
        offerCount += 1;
      }
    }

    const total = apps.length;
    const reviewedTotal = counts.reviewing + counts.interview + counts.offered;
    const interviewTotal = counts.interview + counts.offered;

    // Interview-to-completion velocity
    const interviewFilter = isAdmin && !req.query.jobId ? { status: 'completed' } : { recruiterId: req.user.sub, status: 'completed' };
    if (req.query.jobId) {
      interviewFilter.jobId = req.query.jobId;
    }
    const completedInterviews = await Interview.find(interviewFilter).select('startedAt completedAt createdAt').lean();
    let totalInterviewTimeDays = 0;
    let interviewVelocityCount = 0;
    for (const iv of completedInterviews) {
      const start = iv.startedAt || iv.createdAt;
      const end = iv.completedAt || iv.updatedAt;
      if (start && end) {
        const days = Math.max(0, (new Date(end).getTime() - new Date(start).getTime()) / (1000 * 60 * 60 * 24));
        totalInterviewTimeDays += days;
        interviewVelocityCount += 1;
      }
    }

    res.json({
      totalApplications: total,
      counts,
      conversionRates: {
        reviewRate: total > 0 ? Math.round((reviewedTotal / total) * 100) : 0,
        interviewRate: total > 0 ? Math.round((interviewTotal / total) * 100) : 0,
        offerRate: total > 0 ? Math.round((counts.offered / total) * 100) : 0,
        applicationToScreeningRate: total > 0 ? Math.round((reviewedTotal / total) * 100) : 0,
        screeningToInterviewRate: reviewedTotal > 0 ? Math.round((interviewTotal / reviewedTotal) * 100) : 0,
        interviewToOfferRate: interviewTotal > 0 ? Math.round((counts.offered / interviewTotal) * 100) : 0,
        overallOfferRate: total > 0 ? Math.round((counts.offered / total) * 100) : 0,
      },
      averageTimeToOfferDays: offerCount > 0 ? Number((totalOfferTimeDays / offerCount).toFixed(1)) : 0,
      averageDaysInInterview: interviewVelocityCount > 0 ? Number((totalInterviewTimeDays / interviewVelocityCount).toFixed(1)) : 0,
    });
  } catch (e) {
    next(e);
  }
});

// GET /api/candidates/all-progress - Platform-wide candidate directory & real-time screening progress tracker
router.get('/all-progress', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    let candidates = await User.find({ role: 'candidate' })
      .select('name email createdAt')
      .sort('-createdAt')
      .lean();

    if (req.query.excludeTests === 'true') {
      const testRegex = /probe_cand_|cand_iv_|cand_resume_|cand_eval_|cand_gdpr_|cand_auto_|candidate_job_|@hirelens\.(test|dev)$|@applicant\.org$|@example\.invalid$/i;
      candidates = candidates.filter((c) => !testRegex.test(c.email || '') && !/^P5 Autonomous/i.test(c.name || ''));
    }

    if (!candidates.length) {
      return res.json([]);
    }

    const candidateIds = candidates.map((c) => c._id);

    const [profiles, applications, interviews] = await Promise.all([
      CandidateProfile.find({ candidateId: { $in: candidateIds } }).lean(),
      JobApplication.find({ candidateId: { $in: candidateIds } })
        .populate('jobId', 'title')
        .sort('-createdAt')
        .lean(),
      Interview.find({ candidateId: { $in: candidateIds } })
        .sort('-createdAt')
        .lean(),
    ]);

    const profileByCandidate = new Map(profiles.map((p) => [String(p.candidateId), p]));

    const appsByCandidate = new Map();
    for (const app of applications) {
      const cid = String(app.candidateId?._id || app.candidateId);
      if (!appsByCandidate.has(cid)) appsByCandidate.set(cid, []);
      appsByCandidate.get(cid).push(app);
    }

    const interviewsByCandidate = new Map();
    for (const iv of interviews) {
      const cid = String(iv.candidateId?._id || iv.candidateId);
      if (!interviewsByCandidate.has(cid)) interviewsByCandidate.set(cid, []);
      interviewsByCandidate.get(cid).push(iv);
    }

    const directory = candidates.map((cand) => {
      const cid = String(cand._id);
      const profile = profileByCandidate.get(cid) || null;
      const apps = appsByCandidate.get(cid) || [];
      const candInterviews = interviewsByCandidate.get(cid) || [];
      const resume = profile?.resume || null;

      // Step 1: Resume Intake
      const hasResume = Boolean(
        resume?.fileName ||
          resume?.storageKey ||
          resume?.parsedAt ||
          (Array.isArray(resume?.skills) && resume.skills.length > 0)
      );
      const step1Status = hasResume ? 'complete' : 'action_required';

      // Step 2: Credentials & GitHub
      const skills = Array.isArray(resume?.skills)
        ? resume.skills.filter((s) => typeof s === 'string' && s.trim().length > 0)
        : [];
      const hasSkills = skills.length > 0;
      const skillsConfirmed = Boolean(hasResume && hasSkills);

      const detectedGithub = (resume?.githubUsername || profile?.github?.username || '').trim() || null;
      const githubAnalyzed = Boolean(detectedGithub && profile?.github?.analyzedAt);
      const isStep2Confirmed = Boolean(skillsConfirmed && (!detectedGithub || githubAnalyzed));

      let step2Status = 'pending';
      if (!hasResume) {
        step2Status = 'pending';
      } else if (isStep2Confirmed) {
        step2Status = 'complete';
      } else {
        step2Status = 'action_required';
      }

      // Step 3: Adaptive Interview
      const completedInterviews = candInterviews.filter((iv) => iv.status === 'completed');
      const inProgressInterview = candInterviews.find((iv) => iv.status === 'in_progress');
      const scheduledInterview = candInterviews.find((iv) => iv.status === 'scheduled');
      const latestInterview = inProgressInterview || scheduledInterview || candInterviews[0] || null;

      let step3Status = 'pending';
      if (completedInterviews.length > 0) {
        step3Status = 'complete';
      } else if (inProgressInterview) {
        step3Status = 'in_progress';
      } else if (scheduledInterview) {
        step3Status = 'scheduled';
      }

      const completedCount = [
        step1Status === 'complete',
        step2Status === 'complete',
        step3Status === 'complete',
      ].filter(Boolean).length;

      const hasOffer = apps.some((a) => a.status === 'offered');
      let overallBadge;
      if (hasOffer) {
        overallBadge = '3 of 3 steps complete · Offered';
      } else if (completedCount === 3) {
        overallBadge = '3 of 3 steps complete · Evaluated';
      } else if (step3Status === 'in_progress') {
        overallBadge = `${completedCount} of 3 complete · Interview in progress`;
      } else if (step3Status === 'scheduled') {
        overallBadge = `${completedCount} of 3 complete · Interview scheduled`;
      } else if (isStep2Confirmed) {
        overallBadge = `${completedCount} of 3 complete · Credentials Parsed`;
      } else if (hasResume) {
        overallBadge = `${completedCount} of 3 complete · Resume Uploaded`;
      } else {
        overallBadge = '0 of 3 complete · Awaiting Resume';
      }

      const activeApplications = apps.map((a) => ({
        id: String(a._id),
        jobId: a.jobId?._id ? String(a.jobId._id) : String(a.jobId),
        jobTitle: a.jobId?.title || 'Open Role',
        status: a.status,
        appliedAt: a.createdAt,
      }));

      return {
        candidateId: cand._id,
        name: cand.name || 'Candidate',
        email: cand.email || '',
        registeredAt: cand.createdAt,
        progress: {
          completedSteps: hasOffer ? 3 : completedCount,
          totalSteps: 3,
          overallBadge,
          step1_resume: {
            status: step1Status,
            fileName: resume?.fileName || null,
            authenticityScore: Number.isFinite(resume?.authenticityScore) ? resume.authenticityScore : null,
            confirmedAt: resume?.confirmedAt || null,
          },
          step2_credentials: {
            status: step2Status,
            skillsCount: skills.length,
            skills: skills.slice(0, 8),
            github: detectedGithub,
            githubConfirmed: githubAnalyzed,
            skillMatchScore: profile?.skillMatch?.score || null,
          },
          step3_interview: {
            status: step3Status,
            completedCount: completedInterviews.length,
            latestInterviewId: latestInterview?._id || null,
            latestJobTitle: latestInterview?.jobTitle || null,
            latestStatus: latestInterview?.status || null,
            finalScore: latestInterview?.finalScore ?? latestInterview?.compositeScore ?? latestInterview?.rubricEvaluation?.overallScore ?? null,
          },
        },
        activeApplications,
      };
    });

    let result = directory;

    if (req.query.tab) {
      const tab = String(req.query.tab).toLowerCase();
      if (tab === 'needs_resume' || tab === 'awaiting_resume') {
        result = result.filter((c) => c.progress.step1_resume.status !== 'complete');
      } else if (tab === 'credentials_confirmed') {
        result = result.filter((c) => c.progress.step2_credentials.status === 'complete');
      } else if (tab === 'interviewing') {
        result = result.filter((c) => c.progress.step3_interview.status === 'in_progress' || c.progress.step3_interview.status === 'scheduled');
      } else if (tab === 'evaluated') {
        result = result.filter((c) => c.progress.step3_interview.status === 'complete');
      } else if (tab === 'offered') {
        result = result.filter((c) => (c.activeApplications || []).some((a) => a.status === 'offered'));
      }
    }

    if (req.query.jobId && mongoose.isValidObjectId(req.query.jobId)) {
      const targetJid = String(req.query.jobId);
      result = result.filter((c) => (c.activeApplications || []).some((a) => String(a.jobId) === targetJid));
    }

    if (req.query.search && typeof req.query.search === 'string') {
      const q = req.query.search.trim().toLowerCase();
      if (q) {
        result = result.filter((c) =>
          c.name.toLowerCase().includes(q) ||
          c.email.toLowerCase().includes(q) ||
          (c.progress?.step2_credentials?.skills || []).some((s) => s.toLowerCase().includes(q)) ||
          (c.progress?.step2_credentials?.github || '').toLowerCase().includes(q)
        );
      }
    }

    res.json(result);
  } catch (e) {
    next(e);
  }
});

// GET /api/candidates/talent-pool - Open platform talent pool of verified candidates for recruiter discovery
router.get('/talent-pool', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const profiles = await CandidateProfile.find({
      $or: [
        { 'resume.skills.0': { $exists: true } },
        { 'resume.storageKey': { $exists: true, $ne: null } },
      ],
    })
      .populate('candidateId', 'name email createdAt')
      .sort('-createdAt')
      .limit(50)
      .lean();

    const pool = profiles
      .filter((p) => p.candidateId && typeof p.candidateId === 'object')
      .map((p) => ({
        candidateId: p.candidateId._id,
        name: p.candidateId.name || 'Candidate',
        email: p.candidateId.email || '',
        skills: Array.isArray(p.resume?.skills) ? p.resume.skills : [],
        githubUsername: p.github?.username || p.resume?.githubUsername || null,
        skillMatchScore: p.skillMatch?.score || null,
        candidateCode: candidateCode(p.candidateId._id),
        skillVerifiedPercent: p.skillVerification?.verifiedPercent ?? null,
        resumeFileName: p.resume?.fileName || null,
        confirmedAt: p.resume?.confirmedAt || null,
        registeredAt: p.candidateId.createdAt || null,
      }));

    res.json(pool);
  } catch (e) {
    next(e);
  }
});

// POST /api/candidates/:id/assign-job - Assign a talent pool candidate to a recruiter's job requisition
router.post('/:id/assign-job', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const { jobId } = req.body;
    if (!mongoose.isValidObjectId(jobId)) {
      return res.status(400).json({ error: 'Valid jobId is required' });
    }
    const job = await Job.findById(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (req.user.role !== 'admin' && String(job.recruiterId) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'Not your job' });
    }

    const candidate = await User.findOne({ _id: req.params.id, role: 'candidate' });
    if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

    let application = await JobApplication.findOne({ candidateId: candidate._id, jobId: job._id });
    if (!application) {
      application = await JobApplication.create({
        candidateId: candidate._id,
        jobId: job._id,
        status: 'applied',
        stageHistory: [{
          stage: 'applied',
          changedBy: req.user.sub,
          note: 'Recruiter assigned candidate from Open Talent Pool.',
          timestamp: new Date(),
        }],
      });
    }

    let interview = null;
    if (job.autoInterviewEnabled !== false) {
      const { createInterviewForApplication } = require('./interviewRoutes');
      interview = await createInterviewForApplication({
        candidate,
        job,
        application,
      }).catch(() => null);

      if (interview) {
        application.status = 'interview';
        application.stageHistory = application.stageHistory || [];
        application.stageHistory.push({
          stage: 'interview',
          changedBy: req.user.sub,
          note: `Interview automatically scheduled upon assignment to ${job.title}.`,
          timestamp: new Date(),
        });
        await application.save();

        try {
          const notificationService = require('../services/notificationService');
          const recruiterUser = await User.findById(req.user.sub).select('email name');
          const appUrl = process.env.APP_URL || 'http://localhost:5173';
          const interviewUrl = `${appUrl}/interview/${interview._id}`;

          notificationService.notifyInterviewScheduled({
            candidateEmail: candidate.email || '',
            recruiterEmail: recruiterUser?.email || '',
            jobTitle: job.title || 'Position',
            scheduledAt: interview.scheduledAt || new Date(),
            interviewUrl,
            webhookUrl: job.webhookUrl,
            webhookSecret: job.webhookSecret,
          }).catch(() => {});
        } catch {
          // Non-blocking notification
        }
      }
    }

    res.status(201).json({
      success: true,
      message: `Candidate ${candidate.name} successfully assigned to ${job.title}.`,
      application,
      interviewId: interview?._id || null,
    });
  } catch (e) {
    next(e);
  }
});

// GET /api/candidates/me/profile - Current candidate profile hydration
router.get('/me/profile', requireRole('candidate'), async (req, res, next) => {
  try {
    const profile = await CandidateProfile.findOne({ candidateId: req.user.sub });
    if (!profile) return res.status(404).json({ error: 'Candidate profile not found' });
    res.json(profile);
  } catch (err) { next(err); }
});

// GET /api/candidates/me/export - GDPR Article 20 Data Portability Export
const handleCandidateDataExport = async (req, res, next) => {
  try {
    const candidateId = req.user.sub;
    const ScoreRecord = require('../models/ScoreRecord');

    const [user, profile, applications, interviews, feedbacks, scoreRecords] = await Promise.all([
      User.findById(candidateId).select('name email role createdAt updatedAt'),
      CandidateProfile.findOne({ candidateId }).select('-__v'),
      JobApplication.find({ candidateId }).populate('jobId', 'title description status').sort('-createdAt'),
      Interview.find({ candidateId }).select('jobTitle status scheduledAt consentGivenAt startedAt completedAt questions responses rubricEvaluation codingTestResults createdAt'),
      Feedback.find({ candidateId }).populate('jobId', 'title').select('decision text createdAt'),
      ScoreRecord.find({ candidateId }).select('weightedScore breakdown biasAuditStatus createdAt').lean().catch(() => []),
    ]);

    if (!user) return res.status(404).json({ error: 'Candidate account not found' });

    // Sanitized interview responses without internal proctoring integrity logs
    const sanitizedInterviews = interviews.map((iv) => ({
      jobTitle: iv.jobTitle,
      status: iv.status,
      scheduledAt: iv.scheduledAt,
      consentGivenAt: iv.consentGivenAt,
      startedAt: iv.startedAt,
      completedAt: iv.completedAt,
      questions: (iv.questions || []).map((q) => ({ type: q.type, question: q.question })),
      responses: iv.responses || [],
      rubricEvaluation: iv.rubricEvaluation || null,
      codingTestResults: iv.codingTestResults || null,
    }));

    const exportPackage = {
      exportMetadata: {
        exportedAt: new Date().toISOString(),
        regulation: 'GDPR Article 20 & CCPA Data Portability',
        candidateId,
      },
      account: {
        name: user.name,
        email: user.email,
        role: user.role,
        memberSince: user.createdAt,
      },
      profile: {
        resume: profile?.resume || null,
        github: profile?.github || null,
        skillMatch: profile?.resume?.githubConfirmedAt && profile?.github?.confirmedAt
          ? profile.skillMatch || null
          : null,
        skillVerification: profile?.skillVerification || null,
      },
      applications: applications.map((app) => ({
        id: app._id,
        jobTitle: app.jobId?.title || 'Unknown Job',
        jobStatus: app.jobId?.status || 'unknown',
        applicationStatus: app.status,
        appealStatus: app.appealStatus,
        appealReason: app.appealReason || null,
        appealedAt: app.appealedAt || null,
        appliedAt: app.createdAt,
        stageHistory: app.stageHistory || [],
      })),
      interviews: sanitizedInterviews,
      feedback: feedbacks.map((fb) => ({
        jobTitle: fb.jobId?.title || 'General Review',
        decision: fb.decision,
        text: fb.text,
        date: fb.createdAt,
      })),
      scores: (scoreRecords || []).map((s) => ({
        weightedScore: s.weightedScore,
        breakdown: s.breakdown,
        biasAuditStatus: s.biasAuditStatus || 'not_performed',
        scoredAt: s.createdAt,
      })),
    };

    res.setHeader('Content-Disposition', `attachment; filename="hirelens_data_export_${candidateId}.json"`);
    res.setHeader('Content-Type', 'application/json');
    res.status(200).json(exportPackage);
  } catch (err) {
    next(err);
  }
};

router.get('/me/export', requireRole('candidate'), handleCandidateDataExport);
router.get('/privacy/export', requireRole('candidate'), handleCandidateDataExport);

// DELETE /api/candidates/me/erase - GDPR Article 17 Right to Erasure (Cascading Deletion)
const handleCandidateErasure = async (req, res, next) => {
  try {
    const candidateId = req.user.sub;
    const user = await User.findById(candidateId);
    if (!user) return res.status(404).json({ error: 'Candidate account not found' });

    // 1. Purge GridFS binary resume chunks if stored in GridFS
    try {
      const profile = await CandidateProfile.findOne({ candidateId });
      const storageKey = profile?.resume?.storageKey;
      if (storageKey && mongoose.isValidObjectId(storageKey) && mongoose.connection.db) {
        const bucket = new mongoose.mongo.GridFSBucket(mongoose.connection.db, { bucketName: 'resumes' });
        await bucket.delete(new mongoose.Types.ObjectId(storageKey)).catch(() => {});
      }
    } catch (gErr) {
      console.warn(`[GDPR Erasure] GridFS chunk cleanup warning: ${gErr.message}`);
    }

    // 2. Cascading deletion across all platform collections
    const ScoreRecord = require('../models/ScoreRecord');
    const RefreshToken = require('../models/RefreshToken');

    await Promise.all([
      User.deleteOne({ _id: candidateId }),
      CandidateProfile.deleteMany({ candidateId }),
      JobApplication.deleteMany({ candidateId }),
      Interview.deleteMany({ candidateId }),
      Feedback.deleteMany({ candidateId }),
      ScoreRecord.deleteMany({ candidateId }).catch(() => {}),
      RefreshToken ? RefreshToken.deleteMany({ userId: candidateId }).catch(() => {}) : Promise.resolve(),
    ]);

    // 3. Clear session cookie
    res.clearCookie('refreshToken', {
      httpOnly: true,
      secure: process.env.NODE_ENV === 'production',
      sameSite: process.env.COOKIE_SAMESITE || 'lax',
    });

    res.status(200).json({
      success: true,
      message: 'All personal data erased in compliance with GDPR Article 17 & CCPA.',
      erasedAt: new Date().toISOString(),
    });
  } catch (err) {
    next(err);
  }
};

router.delete('/me/erase', requireRole('candidate'), handleCandidateErasure);
router.delete('/me', requireRole('candidate'), handleCandidateErasure);
router.delete('/privacy/erase', requireRole('candidate'), handleCandidateErasure);

// Full score + interview report (recruiter). Optional ?jobId=
router.get('/:id/report', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const filter = { candidateId: req.params.id };
    let reportJobTitle;
    let ownedJobIds = [];
    if (req.query.jobId && !mongoose.isValidObjectId(req.query.jobId)) {
      return res.status(400).json({ error: 'Invalid job id' });
    }
    if (req.user.role === 'admin') {
      if (req.query.jobId) filter.jobId = req.query.jobId;
    } else if (req.query.jobId) {
      const job = await Job.findById(req.query.jobId).select('recruiterId title');
      if (!job) return res.status(404).json({ error: 'Job not found' });
      if (String(job.recruiterId) !== String(req.user.sub)) return res.status(403).json({ error: 'Not your job' });
      filter.jobId = job._id;
      reportJobTitle = job.title;
      ownedJobIds = [job._id];
    } else {
      const ownedJobs = await Job.find({ recruiterId: req.user.sub }).select('_id');
      ownedJobIds = ownedJobs.map((job) => job._id);
      filter.jobId = { $in: ownedJobIds };
    }

    const [candidate, autoScore, manualScore, interviews, profile, applicationExists] = await Promise.all([
      User.findOne({ _id: req.params.id, role: 'candidate' }).select('name email'),
      ScoreRecord.findOne({ ...filter, source: 'auto' }).sort('-createdAt'),
      ScoreRecord.findOne({ ...filter, source: 'manual' }).sort('-createdAt'),
      Interview.find({
        candidateId: req.params.id,
        ...(req.user.role === 'admin' ? {} : {
          recruiterId: req.user.sub,
          ...(reportJobTitle ? { jobTitle: reportJobTitle } : {}),
        }),
      }).sort('-createdAt'),
      CandidateProfile.findOne({ candidateId: req.params.id }).select('github resume skillMatch skillVerification uploadedBy'),
      req.user.role === 'admin'
        ? true
        : JobApplication.exists({
            jobId: req.query.jobId ? filter.jobId : { $in: ownedJobIds },
            candidateId: req.params.id,
          }),
    ]);
    if (!candidate) return res.status(404).json({ error: 'Candidate not found' });

    const isUploadedByRecruiter = profile && String(profile.uploadedBy) === String(req.user.sub);
    const hasAccess = req.user.role === 'admin' || Boolean(autoScore || manualScore || interviews.length > 0 || applicationExists || isUploadedByRecruiter);

    if (!hasAccess) {
      return res.status(404).json({ error: 'No candidate record found for your jobs or interviews' });
    }
    // Integrity signals are advisory and withheld until each interview is completed.
    const reviewableInterviews = interviews.map(discloseIntegrityAfterCompletion);
    res.json({
      candidate: { ...(candidate.toObject?.() || candidate), candidateCode: candidateCode(req.params.id) },
      score: autoScore,
      manualScore,
      interviews: reviewableInterviews,
      github: profile?.github ? {
        ...profile.github.toObject?.() || profile.github,
        confirmed: Boolean(profile.resume?.githubConfirmedAt && profile.github.confirmedAt),
      } : null,
      resume: profile?.resume || null,
      skillMatch: profile?.skillMatch || null,
      skillVerification: profile?.skillVerification || null,
    });
  } catch (e) { next(e); }
});

// POST /api/candidates/:id/github-verify - recruiter re-runs GitHub skill verification (e.g. after a candidate edit).
// Same access rule as the report: admin, a recruiter whose job the candidate applied to, or the uploader.
const VERIFY_COOLDOWN_MS = 60 * 1000;
router.post('/:id/github-verify', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const profile = await CandidateProfile.findOne({ candidateId: req.params.id });
    if (!profile) return res.status(404).json({ error: 'No profile yet', code: 'PROFILE_NOT_FOUND' });

    if (req.user.role !== 'admin' && String(profile.uploadedBy) !== String(req.user.sub)) {
      const ownedJobs = await Job.find({ recruiterId: req.user.sub }).select('_id').lean();
      const applied = ownedJobs.length > 0 && await JobApplication.exists({
        candidateId: req.params.id,
        jobId: { $in: ownedJobs.map((job) => job._id) },
      });
      if (!applied) return res.status(403).json({ error: 'Candidate has not applied to one of your jobs' });
    }
    if (!profile.resume?.githubUsername) return res.status(422).json({ error: 'No GitHub handle on this resume', code: 'NO_GITHUB_HANDLE' });
    if (!profile.resume?.githubConfirmedAt) {
      return res.status(409).json({ error: 'Candidate must confirm the GitHub handle before analysis', code: 'GITHUB_HANDLE_UNCONFIRMED' });
    }
    if (!profile.resume?.skills?.length) return res.status(422).json({ error: 'No parsed skills to verify', code: 'NO_SKILLS' });

    const computedAt = profile.skillVerification?.computedAt;
    if (computedAt && Date.now() - new Date(computedAt).getTime() < VERIFY_COOLDOWN_MS) {
      return res.json({ candidateId: profile.candidateId, candidateCode: candidateCode(profile.candidateId), refreshed: false, skillVerification: profile.skillVerification });
    }
    try {
      await verifyProfileGithub(profile, { trigger: 'recruiter_refresh', actorId: req.user.sub });
    } catch (error) {
      const status = [400, 404, 429, 504].includes(error.status) ? error.status : 502;
      return res.status(status).json({ error: error.message || 'GitHub verification failed' });
    }
    res.json({ candidateId: profile.candidateId, candidateCode: candidateCode(profile.candidateId), refreshed: true, skillVerification: profile.skillVerification || null });
  } catch (e) { next(e); }
});

// Generate a feedback DRAFT for the recruiter to review/edit. Stores nothing and sends nothing.
router.post('/:id/feedback/preview', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const { jobId, decision, interviewNotes = '' } = req.body;
    if (!mongoose.isValidObjectId(jobId) || !DECISIONS.includes(decision)) {
      return res.status(400).json({ error: 'jobId and decision (selected|rejected) are required' });
    }
    const job = await Job.findById(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (req.user.role !== 'admin' && String(job.recruiterId) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'Not your job' });
    }
    const result = await previewFeedbackForCandidate({
      job,
      candidateId: req.params.id,
      decision,
      interviewNotes,
      actor: { id: req.user.sub, role: req.user.role },
    });
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.json({ text: result.text, hasCompletedInterview: Boolean(result.hasCompletedInterview) });
  } catch (e) {
    next(e);
  }
});

// Generate + store feedback after a decision (recruiter). Logic lives in services/feedbackService.js
// so the single and bulk (POST /api/jobs/:id/feedback/bulk) paths behave identically.
router.post('/:id/feedback', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const { jobId, decision, interviewNotes = '', text } = req.body; // `text` = recruiter-reviewed draft (optional)
    if (!mongoose.isValidObjectId(jobId) || !DECISIONS.includes(decision)) {
      return res.status(400).json({ error: 'jobId and decision (selected|rejected) are required' });
    }
    const job = await Job.findById(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (req.user.role !== 'admin' && String(job.recruiterId) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'Not your job' });
    }
    const actor = { id: req.user.sub, role: req.user.role };
    const result = await sendFeedbackToCandidate({
      job,
      candidateId: req.params.id,
      decision,
      interviewNotes,
      text,
      actor,
      replyTo: await replyToForActor(actor),
    });
    if (!result.ok) return res.status(result.status || 500).json({ error: result.error });
    res.status(201).json({ ...result.feedback, emailSent: result.emailSent });
  } catch (e) {
    next(e);
  }
});

// Candidate reads their own feedback; recruiters can read too
router.get('/:id/feedback', validId, async (req, res, next) => {
  try {
    const isSelf = String(req.user.sub) === req.params.id;
    if (!isSelf && !['recruiter', 'admin'].includes(req.user.role)) {
      return res.status(403).json({ error: 'Insufficient permissions' });
    }
    const filter = isSelf && ['recruiter', 'admin'].includes(req.user.role)
      ? (req.user.role === 'admin' ? {} : { recruiterId: req.user.sub })
      : {
          candidateId: req.params.id,
          ...(req.user.role === 'recruiter' ? { recruiterId: req.user.sub } : {}),
        };
    res.json(await Feedback.find(filter)
      .populate('jobId', 'title')
      .populate('candidateId', 'name email')
      .select('-recruiterId')
      .sort('-createdAt'));
  } catch (e) { next(e); }
});

// POST /api/candidates/purge-test-accounts - Recruiter/Admin one-click purge of automated/test probe candidate records
router.post('/purge-test-accounts', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const allCandidates = await User.find({ role: 'candidate' });
    const testEmailPatterns = [
      /@hirelens\.(test|dev)$/i,
      /@applicant\.org$/i,
      /@example\.invalid$/i,
      /@company\.invalid$/i,
      /^probe_cand_/i,
      /^cand_iv_/i,
      /^cand_resume_/i,
      /^cand_eval_/i,
      /^cand_gdpr_/i,
      /^cand_auto_/i,
      /^candidate_job_/i,
      /^candidate_test_/i,
      /^candidate_refresh_/i,
      /^cand_/i,
      /^test_/i,
      /^mock_/i,
    ];

    const testNamePatterns = [
      /^P5 Autonomous Engineer/i,
      /^Alex Algorithmic/i,
      /^Casey Architect/i,
      /^Morgan Freelance/i,
      /^Jordan Applicant/i,
      /^Robin Privacy/i,
      /^Test Candidate/i,
    ];

    const protectedEmails = new Set([
      'alex.rivera@example.com',
      'elena.rostova@example.com',
      'sarah.jenkins@gmail.com',
      'david.kim@gmail.com',
      'priya.sharma@gmail.com',
      'marcus.vance@gmail.com',
      'liam.oconnor@gmail.com',
      'maya.patel@gmail.com',
      'aman@gmail.com',
      'shyam@gmail.com',
      'jai@gmail.com',
      'kripalini@gmail.com',
    ]);

    const targetIds = [];
    for (const cand of allCandidates) {
      const email = (cand.email || '').toLowerCase();
      if (protectedEmails.has(email)) continue;

      const emailMatch = testEmailPatterns.some((p) => p.test(email));
      const nameMatch = testNamePatterns.some((p) => p.test(cand.name || ''));
      if (emailMatch || nameMatch) {
        targetIds.push(cand._id);
      }
    }

    if (targetIds.length > 0) {
      await Promise.all([
        User.deleteMany({ _id: { $in: targetIds } }),
        CandidateProfile.deleteMany({ candidateId: { $in: targetIds } }),
        JobApplication.deleteMany({ candidateId: { $in: targetIds } }),
        Interview.deleteMany({ candidateId: { $in: targetIds } }),
        Feedback.deleteMany({ candidateId: { $in: targetIds } }),
        ScoreRecord.deleteMany({ candidateId: { $in: targetIds } }),
        RefreshToken.deleteMany({ userId: { $in: targetIds } }),
      ]);
    }

    res.json({
      success: true,
      purgedCount: targetIds.length,
      message: `Successfully purged ${targetIds.length} test accounts.`,
    });
  } catch (e) {
    next(e);
  }
});

// DELETE /api/candidates/:id - Recruiter/Admin removes a candidate and cascades child records
router.delete('/:id', validId, requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const candidateId = req.params.id;
    const candidate = await User.findOne({ _id: candidateId, role: 'candidate' });
    if (!candidate) {
      return res.status(404).json({ error: 'Candidate account not found' });
    }

    try {
      const { removeResume } = require('../services/resumeObjectStorage');
      const profile = await CandidateProfile.findOne({ candidateId });
      if (profile?.resume?.storageKey) {
        await removeResume(profile.resume.storageKey).catch(() => {});
      }
    } catch {
      // Resume storage non-blocking
    }

    await Promise.all([
      User.deleteOne({ _id: candidateId }),
      CandidateProfile.deleteMany({ candidateId }),
      JobApplication.deleteMany({ candidateId }),
      Interview.deleteMany({ candidateId }),
      Feedback.deleteMany({ candidateId }),
      ScoreRecord.deleteMany({ candidateId }),
      RefreshToken.deleteMany({ userId: candidateId }),
    ]);

    res.json({ success: true, message: `Candidate ${candidate.name} and associated records removed successfully.` });
  } catch (e) {
    next(e);
  }
});

module.exports = router;