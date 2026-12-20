'use strict';

/**
 * Automated screening: runs when a candidate applies to a job.
 *
 *   enrich (confirmed GitHub, advisory) -> score -> flag shortlist
 *
 * What this deliberately does NOT do:
 *   - It never rejects or advances an application. It only records a score and
 *     a `shortlistRecommended` flag; a recruiter makes every decision.
 *   - It never feeds GitHub into the score (githubVerification is always 0).
 *   - GitHub analysis only runs after the candidate confirms the handle.
 *
 * Queue: in-process, with retries and backoff. Fine for one server instance.
 * If you scale out, swap `enqueueScreening` for BullMQ/SQS; `screenApplication`
 * is idempotent and can be reused unchanged.
 */

const JobApplication = require('../models/JobApplication');
const Job = require('../models/Job');
const CandidateProfile = require('../models/CandidateProfile');
const ScoreRecord = require('../models/ScoreRecord');
const { aiGet, aiPost } = require('./aiClients');
const { findInterviewScore } = require('./scoringComponents');
const { notifyScoreReady } = require('./pipelineNotifications');
const {
  uniqueSkills,
  computeSkillMatch,
  computeResumeQuality,
  computeExperienceRelevance,
} = require('./screeningMetrics');

const MAX_ATTEMPTS = 3;
const BASE_BACKOFF_MS = 2000;

const concurrency = () => Math.max(1, Number(process.env.SCREENING_CONCURRENCY) || 2);
const isEnabled = () => String(process.env.AUTO_SCREENING || 'on').toLowerCase() !== 'off';

// ---------------------------------------------------------------- queue ----
const queue = [];
const inFlight = new Set(); // application ids queued, running, or awaiting retry
let active = 0;

function enqueueScreening(applicationId, { force = false } = {}) {
  if (!isEnabled()) return false;
  const id = String(applicationId);
  if (inFlight.has(id)) return false;
  inFlight.add(id);
  queue.push({ id, attempt: 1, force });
  JobApplication.updateOne({ _id: id }, { $set: { 'screening.status': 'pending' } }).catch(() => {});
  setImmediate(pump);
  return true;
}

function pump() {
  while (active < concurrency() && queue.length) {
    const task = queue.shift();
    active += 1;
    runTask(task)
      .then((willRetry) => { if (!willRetry) inFlight.delete(task.id); })
      .finally(() => { active -= 1; pump(); });
  }
}

async function runTask(task) {
  try {
    await screenApplication(task.id, { force: task.force });
    return false;
  } catch (error) {
    if (task.attempt < MAX_ATTEMPTS) {
      const timer = setTimeout(() => {
        queue.push({ ...task, attempt: task.attempt + 1 });
        pump();
      }, BASE_BACKOFF_MS * 2 ** (task.attempt - 1));
      if (typeof timer.unref === 'function') timer.unref();
      return true;
    }
    // Store a short code only, never AI/candidate text (matches the repo's logging convention).
    const code = error?.status ? `ai_${error.status}` : String(error?.name || 'error').slice(0, 60);
    await JobApplication.updateOne(
      { _id: task.id },
      { $set: { 'screening.status': 'failed', 'screening.error': code, 'screening.completedAt': new Date() } }
    ).catch(() => {});
    console.warn(`[Screening] application ${task.id} failed after ${MAX_ATTEMPTS} attempts (${code})`);
    return false;
  }
}

// ------------------------------------------------------------- pipeline ----
async function setSkipped(applicationId, reason) {
  await JobApplication.updateOne(
    { _id: applicationId },
    { $set: { 'screening.status': 'skipped', 'screening.reason': reason, 'screening.completedAt': new Date() } }
  );
  return { skipped: reason };
}

async function enrichGithub(profile, recruiterId) {
  const resume = profile.resume || {};
  if (!resume.githubConfirmedAt) return;
  const username = resume.githubUsername;
  if (!username) return;
  if (profile.github?.analyzedAt && profile.github.username === username
    && profile.github.confirmedAt?.getTime() === resume.githubConfirmedAt.getTime()) return;

  // Reuse the validator the manual route uses, so stored data is identical.
  const { normalizeGitHubAnalysis } = require('../routes/AI_routes');
  const analysis = await aiGet(`/github/${encodeURIComponent(username)}/analyze`);
  const canonical = normalizeGitHubAnalysis(analysis, username);
  if (!canonical) return;

  profile.github = {
    ...canonical,
    analyzedBy: recruiterId,
    analyzedAt: new Date(),
    confirmedAt: resume.githubConfirmedAt,
  };
  const resumeSkills = uniqueSkills(resume.skills, 500);
  if (resumeSkills.length && canonical.skills?.length) {
    try {
      const match = await aiPost('/github/match', { resumeSkills, githubSkills: canonical.skills });
      if (Array.isArray(match?.matches)) {
        profile.skillMatch = { score: Number(match.score) || 0, matches: match.matches, computedAt: new Date() };
      }
    } catch { /* advisory only */ }
  }
  await profile.save();
}

async function screenApplication(applicationId, { force = false } = {}) {
  const application = await JobApplication.findById(applicationId).select('+screening');
  if (!application) return { skipped: 'application_missing' };
  if (application.screening?.status === 'done' && !force) return { skipped: 'already_screened' };

  const job = await Job.findById(application.jobId);
  if (!job) return setSkipped(application._id, 'job_missing');
  if (job.autoScreen === false && !force) return setSkipped(application._id, 'auto_screening_disabled');

  await JobApplication.updateOne(
    { _id: application._id },
    { $set: { 'screening.status': 'running', 'screening.startedAt': new Date(), 'screening.error': null }, $inc: { 'screening.attempts': 1 } }
  );

  const profile = await CandidateProfile.findOne({ candidateId: application.candidateId });
  if (!profile?.resume?.parsedAt) return setSkipped(application._id, 'no_parsed_resume');

  const required = uniqueSkills(job.requiredSkills);
  if (required.length === 0) return setSkipped(application._id, 'job_has_no_required_skills');
  const niceToHave = uniqueSkills(job.niceToHaveSkills);

  // 1. GitHub: advisory enrichment, never blocks scoring.
  try { await enrichGithub(profile, job.recruiterId); } catch { /* non-fatal */ }

  // 2. Components.
  const candidateSkills = uniqueSkills(profile.resume.skills, 500);
  let semantic = null;
  if (candidateSkills.length) {
    try { semantic = await aiPost('/github/match', { resumeSkills: uniqueSkills([...required, ...niceToHave]), githubSkills: candidateSkills }); }
    catch { /* fall back to exact matching */ }
  }
  const skill = computeSkillMatch(required, candidateSkills, semantic, niceToHave);
  const experience = computeExperienceRelevance(profile.resume, job);
  const resumeQuality = computeResumeQuality(profile.resume);

  // 3. Score through the AI service so weights/validation stay in one place.
  //    A failure here throws, so the queue retries.
  const interviewScore = await findInterviewScore(application.candidateId, job._id);
  const scored = await aiPost('/score/candidate', {
    candidateId: String(application.candidateId),
    resumeQuality,
    githubVerification: 0,
    skillMatch: skill.score,
    experienceRelevance: experience.score,
    ...(interviewScore === null ? {} : { interview: interviewScore }),
  });

  const notes = [
    `${skill.niceToHave ? 'Must-have skills' : 'Skills'} matched: ${skill.matched.length}/${required.length}` + (skill.missing.length ? `; missing: ${skill.missing.slice(0, 10).join(', ')}` : ''),
    skill.niceToHave
      ? `Nice-to-have skills matched: ${skill.niceToHave.matched.length}/${skill.niceToHave.total}` + (skill.niceToHave.missing.length ? `; missing: ${skill.niceToHave.missing.slice(0, 10).join(', ')}` : '')
      : null,
    [...skill.partial, ...(skill.niceToHave?.partial || [])].length
      ? `Partial credit: ${[...skill.partial, ...(skill.niceToHave?.partial || [])].map((p) => `${p.skill} (${p.via === 'related' ? 'related skill' : 'similar skill'}, ${p.credit}%)`).join(', ')}`
      : null,
    skill.usedSemantic ? 'Near-synonym skill matches considered.' : 'Exact skill matching only (semantic matcher unavailable or no resume skills).',
    `Required skills evidenced in experience/projects: ${experience.evidencedSkills.length}/${required.length}`,
  ].filter(Boolean);

  await ScoreRecord.findOneAndUpdate(
    { candidateId: application.candidateId, jobId: job._id, source: 'auto' },
    {
      $set: {
        candidateId: application.candidateId,
        jobId: job._id,
        weightedScore: scored.weightedScore,
        breakdown: scored.breakdown,
        weights: scored.weights,
        explanation: scored.explanation,
        biasAuditFlags: scored.biasAuditFlags || [],
        source: 'auto',
        scoreVersion: '2.0.0',
        notes,
      },
    },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );

  const threshold = Number.isFinite(job.shortlistThreshold) ? job.shortlistThreshold : 70;
  await JobApplication.updateOne(
    { _id: application._id },
    {
      $set: {
        'screening.status': 'done',
        'screening.completedAt': new Date(),
        'screening.weightedScore': scored.weightedScore,
        'screening.reason': null,
        'screening.error': null,
        shortlistRecommended: scored.weightedScore >= threshold,
      },
    }
  );
  await notifyScoreReady({ candidateId: application.candidateId, jobId: job._id, score: scored.weightedScore })
    .catch((error) => console.warn(`[Notification] score notice failed (${error?.name || 'Error'})`));
  return { scored: scored.weightedScore };
}

// -------------------------------------------------------- bulk helpers ----
/** Queue every application of a job that has not been screened (or all, with force). */
async function rescreenJob(jobId, { force = false } = {}) {
  const filter = force ? { jobId } : { jobId, 'screening.status': { $ne: 'done' } };
  const apps = await JobApplication.find(filter).select('_id').lean();
  let queued = 0;
  for (const app of apps) if (enqueueScreening(app._id, { force })) queued += 1;
  return queued;
}

/** Call once at startup: resume work interrupted by a restart. */
async function recoverPendingScreenings() {
  if (!isEnabled()) return 0;
  const apps = await JobApplication.find({ 'screening.status': { $in: ['pending', 'running'] } })
    .select('_id').limit(500).lean();
  let queued = 0;
  for (const app of apps) if (enqueueScreening(app._id)) queued += 1;
  return queued;
}

module.exports = { enqueueScreening, screenApplication, rescreenJob, recoverPendingScreenings, isEnabled };
