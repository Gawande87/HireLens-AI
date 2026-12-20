const express = require('express');
const mongoose = require('mongoose');
const { requireAuth, requireRole } = require('../middleware/authMiddleware');
const Job = require('../models/Job');
const ScoreRecord = require('../models/ScoreRecord');
const User = require('../models/User');
const JobApplication = require('../models/JobApplication');
const CandidateProfile = require('../models/CandidateProfile');
const { performBiasAudit } = require('../services/biasAuditEngine');
const { enqueueScreening, rescreenJob } = require('../services/screeningPipeline');
const { dropOverlappingSkills } = require('../services/screeningMetrics');
const { createResumeSnapshot } = require('../services/resumeForwarding');
const { notifyResumeForwarded } = require('../services/pipelineNotifications');
const { DECISIONS, MAX_BATCH, MAX_TEXT, previewFeedbackBatch, sendFeedbackBatch } = require('../services/Feedbackservice');

const router = express.Router();
router.use(requireAuth);

function normalizeSkills(skills) {
  if (!Array.isArray(skills)) return [];
  const seen = new Set();
  const result = [];
  for (const s of skills) {
    if (typeof s !== 'string') continue;
    const clean = s.trim();
    if (!clean) continue;
    const lower = clean.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      result.push(clean);
    }
  }
  return result.slice(0, 30);
}

async function ownJob(req, res) {
  if (!mongoose.isValidObjectId(req.params.id)) {
    res.status(400).json({ error: 'Invalid job id' });
    return null;
  }
  const job = await Job.findById(req.params.id);
  if (!job) { res.status(404).json({ error: 'Job not found' }); return null; }
  if (req.user.role !== 'admin' && String(job.recruiterId) !== String(req.user.sub)) {
    res.status(403).json({ error: 'Not your job' });
    return null;
  }
  return job;
}

function screeningSettingsError({ autoScreen, shortlistThreshold }) {
  if (autoScreen !== undefined && typeof autoScreen !== 'boolean') return 'autoScreen must be true or false';
  if (shortlistThreshold !== undefined && (!Number.isFinite(shortlistThreshold) || shortlistThreshold < 0 || shortlistThreshold > 100)) {
    return 'shortlistThreshold must be a number between 0 and 100';
  }
  return null;
}

router.post('/', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const {
      title,
      description = '',
      requiredSkills = [],
      niceToHaveSkills = [],
      department = 'Engineering',
      location = 'Remote',
      workplaceType = 'remote',
      seniority = 'mid',
      salaryRange = '',
      autoInterviewEnabled,
      autoInterviewThreshold,
      autoDecisionEnabled,
      autoOfferThreshold,
      codingDifficulty,
      orgId,
      autoScreen,
      shortlistThreshold,
    } = req.body;
    if (!title || typeof title !== 'string' || !title.trim()) {
      return res.status(400).json({ error: 'title is required' });
    }
    const screeningProblem = screeningSettingsError({ autoScreen, shortlistThreshold });
    if (screeningProblem) return res.status(400).json({ error: screeningProblem });

    let resolvedOrgId = orgId || null;
    if (!resolvedOrgId) {
      try {
        const Organization = require('../models/Organization');
        const org = await Organization.findOne({
          $or: [{ ownerId: req.user.sub }, { 'members.userId': req.user.sub }],
        }).select('_id');
        if (org) resolvedOrgId = org._id;
      } catch {
        // Non-blocking org resolution
      }
    }

    const job = await Job.create({
      recruiterId: req.user.sub,
      title: title.trim(),
      description: typeof description === 'string' ? description.slice(0, 4000) : '',
      requiredSkills: normalizeSkills(requiredSkills),
      niceToHaveSkills: dropOverlappingSkills(normalizeSkills(requiredSkills), normalizeSkills(niceToHaveSkills)),
      department: typeof department === 'string' ? department.slice(0, 80) : 'Engineering',
      location: typeof location === 'string' ? location.slice(0, 100) : 'Remote',
      workplaceType: ['remote', 'hybrid', 'on_site'].includes(workplaceType) ? workplaceType : 'remote',
      seniority: ['junior', 'mid', 'senior', 'lead', 'principal'].includes(seniority) ? seniority : 'mid',
      salaryRange: typeof salaryRange === 'string' ? salaryRange.slice(0, 60) : '',
      autoInterviewEnabled: typeof autoInterviewEnabled === 'boolean' ? autoInterviewEnabled : true,
      autoInterviewThreshold: typeof autoInterviewThreshold === 'number' ? Math.min(100, Math.max(0, autoInterviewThreshold)) : 60,
      autoDecisionEnabled: typeof autoDecisionEnabled === 'boolean' ? autoDecisionEnabled : false,
      autoOfferThreshold: typeof autoOfferThreshold === 'number' ? Math.min(100, Math.max(0, autoOfferThreshold)) : 75,
      codingDifficulty: ['easy', 'medium', 'hard'].includes(codingDifficulty) ? codingDifficulty : 'hard',
      orgId: resolvedOrgId,
      ...(autoScreen !== undefined && { autoScreen }),
      ...(shortlistThreshold !== undefined && { shortlistThreshold }),
    });
    res.status(201).json(job);
  } catch (e) { next(e); }
});

router.get('/', async (req, res, next) => {
  try {
    const filter = req.user.role === 'candidate'
      ? { status: 'open' }
      : req.user.role === 'admin' ? {} : { recruiterId: req.user.sub };

    if (req.query.search && typeof req.query.search === 'string') {
      const regex = new RegExp(req.query.search.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      filter.$or = [{ title: regex }, { department: regex }, { requiredSkills: regex }];
    }
    if (req.query.workplaceType && ['remote', 'hybrid', 'on_site'].includes(req.query.workplaceType)) {
      filter.workplaceType = req.query.workplaceType;
    }
    if (req.query.seniority && ['junior', 'mid', 'senior', 'lead', 'principal'].includes(req.query.seniority)) {
      filter.seniority = req.query.seniority;
    }

    const projection = req.user.role === 'candidate'
      ? '-recruiterId -webhookSecret -webhookUrl -orgId'
      : '-webhookSecret';
    const rawJobs = await Job.find(filter, projection).sort('-createdAt').lean();

    if (req.user.role === 'candidate') {
      const profile = await CandidateProfile.findOne({ candidateId: req.user.sub }).select('resume.skills github.skills').lean();
      const profileSkills = Array.isArray(profile?.resume?.skills) ? profile.resume.skills : [];
      const githubSkills = Array.isArray(profile?.github?.skills) ? profile.github.skills : [];
      const candSkills = [...new Set([...profileSkills, ...githubSkills])].map((s) => s.toLowerCase());

      const annotatedJobs = rawJobs.map((job) => {
        const reqSkills = Array.isArray(job.requiredSkills) ? job.requiredSkills : [];
        let matchScore = 0;
        if (reqSkills.length > 0 && candSkills.length > 0) {
          const matched = reqSkills.filter((rs) => candSkills.includes(rs.toLowerCase()));
          matchScore = Math.round((matched.length / reqSkills.length) * 100);
        } else if (reqSkills.length === 0) {
          matchScore = 100;
        }
        const threshold = typeof job.autoInterviewThreshold === 'number' ? job.autoInterviewThreshold : 60;
        return {
          ...job,
          matchScore,
          autoInterviewEligible: matchScore >= threshold,
        };
      });
      return res.json(annotatedJobs);
    }

    res.json(rawJobs);
  } catch (e) { next(e); }
});

router.get('/applications/mine', requireRole('candidate'), async (req, res, next) => {
  try {
    res.json(await JobApplication.find({ candidateId: req.user.sub })
      .populate('jobId', 'title description requiredSkills status department location workplaceType seniority salaryRange')
      .sort('-createdAt'));
  } catch (e) { next(e); }
});

router.post('/:id/applications', requireRole('candidate'), async (req, res, next) => {
  try {
    const profile = await CandidateProfile.findOne({ candidateId: req.user.sub });
    if (!profile || !profile.resume?.parsedAt) {
      return res.status(400).json({ error: 'Please upload your resume before applying to jobs' });
    }
    const job = await Job.findById(req.params.id);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (job.status !== 'open') return res.status(409).json({ error: 'This job is not accepting applications' });

    const application = await JobApplication.create({
      candidateId: req.user.sub,
      jobId: job._id,
      resumeForwardedAt: new Date(),
      resumeSnapshot: createResumeSnapshot(profile),
      stageHistory: [{ stage: 'applied', changedBy: req.user.sub, timestamp: new Date() }],
    });
    notifyResumeForwarded({ candidateId: req.user.sub, jobId: job._id })
      .catch((error) => console.warn(`[Notification] resume-forward notice failed (${error?.name || 'Error'})`));
    enqueueScreening(application._id); // background: score + shortlist flag; never blocks or changes status

    let autoInterviewId = null;
    if (job.autoInterviewEnabled !== false) {
      const profileSkills = Array.isArray(profile.resume?.skills) ? profile.resume.skills : [];
      const githubSkills = Array.isArray(profile.github?.skills) ? profile.github.skills : [];
      const candidateSkills = [...new Set([...profileSkills, ...githubSkills])];
      const reqSkills = Array.isArray(job.requiredSkills) ? job.requiredSkills : [];
      let matchScore = 100;
      if (reqSkills.length > 0) {
        const matched = reqSkills.filter((rs) => candidateSkills.some((cs) => cs.toLowerCase() === rs.toLowerCase()));
        matchScore = Math.round((matched.length / reqSkills.length) * 100);
      }
      const threshold = typeof job.autoInterviewThreshold === 'number' ? job.autoInterviewThreshold : 60;
      if (matchScore >= threshold) {
        try {
          const { createInterviewForApplication } = require('./interviewRoutes');
          const interview = await createInterviewForApplication({
            candidate: { _id: req.user.sub },
            job,
            application,
          });
          if (interview) {
            autoInterviewId = interview._id;
            application.status = 'interview';
            application.stageHistory = application.stageHistory || [];
            application.stageHistory.push({
              stage: 'interview',
              changedBy: job.recruiterId,
              note: `Auto-scheduled rigorous coding interview based on qualified resume match (${matchScore}% match vs ${threshold}% threshold).`,
              timestamp: new Date(),
            });
            await application.save();

            try {
              const candidateUser = await User.findById(req.user.sub).select('email name');
              const recruiterUser = await User.findById(job.recruiterId).select('email name');
              const notificationService = require('../services/notificationService');
              const appUrl = process.env.APP_URL || 'http://localhost:5173';
              const interviewUrl = `${appUrl}/interviews/${interview._id}`;

              notificationService.notifyStageChange({
                candidateEmail: candidateUser?.email || '',
                jobTitle: job.title || 'Position',
                previousStage: 'applied',
                newStage: 'interview',
                changedBy: 'HireLens AI Auto-Orchestrator',
                note: 'You have been automatically invited to complete the technical interview challenge.',
                webhookUrl: job.webhookUrl,
                webhookSecret: job.webhookSecret,
              }).catch(() => {});

              notificationService.notifyInterviewScheduled({
                candidateEmail: candidateUser?.email || '',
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
        } catch (autoErr) {
          console.warn(`[Auto-Interview] Scheduling failed: ${autoErr.message}`);
        }
      }
    }

    const appObj = application.toObject();
    if (autoInterviewId) {
      appObj.interviewId = autoInterviewId;
      appObj.autoScheduled = true;
    }
    res.status(201).json(appObj);
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ error: 'You already applied to this job' });
    next(error);
  }
});

router.get('/:id/applications', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const job = await ownJob(req, res);
    if (!job) return;
    const applications = await JobApplication.find({ jobId: job._id })
      .select('+screening +shortlistRecommended')
      .populate('candidateId', 'name email')
      .sort('-createdAt')
      .lean();
    const candidateIds = applications.map((application) => application.candidateId?._id).filter(Boolean);
    const profiles = await CandidateProfile.find({ candidateId: { $in: candidateIds } })
      .select('candidateId resume github')
      .lean();
    const profileByCandidate = new Map(profiles.map((profile) => [String(profile.candidateId), profile]));
    res.json(applications.map((application) => {
      const profile = profileByCandidate.get(String(application.candidateId?._id));
      const resume = profile?.resume;
      const resumeSnapshot = application.resumeSnapshot || (resume ? {
        skills: resume.skills || [],
        education: resume.education || [],
        experience: resume.experience || [],
        projects: resume.projects || [],
        githubUsername: resume.githubUsername || '',
        authenticityScore: resume.authenticityScore,
        parsingMode: resume.parsingMode,
        parsedAt: resume.parsedAt,
      } : null);
      return {
        ...application,
        parseStatus: resume?.parseStatus || (resume?.parsedAt ? 'parsed' : 'not_uploaded'),
        parseErrorCode: resume?.parseErrorCode || null,
        resumeSnapshot,
        resumeForwardedAt: application.resumeForwardedAt || (resumeSnapshot ? resume?.parsedAt || application.createdAt : null),
        github: profile?.github ? {
          ...profile.github,
          confirmed: Boolean(resume?.githubConfirmedAt && profile.github.confirmedAt),
        } : null,
      };
    }));
  } catch (e) { next(e); }
});

router.patch('/applications/:applicationId/status', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const { applicationId } = req.params;
    if (!mongoose.isValidObjectId(applicationId)) return res.status(400).json({ error: 'Invalid application id' });
    const allowed = ['applied', 'reviewing', 'interview', 'rejected', 'offered'];
    if (!allowed.includes(req.body.status)) return res.status(400).json({ error: 'Invalid application status' });
    const application = await JobApplication.findById(applicationId);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    const job = await Job.findById(application.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (req.user.role !== 'admin' && String(job.recruiterId) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'Not your job' });
    }
    const prevStage = application.status;
    application.status = req.body.status;
    application.stageHistory = application.stageHistory || [];
    application.stageHistory.push({
      stage: req.body.status,
      changedBy: req.user.sub,
      note: typeof req.body.note === 'string' ? req.body.note.slice(0, 500) : '',
      timestamp: new Date(),
    });
    await application.save();

    try {
      const candidateUser = await User.findById(application.candidateId).select('email name');
      const notificationService = require('../services/notificationService');
      notificationService.notifyStageChange({
        candidateEmail: candidateUser?.email || '',
        jobTitle: job.title || 'Position',
        previousStage: prevStage || 'applied',
        newStage: req.body.status,
        changedBy: req.user.email || req.user.sub,
        note: typeof req.body.note === 'string' ? req.body.note : '',
        webhookUrl: job.webhookUrl,
        webhookSecret: job.webhookSecret,
      }).catch((err) => console.warn(`[Notification] Failed to dispatch stage change notice: ${err.message}`));
    } catch {
      // Non-blocking notification dispatch
    }

    res.json(application);
  } catch (e) { next(e); }
});

// GET /api/jobs/applications/:id/offer-letter (Candidate or recruiter downloads vector PDF offer letter)
router.get('/applications/:id/offer-letter', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid application id' });
    let application = await JobApplication.findById(req.params.id).populate('jobId', 'title department salaryRange recruiterId');
    if (!application) {
      application = await JobApplication.findOne({
        $or: [
          { candidateId: req.user.sub, jobId: req.params.id },
          { _id: req.params.id },
        ],
      }).populate('jobId', 'title department salaryRange recruiterId');
    }
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const isCandidate = String(application.candidateId) === String(req.user.sub);
    const isRecruiter = ['recruiter', 'admin'].includes(req.user.role);
    if (!isCandidate && !isRecruiter) {
      return res.status(403).json({ error: 'Not authorized to download this offer letter' });
    }

    if (application.status !== 'offered') {
      return res.status(400).json({ error: 'Offer letter is only available for applications in "offered" status' });
    }

    const candidateUser = await User.findById(application.candidateId).select('name email');
    const { generateOfferLetterPDF } = require('../services/pdfService');
    const pdfBuffer = await generateOfferLetterPDF({
      candidateName: candidateUser?.name || 'Valued Candidate',
      jobTitle: application.jobId?.title || 'Software Engineer',
      department: application.jobId?.department || 'Engineering',
      salary: application.jobId?.salaryRange || '$145,000 / year',
    });

    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader('Content-Disposition', `inline; filename="${(application.jobId?.title || 'Offer').replace(/[^a-zA-Z0-9_-]/g, '_')}_Offer_Letter.pdf"`);
    res.send(pdfBuffer);
  } catch (e) { next(e); }
});

// POST /api/jobs/applications/:id/appeal (Candidate appeals an adverse rejection decision)
router.post('/applications/:id/appeal', requireRole('candidate'), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid application id' });
    const application = await JobApplication.findById(req.params.id);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    if (String(application.candidateId) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'You can only appeal your own applications' });
    }
    if (application.status !== 'rejected') {
      return res.status(400).json({ error: 'Only rejected applications can be appealed' });
    }
    const reason = typeof req.body.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length < 10 || reason.length > 1000) {
      return res.status(400).json({ error: 'Appeal reason must be between 10 and 1000 characters' });
    }
    application.appealStatus = 'requested';
    application.appealReason = reason;
    application.appealedAt = new Date();
    application.appealSubmittedAt = application.appealedAt;
    application.stageHistory = application.stageHistory || [];
    application.stageHistory.push({
      stage: 'rejected',
      changedBy: req.user.sub,
      note: `Adverse action appeal filed: "${reason.slice(0, 200)}"`,
      timestamp: new Date(),
    });
    await application.save();

    try {
      const candidateUser = await User.findById(req.user.sub).select('email name');
      const parentJob = await Job.findById(application.jobId).select('title webhookUrl webhookSecret');
      const notificationService = require('../services/notificationService');
      notificationService.notifyAppealSubmitted({
        candidateEmail: candidateUser?.email || '',
        jobTitle: parentJob?.title || 'Position',
        appealReason: reason,
        webhookUrl: parentJob?.webhookUrl,
        webhookSecret: parentJob?.webhookSecret,
      }).catch((err) => console.warn(`[Notification] Failed to dispatch appeal notice: ${err.message}`));
    } catch {
      // Non-blocking notification dispatch
    }

    res.status(201).json(application);
  } catch (e) { next(e); }
});

// PATCH /api/jobs/applications/:id/review-appeal (Recruiter human review on appeal)
router.patch('/applications/:id/review-appeal', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid application id' });
    const application = await JobApplication.findById(req.params.id);
    if (!application) return res.status(404).json({ error: 'Application not found' });
    const job = await Job.findById(application.jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (req.user.role !== 'admin' && String(job.recruiterId) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'Not your job' });
    }
    if (application.appealStatus !== 'requested') {
      return res.status(400).json({ error: 'No pending appeal for this application' });
    }
    const notes = typeof req.body.notes === 'string' ? req.body.notes.trim() : '';
    const decision = req.body.decision || req.body.action;
    const isApproval = decision === 'approve' || req.body.status === 'interview';

    application.appealStatus = 'reviewed';
    application.humanReviewerId = req.user.sub;
    application.humanReviewNotes = notes;
    application.reviewedAt = new Date();
    application.stageHistory = application.stageHistory || [];

    if (isApproval) {
      const prevStage = application.status;
      const newStage = req.body.newStage || 'interview';
      application.status = newStage;
      application.stageHistory.push({
        stage: newStage,
        changedBy: req.user.sub,
        note: notes ? `Appeal approved: ${notes}` : 'Appeal approved by hiring committee.',
        timestamp: new Date(),
      });
      await application.save();

      // Synchronize feedback
      const Feedback = require('../models/Feedback');
      await Feedback.findOneAndUpdate(
        { candidateId: application.candidateId, jobId: job._id },
        {
          recruiterId: req.user.sub,
          decision: 'advance',
          text: notes ? `Appeal approved: ${notes}` : 'Candidate appeal approved for continued interview review.',
        }
      ).catch(() => {});

      try {
        const candidateUser = await User.findById(application.candidateId).select('email name');
        const notificationService = require('../services/notificationService');
        notificationService.notifyStageChange({
          candidateEmail: candidateUser?.email || '',
          jobTitle: job.title || 'Position',
          previousStage: prevStage || 'rejected',
          newStage,
          changedBy: req.user.email || req.user.sub,
          note: notes ? `Appeal approved: ${notes}` : 'Your appeal has been approved by the hiring committee.',
          applicationId: application._id,
          webhookUrl: job.webhookUrl,
          webhookSecret: job.webhookSecret,
        }).catch(() => {});
      } catch {}
    } else {
      application.stageHistory.push({
        stage: 'rejected',
        changedBy: req.user.sub,
        note: notes ? `Appeal determination confirmed rejection: ${notes}` : 'Appeal reviewed and initial determination confirmed.',
        timestamp: new Date(),
      });
      await application.save();
    }

    res.json(application);
  } catch (e) { next(e); }
});

// DELETE /api/jobs/applications/:id (Candidate withdraws their pending application)
router.delete('/applications/:id', async (req, res, next) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) return res.status(400).json({ error: 'Invalid application id' });
    const application = await JobApplication.findById(req.params.id);
    if (!application) return res.status(404).json({ error: 'Application not found' });

    const isApplicant = String(application.candidateId) === String(req.user.sub);
    const isAdmin = req.user.role === 'admin';
    if (!isApplicant && !isAdmin) {
      return res.status(403).json({ error: 'You can only withdraw your own applications' });
    }

    if (application.status === 'offered') {
      return res.status(400).json({ error: 'Cannot withdraw an application after an offer has been extended' });
    }

    await JobApplication.deleteOne({ _id: application._id });
    res.json({ message: 'Application withdrawn successfully' });
  } catch (e) { next(e); }
});

router.patch('/:id', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const job = await ownJob(req, res);
    if (!job) return;
    const allowed = new Set([
      'title', 'description', 'requiredSkills', 'niceToHaveSkills', 'status', 'department', 'location',
      'workplaceType', 'seniority', 'salaryRange', 'autoInterviewEnabled',
      'autoInterviewThreshold', 'autoDecisionEnabled', 'autoOfferThreshold', 'codingDifficulty',
      'autoScreen', 'shortlistThreshold', 'webhookUrl', 'webhookSecret',
    ]);
    if (!req.body || Object.keys(req.body).some((key) => !allowed.has(key))) {
      return res.status(400).json({ error: 'Unsupported job fields' });
    }
    if (req.body.title !== undefined && (typeof req.body.title !== 'string' || !req.body.title.trim() || req.body.title.length > 120)) {
      return res.status(400).json({ error: 'title must be 1-120 characters' });
    }
    if (req.body.description !== undefined && (typeof req.body.description !== 'string' || req.body.description.length > 4000)) {
      return res.status(400).json({ error: 'description must be at most 4000 characters' });
    }
    if (req.body.requiredSkills !== undefined) {
      if (!Array.isArray(req.body.requiredSkills) || req.body.requiredSkills.length > 100 || req.body.requiredSkills.some((skill) => typeof skill !== 'string' || skill.length > 120)) {
        return res.status(400).json({ error: 'requiredSkills must be a list of up to 100 short text values' });
      }
      req.body.requiredSkills = normalizeSkills(req.body.requiredSkills);
    }
    if (req.body.niceToHaveSkills !== undefined) {
      if (!Array.isArray(req.body.niceToHaveSkills) || req.body.niceToHaveSkills.length > 100
        || req.body.niceToHaveSkills.some((skill) => typeof skill !== 'string' || skill.length > 120)) {
        return res.status(400).json({ error: 'niceToHaveSkills must be a list of up to 100 short text values' });
      }
    }
    if (req.body.requiredSkills !== undefined || req.body.niceToHaveSkills !== undefined) {
      const required = req.body.requiredSkills ?? normalizeSkills(job.requiredSkills);
      req.body.niceToHaveSkills = dropOverlappingSkills(
        required,
        normalizeSkills(req.body.niceToHaveSkills ?? job.niceToHaveSkills)
      );
    }
    if (req.body.status !== undefined && !['open', 'closed'].includes(req.body.status)) {
      return res.status(400).json({ error: 'status must be open or closed' });
    }
    const settingsProblem = screeningSettingsError(req.body);
    if (settingsProblem) return res.status(400).json({ error: settingsProblem });
    if (req.body.webhookUrl) {
      const { isSafeWebhookUrl } = require('../services/notificationService');
      const check = isSafeWebhookUrl(req.body.webhookUrl);
      if (!check.safe) return res.status(400).json({ error: `webhookUrl rejected: ${check.reason}` });
    }
    if (req.body.webhookSecret !== undefined && (typeof req.body.webhookSecret !== 'string' || req.body.webhookSecret.length > 200)) {
      return res.status(400).json({ error: 'webhookSecret must be up to 200 characters' });
    }
    if (req.body.workplaceType !== undefined && !['remote', 'hybrid', 'on_site'].includes(req.body.workplaceType)) {
      return res.status(400).json({ error: 'workplaceType must be remote, hybrid, or on_site' });
    }
    if (req.body.seniority !== undefined && !['junior', 'mid', 'senior', 'lead', 'principal'].includes(req.body.seniority)) {
      return res.status(400).json({ error: 'seniority must be junior, mid, senior, lead, or principal' });
    }
    if (req.body.autoInterviewThreshold !== undefined) {
      req.body.autoInterviewThreshold = Math.min(100, Math.max(0, Number(req.body.autoInterviewThreshold) || 60));
    }
    if (req.body.autoOfferThreshold !== undefined) {
      req.body.autoOfferThreshold = Math.min(100, Math.max(0, Number(req.body.autoOfferThreshold) || 75));
    }
    if (req.body.codingDifficulty !== undefined && !['easy', 'medium', 'hard'].includes(req.body.codingDifficulty)) {
      req.body.codingDifficulty = 'hard';
    }
    if (req.body.department !== undefined && (typeof req.body.department !== 'string' || req.body.department.length > 80)) {
      return res.status(400).json({ error: 'department must be up to 80 characters' });
    }
    if (req.body.location !== undefined && (typeof req.body.location !== 'string' || req.body.location.length > 100)) {
      return res.status(400).json({ error: 'location must be up to 100 characters' });
    }
    if (req.body.salaryRange !== undefined && (typeof req.body.salaryRange !== 'string' || req.body.salaryRange.length > 60)) {
      return res.status(400).json({ error: 'salaryRange must be up to 60 characters' });
    }
    Object.assign(job, req.body);
    await job.save();
    res.json(job);
  } catch (e) { next(e); }
});

// Persist a score returned by POST /api/ai/score/candidate
router.post('/:id/scores', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const job = await ownJob(req, res);
    if (!job) return;
    const { candidateId, weightedScore, breakdown, weights, explanation, biasAuditFlags } = req.body;
    if (!mongoose.isValidObjectId(candidateId) || typeof weightedScore !== 'number' || !breakdown) {
      return res.status(400).json({ error: 'candidateId, weightedScore and breakdown are required' });
    }
    if (!Number.isFinite(weightedScore) || weightedScore < 0 || weightedScore > 100) {
      return res.status(400).json({ error: 'weightedScore must be between 0 and 100' });
    }
    const candidate = await User.findOne({ _id: candidateId, role: 'candidate' }).select('_id');
    if (!candidate) return res.status(404).json({ error: 'Candidate not found' });
    const hasApplied = await JobApplication.exists({ candidateId, jobId: job._id });
    if (!hasApplied) {
      return res.status(403).json({ error: 'Candidate has not applied to this job' });
    }
    const rec = await ScoreRecord.create({
      candidateId, jobId: job._id, weightedScore, breakdown, weights, explanation, biasAuditFlags,
      biasAuditStatus: 'not_performed',
    });
    res.status(201).json(rec);
  } catch (e) { next(e); }
});

router.post('/:jobId/candidates/:candidateId/score', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const { jobId, candidateId } = req.params;
    if (!mongoose.isValidObjectId(jobId) || !mongoose.isValidObjectId(candidateId)) {
      return res.status(400).json({ error: 'Invalid job or candidate id' });
    }
    const job = await Job.findById(jobId);
    if (!job) return res.status(404).json({ error: 'Job not found' });
    if (req.user.role !== 'admin' && String(job.recruiterId) !== String(req.user.sub)) {
      return res.status(403).json({ error: 'Not your job' });
    }
    const score = Number(req.body?.weightedScore);
    if (!Number.isFinite(score) || score < 0 || score > 100) {
      return res.status(400).json({ error: 'weightedScore must be between 0 and 100' });
    }
    if (req.body?.notes !== undefined && (typeof req.body.notes !== 'string' || req.body.notes.length > 2000)) {
      return res.status(400).json({ error: 'notes must be text up to 2000 characters' });
    }
    const application = await JobApplication.exists({ candidateId, jobId });
    if (!application) return res.status(403).json({ error: 'Candidate has not applied to this job' });
    const record = await ScoreRecord.create({
      candidateId,
      jobId,
      source: 'manual',
      scoredBy: req.user.sub,
      weightedScore: score,
      notes: req.body.notes?.trim() ? [req.body.notes.trim()] : [],
      scoreVersion: '2.0.0',
    });
    res.status(201).json(record);
  } catch (e) { next(e); }
});

// Ranked candidates: GET /api/jobs/:id/candidates?sort=score|name&minScore=60
// Re-run automated screening: unscreened/failed applications by default, all with ?force=true
// (use force after changing a job's required skills).
router.post('/:id/rescreen', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const job = await ownJob(req, res);
    if (!job) return;
    const queued = await rescreenJob(job._id, { force: req.query.force === 'true' });
    res.status(202).json({ queued });
  } catch (e) { next(e); }
});

// Recruiter review queue: applications the screener recommends, best first. Recommendation only.
router.get('/:id/shortlist', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const job = await ownJob(req, res);
    if (!job) return;
    const apps = await JobApplication.find({ jobId: job._id, shortlistRecommended: true, status: { $in: ['applied', 'reviewing'] } })
      .select('+screening')
      .populate('candidateId', 'name email')
      .lean();
    const shortlist = apps
      .map((a) => ({
        applicationId: a._id,
        candidateId: a.candidateId?._id,
        name: a.candidateId?.name || 'Unknown',
        email: a.candidateId?.email || '',
        weightedScore: a.screening?.weightedScore ?? null,
        status: a.status,
      }))
      .sort((a, b) => (b.weightedScore ?? 0) - (a.weightedScore ?? 0));
    res.json({ job: { id: job._id, title: job.title }, threshold: job.shortlistThreshold ?? 70, shortlist });
  } catch (e) { next(e); }
});

// Shared validation for the bulk preview/send bodies. Returns an error string or null.
function bulkFeedbackBodyError({ candidateIds, decision, interviewNotes = '' }) {
  if (!DECISIONS.includes(decision)) return 'decision must be selected or rejected';
  if (!Array.isArray(candidateIds) || candidateIds.length === 0) return 'candidateIds must be a non-empty array';
  if (candidateIds.length > MAX_BATCH) return `At most ${MAX_BATCH} candidates per request`;
  if (!candidateIds.every((id) => mongoose.isValidObjectId(id))) return 'candidateIds contains an invalid id';
  if (typeof interviewNotes !== 'string' || interviewNotes.length > 3000) return 'interviewNotes must be a string up to 3000 characters';
  return null;
}

// Generate drafts for several candidates so the recruiter can review/edit them. Stores and sends nothing.
router.post('/:id/feedback/bulk/preview', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const job = await ownJob(req, res);
    if (!job) return;
    const problem = bulkFeedbackBodyError(req.body || {});
    if (problem) return res.status(400).json({ error: problem });
    const { candidateIds, decision, interviewNotes = '' } = req.body;
    res.json(await previewFeedbackBatch({
      job, candidateIds, decision, interviewNotes, actor: { id: req.user.sub, role: req.user.role },
    }));
  } catch (e) {
    next(e);
  }
});

// Store + email feedback to several candidates of one job in a single request.
// Body: { candidateIds: [..up to 50], decision: 'selected'|'rejected', interviewNotes?, texts? }
//   texts = { [candidateId]: reviewedText } sends the recruiter's edited wording; others get generated text.
// Responds with per-candidate results; one failure never stops the others.
const activeFeedbackBatches = new Set(); // blocks a double-click from emailing everyone twice
router.post('/:id/feedback/bulk', requireRole('recruiter', 'admin'), async (req, res, next) => {
  let lockKey = null;
  try {
    const job = await ownJob(req, res);
    if (!job) return;
    const { candidateIds, decision, interviewNotes = '', texts = {} } = req.body || {};
    const problem = bulkFeedbackBodyError(req.body || {});
    if (problem) return res.status(400).json({ error: problem });
    // Optional recruiter-reviewed drafts: { [candidateId]: text }. Only ids in this batch are allowed.
    if (texts === null || typeof texts !== 'object' || Array.isArray(texts)) {
      return res.status(400).json({ error: 'texts must be an object keyed by candidate id' });
    }
    const allowed = new Set(candidateIds.map(String));
    for (const [id, value] of Object.entries(texts)) {
      if (!allowed.has(id)) return res.status(400).json({ error: 'texts contains an id that is not in candidateIds' });
      if (typeof value !== 'string' || !value.trim() || value.length > MAX_TEXT) {
        return res.status(400).json({ error: `Each feedback text must be 1-${MAX_TEXT} characters` });
      }
    }

    lockKey = `${req.user.sub}:${job._id}`;
    if (activeFeedbackBatches.has(lockKey)) {
      lockKey = null; // not ours to release
      return res.status(429).json({ error: 'A feedback batch for this job is already being sent. Please wait for it to finish.' });
    }
    activeFeedbackBatches.add(lockKey);

    const summary = await sendFeedbackBatch({
      job,
      candidateIds,
      decision,
      interviewNotes,
      texts,
      actor: { id: req.user.sub, role: req.user.role },
    });
    res.json(summary);
  } catch (e) {
    next(e);
  } finally {
    if (lockKey) activeFeedbackBatches.delete(lockKey);
  }
});

router.get('/:id/candidates', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const job = await ownJob(req, res);
    if (!job) return;

    const applications = await JobApplication.find({ jobId: job._id }).select('candidateId status').lean();
    const candidateIds = applications.map((application) => application.candidateId);
    const records = await ScoreRecord.find({ jobId: job._id, candidateId: { $in: candidateIds } }).sort('-createdAt').lean();
    const autoByCandidate = new Map();
    const manualByCandidate = new Map();
    for (const record of records) {
      const key = String(record.candidateId);
      if (record.source === 'auto' && !autoByCandidate.has(key)) autoByCandidate.set(key, record);
      if (record.source === 'manual' && !manualByCandidate.has(key)) manualByCandidate.set(key, record);
    }

    const users = await User.find({ _id: { $in: candidateIds } }).select('name email').lean();
    const byId = new Map(users.map((u) => [String(u._id), u]));
    const profiles = await CandidateProfile.find({ candidateId: { $in: candidateIds } })
      .select('candidateId resume github')
      .lean();
    const profileById = new Map(profiles.map((profile) => [String(profile.candidateId), profile]));

    const minScore = req.query.minScore === undefined ? 0 : Number(req.query.minScore);
    if (!Number.isFinite(minScore) || minScore < 0 || minScore > 100) {
      return res.status(400).json({ error: 'minScore must be between 0 and 100' });
    }
    let rows = applications.map((application) => {
      const candidateId = String(application.candidateId);
      const auto = autoByCandidate.get(candidateId);
      const manual = manualByCandidate.get(candidateId);
      const profile = profileById.get(candidateId);
      const breakdown = auto?.breakdown || {};
      const weights = auto?.weights || {};
      const applicationWeights = Object.fromEntries(
        Object.entries(weights).filter(([key]) => key !== 'interview' && key !== 'githubVerification')
      );
      const weightTotal = Object.values(applicationWeights).reduce((sum, value) => sum + Number(value || 0), 0);
      const applicationScore = weightTotal > 0
        ? Object.entries(applicationWeights).reduce(
          (sum, [key, weight]) => sum + Number(breakdown[key] || 0) * (Number(weight) / weightTotal),
          0
        )
        : null;
      const interviewScore = breakdown.interview ?? null;
      return {
        candidateId: application.candidateId,
        name: byId.get(candidateId)?.name || 'Unknown',
        email: byId.get(candidateId)?.email || '',
        applicationStatus: application.status,
        parseStatus: profile?.resume?.parseStatus || 'queued',
        parseErrorCode: profile?.resume?.parseErrorCode || null,
        resume: profile?.resume ? {
          skills: profile.resume.skills || [],
          education: profile.resume.education || [],
          experience: profile.resume.experience || [],
          projects: profile.resume.projects || [],
          githubUsername: profile.resume.githubUsername || '',
          authenticityScore: profile.resume.authenticityScore,
          parsingMode: profile.resume.parsingMode,
          parsedAt: profile.resume.parsedAt,
        } : null,
        github: profile?.github ? {
          ...profile.github,
          confirmed: Boolean(profile.resume?.githubConfirmedAt && profile.github.confirmedAt),
        } : null,
        applicationScore: applicationScore === null ? null : Math.round(applicationScore * 100) / 100,
        interviewScore,
        compositeScore: auto?.weightedScore ?? null,
        recruiterScore: manual?.weightedScore ?? null,
        manualNotes: manual?.notes || [],
        breakdown,
        explanation: auto?.explanation,
        biasAuditStatus: auto?.biasAuditStatus || 'not_performed',
        scoredAt: auto?.createdAt || null,
      };
    }).filter((row) => row.compositeScore === null || row.compositeScore >= minScore);

    rows.sort(req.query.sort === 'name'
      ? (a, b) => a.name.localeCompare(b.name)
      : (a, b) => (b.compositeScore ?? -1) - (a.compositeScore ?? -1));

    res.json({ job: { id: job._id, title: job.title }, candidates: rows });
  } catch (e) { next(e); }
});

// GET /api/jobs/:id/bias-audit (NYC Local Law 144 AEDT Bias Audit Certificate)
router.get('/:id/bias-audit', requireRole('recruiter', 'admin'), async (req, res, next) => {
  try {
    const job = await ownJob(req, res);
    if (!job) return;
    const audit = await performBiasAudit(job._id);
    res.json(audit);
  } catch (e) { next(e); }
});

module.exports = router;
