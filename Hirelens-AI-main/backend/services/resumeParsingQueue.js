'use strict';

const FormData = global.FormData;
const CandidateProfile = require('../models/CandidateProfile');
const { downloadResume, removeResume } = require('./resumeObjectStorage');
const { refreshForwardedResume } = require('./resumeForwarding');
const { notifyResumeParsed } = require('./pipelineNotifications');

const MAX_ATTEMPTS = Math.max(1, Number(process.env.RESUME_PARSE_MAX_ATTEMPTS) || 3);
const BASE_BACKOFF_MS = 2000;
const queue = [];
const inFlight = new Set();
let active = 0;

const configured = (process.env.AI_SERVICE_URL || 'http://localhost:8000').replace(/\/+$/, '');
const AI_SERVICE_URL = configured.endsWith('/ai') ? configured : `${configured}/ai`;
const INTERNAL_SERVICE_KEY = process.env.INTERNAL_SERVICE_KEY || 'hirelens-internal-shared-secret-dev';

function safeParseCode(status, error) {
  const providerCodes = new Set([
    'GEMINI_REQUEST_REJECTED',
    'GEMINI_API_KEY_INVALID',
    'GEMINI_ACCESS_DENIED',
    'GEMINI_MODEL_NOT_FOUND',
  ]);
  if (providerCodes.has(error?.code)) return error.code;
  if (status === 400) return 'INVALID_RESUME_TYPE';
  if (status === 413) return 'RESUME_TOO_LARGE';
  if (status === 422) return 'UNREADABLE_RESUME';
  if (status === 503) return 'AI_SERVICE_UNAVAILABLE';
  if (error?.name === 'TimeoutError' || error?.name === 'AbortError') return 'AI_SERVICE_TIMEOUT';
  if (error?.cause?.code === 'ECONNREFUSED') return 'AI_SERVICE_CONNECTION_FAILED';
  return 'RESUME_PARSE_FAILED';
}

async function streamToBuffer(stream) {
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

async function parseResume(profile) {
  const resume = profile.resume;
  const stored = await downloadResume(resume.storageKey);
  if (!stored) throw Object.assign(new Error('Stored resume missing'), { code: 'STORAGE_MISSING' });
  const buffer = await streamToBuffer(stored.Body);
  const form = new FormData();
  form.append('file', new Blob([buffer], { type: resume.mimeType }), resume.fileName);

  const response = await fetch(`${AI_SERVICE_URL}/resume/parse`, {
    method: 'POST',
    body: form,
    headers: { 'X-Internal-Secret': INTERNAL_SERVICE_KEY },
    signal: AbortSignal.timeout(30_000),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw Object.assign(new Error('Resume parse failed'), {
      status: response.status,
      code: body?.code || response.headers?.get?.('x-error-code'),
    });
  }

  const parsed = body?.parsed || {};
  const authenticity = body?.authenticity || {};
  const detectedGithub = typeof parsed.githubUsername === 'string'
    && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(parsed.githubUsername.trim())
    ? parsed.githubUsername.trim()
    : null;

  const previousStorageKey = profile.resume.previousStorageKey;
  await CandidateProfile.updateOne(
    { _id: profile._id },
    {
      $set: {
        'resume.githubUsername': detectedGithub,
        'resume.githubConfirmedAt': null,
        'resume.skills': Array.isArray(parsed.skills) ? parsed.skills : [],
        'resume.education': Array.isArray(parsed.education) ? parsed.education : [],
        'resume.experience': Array.isArray(parsed.experience) ? parsed.experience : [],
        'resume.projects': Array.isArray(parsed.projects) ? parsed.projects : [],
        'resume.authenticityScore': Number(authenticity.authenticityScore) || 0,
        'resume.flags': Array.isArray(authenticity.flags) ? authenticity.flags : [],
        'resume.parsingMode': body.parsingMode || 'gemini',
        'resume.parsedAt': new Date(),
        'resume.confirmedAt': null,
        'resume.parseStatus': 'parsed',
        'resume.parseErrorCode': null,
        'resume.parseCompletedAt': new Date(),
      },
      $unset: { github: 1, skillMatch: 1, skillVerification: 1, 'resume.previousStorageKey': 1 },
    }
  );
  if (previousStorageKey && previousStorageKey !== resume.storageKey) {
    await removeResume(previousStorageKey).catch(() => {});
  }

  const parsedProfile = await CandidateProfile.findById(profile._id);
  if (!parsedProfile) throw new Error('Resume profile disappeared after parsing');
  await refreshForwardedResume(parsedProfile);
  await notifyResumeParsed(parsedProfile);
  return parsedProfile;
}

function pump() {
  while (active < Math.max(1, Number(process.env.RESUME_PARSE_CONCURRENCY) || 2) && queue.length) {
    const task = queue.shift();
    active += 1;
    runTask(task)
      .then(() => { inFlight.delete(task.candidateId); })
      .finally(() => { active -= 1; pump(); });
  }
}

async function runTask(task) {
  try {
    const profile = await CandidateProfile.findById(task.profileId);
    if (!profile) return;
    await CandidateProfile.updateOne(
      { _id: profile._id },
      { $set: { 'resume.parseStatus': 'parsing', 'resume.parseStartedAt': new Date() }, $inc: { 'resume.parseAttempts': 1 } }
    );
    await parseResume(profile);
  } catch (error) {
    if (task.attempt < MAX_ATTEMPTS) {
      const timer = setTimeout(() => {
        queue.push({ ...task, attempt: task.attempt + 1 });
        pump();
      }, BASE_BACKOFF_MS * 2 ** (task.attempt - 1));
      if (typeof timer.unref === 'function') timer.unref();
      return;
    }
    const code = safeParseCode(error?.status, error);
    await CandidateProfile.updateOne(
      { _id: task.profileId },
      { $set: { 'resume.parseStatus': 'failed', 'resume.parseErrorCode': code, 'resume.parseCompletedAt': new Date() } }
    );
    console.warn(`[Resume parse] profile ${task.profileId} failed (${code})`);
  }
}

function enqueueResumeParse(profileId, candidateId) {
  const id = String(candidateId);
  if (inFlight.has(id)) return false;
  inFlight.add(id);
  queue.push({ profileId: String(profileId), candidateId: id, attempt: 1 });
  setImmediate(pump);
  return true;
}

async function recoverPendingParses() {
  const profiles = await CandidateProfile.find({ 'resume.parseStatus': { $in: ['queued', 'parsing'] } })
    .select('_id candidateId').limit(500).lean();
  let queued = 0;
  for (const profile of profiles) {
    if (enqueueResumeParse(profile._id, profile.candidateId)) queued += 1;
  }
  return queued;
}

module.exports = {
  enqueueResumeParse,
  recoverPendingParses,
  parseResume,
  safeParseCode,
};
