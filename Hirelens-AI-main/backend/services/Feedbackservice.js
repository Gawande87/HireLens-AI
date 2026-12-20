const mongoose = require('mongoose');
const ScoreRecord = require('../models/ScoreRecord');
const Interview = require('../models/Interview');
const Feedback = require('../models/Feedback');
const JobApplication = require('../models/JobApplication');
const User = require('../models/User');
const CandidateProfile = require('../models/CandidateProfile');
const { sendMail, buildFeedbackEmail } = require('./Mailer');

const base = (process.env.AI_SERVICE_URL || 'http://localhost:8000').replace(/\/+$/, '');
const AI_SERVICE_URL = base.endsWith('/ai') ? base : `${base}/ai`;

const DECISIONS = ['selected', 'rejected'];
const MAX_BATCH = 50;
const MAX_TEXT = 4000;
const DEFAULT_CONCURRENCY = 3;

function generateFallbackFeedback(jobTitle, decision, interviewNotes, hasCompletedInterview = false) {
  if (hasCompletedInterview) {
    if (decision === 'selected') {
      return `Thank you for taking the time to complete your technical interview for the ${jobTitle} position. The hiring team was impressed with your technical problem solving and communication. ${interviewNotes ? `In particular: ${interviewNotes}. ` : ''}We look forward to moving forward with the next steps in our hiring process.`;
    }
    return `Thank you for interviewing for the ${jobTitle} role. We appreciated the opportunity to review your technical work and discussion. ${interviewNotes ? `The team noted: ${interviewNotes}. ` : ''}While we have decided not to advance your candidacy at this time, we encourage you to keep developing your portfolio and consider future openings with us.`;
  }
  // Application / CV screening stage - candidate has not completed an interview
  if (decision === 'selected') {
    return `Thank you for applying for the ${jobTitle} position. Following our review of your application, resume credentials, and technical background, we are pleased to advance you to the next stage of our recruitment process. ${interviewNotes ? `Notes: ${interviewNotes}. ` : ''}Our team will be in touch shortly with interview scheduling details.`;
  }
  return `Thank you for your interest in the ${jobTitle} position. After reviewing your resume and technical qualifications against our current requirements, we have decided to move forward with other candidates whose profiles align more closely with our immediate needs. ${interviewNotes ? `Notes: ${interviewNotes}. ` : ''}We appreciate your time and wish you success in your job search.`;
}

/** Recruiter-edited text: a trimmed string of 1..MAX_TEXT characters, else null. */
function cleanText(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text && text.length <= MAX_TEXT ? text : null;
}

/**
 * Verify the recruiter may write to this candidate, then return the feedback text: either the
 * recruiter-supplied `provided` text (no AI call), or a freshly generated draft. Writes nothing.
 * Never throws; failures are { ok:false, status, error }.
 */
async function buildFeedbackText({ job, candidateId, decision, interviewNotes = '', actor, provided }) {
  if (!mongoose.isValidObjectId(candidateId)) return { ok: false, candidateId, status: 400, error: 'Invalid candidate id' };
  const hasProvided = provided !== undefined && provided !== null;
  const edited = hasProvided ? cleanText(provided) : null;
  if (hasProvided && !edited) {
    return { ok: false, candidateId: String(candidateId), status: 400, error: `Feedback text must be 1-${MAX_TEXT} characters` };
  }
  const isAdmin = actor.role === 'admin';

  const [application, score, profile] = await Promise.all([
    JobApplication.findOne({ candidateId, jobId: job._id }),
    ScoreRecord.findOne({ candidateId, jobId: job._id }).sort('-createdAt'),
    CandidateProfile.findOne({ candidateId }).select('uploadedBy'),
  ]);
  const interview = await Interview.findOne({
    candidateId,
    ...(isAdmin ? {} : { recruiterId: actor.id }),
    status: 'completed',
  }).sort('-completedAt');
  const hasInterviewForJob = await Interview.exists({
    candidateId,
    ...(isAdmin ? {} : { recruiterId: actor.id }),
    jobTitle: job.title,
  });
  const isUploadedByRecruiter = profile && String(profile.uploadedBy) === String(actor.id);
  if (!(application || hasInterviewForJob || score || isUploadedByRecruiter)) {
    return { ok: false, candidateId: String(candidateId), status: 404, error: 'Candidate has not applied or been evaluated for this job' };
  }
  if (edited) return { ok: true, candidateId: String(candidateId), text: edited, edited: true };

  const breakdown = score?.breakdown
    ? (score.breakdown.toObject ? score.breakdown.toObject() : score.breakdown)
    : null;
  const hasCompletedInterview = Boolean(interview);

  let feedbackText;
  try {
    const aiRes = await fetch(`${AI_SERVICE_URL}/feedback/generate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Secret': process.env.INTERNAL_SERVICE_KEY || 'hirelens-internal-shared-secret-dev',
      },
      body: JSON.stringify({
        jobTitle: job.title,
        decision,
        breakdown,
        interviewNotes: String(interviewNotes).slice(0, 3000),
        hasCompletedInterview,
      }),
      signal: AbortSignal.timeout(Number(process.env.FEEDBACK_AI_TIMEOUT_MS) || 20000),
    });
    const body = await aiRes.json().catch(() => ({}));
    if (aiRes.ok && typeof body.feedback === 'string' && body.feedback.trim()) {
      feedbackText = body.feedback.trim();
      // If the candidate never completed an interview, purge hallucinated interview phrases.
      if (!hasCompletedInterview && (/throughout\s+(?:the|your)\s+interview/i.test(feedbackText) || /during\s+(?:the|your)\s+interview/i.test(feedbackText))) {
        feedbackText = generateFallbackFeedback(job.title, decision, interviewNotes, false);
      }
    } else {
      feedbackText = generateFallbackFeedback(job.title, decision, interviewNotes, hasCompletedInterview);
    }
  } catch {
    feedbackText = generateFallbackFeedback(job.title, decision, interviewNotes, hasCompletedInterview);
  }
  return { ok: true, candidateId: String(candidateId), text: feedbackText, edited: false, hasCompletedInterview };
}

/** Generate a draft for ONE candidate. Stores nothing and sends nothing. */
async function previewFeedbackForCandidate(params) {
  try {
    return await buildFeedbackText({ ...params, provided: undefined });
  } catch (error) {
    console.error('[feedbackService] preview failure:', error.name);
    return { ok: false, candidateId: String(params.candidateId), status: 500, error: 'Unexpected error while generating feedback' };
  }
}

/**
 * Store and email feedback for ONE candidate on ONE job. Uses `text` (recruiter-reviewed) when given,
 * otherwise generates it. Never throws: failures are { ok:false, status, error } so batches keep going.
 */
async function sendFeedbackToCandidate({ job, candidateId, decision, interviewNotes = '', actor, replyTo, text }) {
  try {
    const built = await buildFeedbackText({ job, candidateId, decision, interviewNotes, actor, provided: text });
    if (!built.ok) return built;

    const replaced = Boolean(await Feedback.exists({ candidateId, jobId: job._id }));
    const fb = await Feedback.findOneAndUpdate(
      { candidateId, jobId: job._id },
      { recruiterId: actor.id, decision, text: built.text },
      { new: true, upsert: true, setDefaultsOnInsert: true }
    );

    // Email failure never blocks the stored feedback.
    const candidateUser = await User.findById(candidateId).select('name email').lean();
    const emailResult = await sendMail({
      to: candidateUser?.email,
      replyTo,
      ...buildFeedbackEmail({ candidateName: candidateUser?.name, jobTitle: job.title, decision, text: built.text }),
    });

    return { ok: true, candidateId: String(candidateId), feedback: fb.toObject(), emailSent: emailResult.sent, emailReason: emailResult.reason, replaced, edited: Boolean(built.edited) };
  } catch (error) {
    console.error('[feedbackService] unexpected failure:', error.name);
    return { ok: false, candidateId: String(candidateId), status: 500, error: 'Unexpected error while sending feedback' };
  }
}

/** Reply-To for a sender, from their account email. */
async function replyToForActor(actor) {
  const user = await User.findById(actor.id).select('name email').lean();
  return user?.email ? { name: user.name, address: user.email } : undefined;
}

/** Run `task(id)` over ids with limited concurrency, preserving input order. */
async function mapLimited(ids, concurrency, task) {
  const results = new Array(ids.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < ids.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await task(ids[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, ids.length) }, worker));
  return results;
}

/** Generate drafts for many candidates so the recruiter can review/edit them. Stores and sends nothing. */
async function previewFeedbackBatch({ job, candidateIds, decision, interviewNotes = '', actor, concurrency = DEFAULT_CONCURRENCY }) {
  const ids = [...new Set(candidateIds.map(String))];
  const results = await mapLimited(ids, concurrency, (candidateId) =>
    previewFeedbackForCandidate({ job, candidateId, decision, interviewNotes, actor }));
  const validIds = ids.filter((id) => mongoose.isValidObjectId(id));
  const users = validIds.length ? await User.find({ _id: { $in: validIds } }).select('name').lean() : [];
  const names = new Map(users.map((u) => [String(u._id), u.name]));
  return {
    drafts: results.map((r) => (r.ok
      ? { candidateId: r.candidateId, name: names.get(r.candidateId) || '', ok: true, text: r.text }
      : { candidateId: r.candidateId, name: names.get(r.candidateId) || '', ok: false, error: r.error })),
  };
}

/**
 * Send feedback to many candidates with limited concurrency. `texts` ({ [candidateId]: reviewedText }) uses
 * recruiter-edited drafts; candidates without an entry get freshly generated text. One failure never stops the rest.
 */
async function sendFeedbackBatch({ job, candidateIds, decision, interviewNotes = '', actor, texts = {}, concurrency = DEFAULT_CONCURRENCY }) {
  const ids = [...new Set(candidateIds.map(String))];
  const replyTo = await replyToForActor(actor);
  const results = await mapLimited(ids, concurrency, (candidateId) =>
    sendFeedbackToCandidate({ job, candidateId, decision, interviewNotes, actor, replyTo, text: texts[candidateId] }));

  const succeeded = results.filter((r) => r.ok).length;
  return {
    total: ids.length,
    succeeded,
    failed: ids.length - succeeded,
    emailed: results.filter((r) => r.ok && r.emailSent).length,
    results: results.map((r) => (r.ok
      ? { candidateId: r.candidateId, ok: true, emailSent: r.emailSent, emailReason: r.emailReason, replaced: r.replaced, edited: r.edited }
      : { candidateId: r.candidateId, ok: false, error: r.error })),
  };
}

module.exports = {
  DECISIONS,
  MAX_BATCH,
  MAX_TEXT,
  generateFallbackFeedback,
  previewFeedbackForCandidate,
  previewFeedbackBatch,
  sendFeedbackToCandidate,
  sendFeedbackBatch,
  replyToForActor,
};