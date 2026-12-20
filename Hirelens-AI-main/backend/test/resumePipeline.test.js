process.env.JWT_ACCESS_SECRET = 'pipeline-test-secret';
process.env.AI_SERVICE_URL = 'http://ai.test';
process.env.NODE_ENV = 'test';
process.env.RESUME_PARSE_CONCURRENCY = '1';
process.env.RESUME_PARSE_MAX_ATTEMPTS = '1';

const test = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const { MongoMemoryServer } = require('mongodb-memory-server');
const User = require('../models/User');
const CandidateProfile = require('../models/CandidateProfile');
const Job = require('../models/Job');
const JobApplication = require('../models/JobApplication');
const ScoreRecord = require('../models/ScoreRecord');
const { signAccessToken } = require('../utils/tokenUtils');
const { storeResume } = require('../services/resumeObjectStorage');
const { recoverPendingParses } = require('../services/resumeParsingQueue');

let mongo;
let server;
let app;
let originalFetch;

async function waitFor(check, timeoutMs = 12000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for asynchronous pipeline');
}

test.before(async () => {
  mongo = await MongoMemoryServer.create();
  await mongoose.connect(mongo.getUri());
  app = require('../server');
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  originalFetch = global.fetch;
});

test.after(async () => {
  global.fetch = originalFetch;
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongo.stop();
});

test('upload returns 202 and worker reaches parsed or failed with safe codes', { concurrency: false }, async () => {
  const candidate = await User.create({ name: 'Candidate', email: 'candidate@example.test', password: 'password123', role: 'candidate' });
  const failingCandidate = await User.create({ name: 'Failure', email: 'failure@example.test', password: 'password123', role: 'candidate' });
  const recruiter = await User.create({ name: 'Resume Recruiter', email: 'resume-recruiter@example.test', password: 'password123', role: 'recruiter' });
  const job = await Job.create({
    recruiterId: recruiter._id,
    title: 'Resume Visibility Role',
    requiredSkills: ['JavaScript'],
    autoScreen: false,
    autoInterviewEnabled: false,
  });
  const existingApplication = await JobApplication.create({ candidateId: candidate._id, jobId: job._id });
  const token = signAccessToken(candidate);
  const failingToken = signAccessToken(failingCandidate);

  let parseRequestCount = 0;
  let githubRequestCount = 0;
  global.fetch = async (url, options = {}) => {
    const requestUrl = String(url);
    if (requestUrl.includes('/github/')) githubRequestCount += 1;
    if (requestUrl.includes('/github/octocat/analyze')) {
      return new Response(JSON.stringify({
        username: 'octocat',
        skills: ['JavaScript'],
        repositories: [],
        analysisLimits: {
          publicRepositoriesOnly: true,
          repositoryLimit: 10,
          repositoriesTruncated: false,
          commitWindowDays: 90,
          commitSampleLimit: 100,
          commitActivityScope: 'repository_recent_commits',
        },
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (requestUrl.startsWith('http://ai.test')) {
      parseRequestCount += 1;
      if (parseRequestCount >= 2) return new Response(JSON.stringify({ detail: 'Unreadable' }), { status: 422 });
      return new Response(JSON.stringify({
        parsed: {
          githubUsername: 'octocat',
          skills: ['JavaScript'],
          education: [],
          experience: [],
          projects: [],
        },
        authenticity: { authenticityScore: 100, flags: [] },
        parsingMode: 'test',
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return originalFetch(url, options);
  };

  const base = `http://127.0.0.1:${server.address().port}`;
  const upload = async (user, name) => {
    const form = new FormData();
    form.append('file', new Blob(['%PDF-1.4 test'], { type: 'application/pdf' }), name);
    return fetch(`${base}/api/resume/parse`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${user}` },
      body: form,
    });
  };

  const response = await upload(token, 'resume.pdf');
  assert.equal(response.status, 202);
  const accepted = await response.json();
  assert.equal(accepted.parseStatus, 'queued');

  const parsed = await waitFor(async () => {
    const profile = await CandidateProfile.findOne({ candidateId: candidate._id });
    return profile?.resume?.parseStatus === 'parsed' ? profile : null;
  });
  assert.equal(parsed.resume.githubUsername, 'octocat');
  assert.equal(parsed.resume.githubConfirmedAt, null);
  assert.equal(githubRequestCount, 0);
  const forwardedApplication = await JobApplication.findById(existingApplication._id);
  assert.deepEqual(forwardedApplication.resumeSnapshot.skills, ['JavaScript']);

  const recruiterApplications = await fetch(`http://127.0.0.1:${server.address().port}/api/jobs/${job._id}/applications`, {
    headers: { Authorization: `Bearer ${signAccessToken(recruiter)}` },
  });
  assert.equal(recruiterApplications.status, 200);
  const recruiterApplication = (await recruiterApplications.json())[0];
  assert.equal(recruiterApplication.parseStatus, 'parsed');
  assert.deepEqual(recruiterApplication.resumeSnapshot.skills, ['JavaScript']);
  assert.equal(recruiterApplication.resumeSnapshot.githubUsername, 'octocat');
  assert.equal(recruiterApplication.github, null);

  const beforeConfirmation = await fetch(`${base}/api/resume/${candidate._id}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ skills: ['JavaScript', 'Node.js'] }),
  });
  assert.equal(beforeConfirmation.status, 200);
  assert.equal(parseRequestCount, 1);
  assert.equal(githubRequestCount, 0);

  const confirmation = await fetch(`${base}/api/resume/${candidate._id}`, {
    method: 'PATCH',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ githubUsername: 'octocat', confirmGithub: true }),
  });
  assert.equal(confirmation.status, 200);
  assert.ok(githubRequestCount > 0);
  const confirmedProfile = await CandidateProfile.findOne({ candidateId: candidate._id });
  assert.ok(confirmedProfile.resume.githubConfirmedAt);
  assert.equal(confirmedProfile.github.confirmedAt.toISOString(), confirmedProfile.resume.githubConfirmedAt.toISOString());

  const failedResponse = await upload(failingToken, 'failure.pdf');
  assert.equal(failedResponse.status, 202);
  const failed = await waitFor(async () => {
    const profile = await CandidateProfile.findOne({ candidateId: failingCandidate._id });
    return profile?.resume?.parseStatus === 'failed' ? profile : null;
  }, 16000);
  assert.equal(failed.resume.parseErrorCode, 'UNREADABLE_RESUME');
});

test('manual score coexists with auto, owner-only, and never changes application status', { concurrency: false }, async () => {
  const owner = await User.create({ name: 'Owner', email: 'owner@example.test', password: 'password123', role: 'recruiter' });
  const other = await User.create({ name: 'Other', email: 'other@example.test', password: 'password123', role: 'recruiter' });
  const candidate = await User.create({ name: 'Applicant', email: 'applicant@example.test', password: 'password123', role: 'candidate' });
  const job = await Job.create({ recruiterId: owner._id, title: 'Engineer', requiredSkills: ['JavaScript'] });
  const application = await JobApplication.create({ candidateId: candidate._id, jobId: job._id, status: 'reviewing' });
  await ScoreRecord.create({
    candidateId: candidate._id,
    jobId: job._id,
    source: 'auto',
    weightedScore: 72,
    breakdown: { resumeQuality: 70, skillMatch: 75, experienceRelevance: 71 },
    weights: { resumeQuality: 0.285714, skillMatch: 0.5, experienceRelevance: 0.214286 },
  });

  const base = `http://127.0.0.1:${server.address().port}`;
  const forbidden = await fetch(`${base}/api/jobs/${job._id}/candidates/${candidate._id}/score`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${signAccessToken(other)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ weightedScore: 88, notes: 'Strong review' }),
  });
  assert.equal(forbidden.status, 403);

  const response = await fetch(`${base}/api/jobs/${job._id}/candidates/${candidate._id}/score`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${signAccessToken(owner)}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ weightedScore: 88, notes: 'Strong review' }),
  });
  assert.equal(response.status, 201);
  assert.equal(await ScoreRecord.countDocuments({ candidateId: candidate._id, jobId: job._id, source: 'auto' }), 1);
  assert.equal(await ScoreRecord.countDocuments({ candidateId: candidate._id, jobId: job._id, source: 'manual' }), 1);
  assert.equal((await JobApplication.findById(application._id)).status, 'reviewing');
});

test('startup recovery re-queues unfinished parses', { concurrency: false }, async () => {
  const candidate = await User.create({ name: 'Restart', email: 'restart@example.test', password: 'password123', role: 'candidate' });
  const stored = await storeResume(Buffer.from('%PDF-1.4 restart'), 'restart.pdf', 'application/pdf');
  await CandidateProfile.create({
    candidateId: candidate._id,
    uploadedBy: candidate._id,
    resume: {
      fileName: stored.originalName,
      storageKey: stored.storageKey,
      mimeType: stored.mimeType,
      fileSize: stored.size,
      parseStatus: 'parsing',
    },
  });

  test('candidate resume is forwarded to the owning recruiter on application and corrections', { concurrency: false }, async () => {
    const candidate = await User.create({ name: 'Forwarded Candidate', email: 'forwarded@example.test', password: 'password123', role: 'candidate' });
    const recruiter = await User.create({ name: 'Forwarding Recruiter', email: 'forwarding@example.test', password: 'password123', role: 'recruiter' });
    const job = await Job.create({
      recruiterId: recruiter._id,
      title: 'Resume Forwarding Role',
      requiredSkills: ['JavaScript'],
      autoScreen: false,
      autoInterviewEnabled: false,
    });
    await CandidateProfile.create({
      candidateId: candidate._id,
      uploadedBy: candidate._id,
      resume: {
        fileName: 'candidate.pdf',
        storageKey: '123e4567-e89b-42d3-a456-426614174000',
        mimeType: 'application/pdf',
        parseStatus: 'parsed',
        parsedAt: new Date(),
        skills: ['JavaScript'],
        education: [],
        experience: [],
        projects: [],
      },
    });

    const base = `http://127.0.0.1:${server.address().port}`;
    const apply = await originalFetch(`${base}/api/jobs/${job._id}/applications`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${signAccessToken(candidate)}` },
    });
    assert.equal(apply.status, 201);
    const application = await JobApplication.findOne({ candidateId: candidate._id, jobId: job._id });
    assert.ok(application.resumeForwardedAt);
    assert.deepEqual(application.resumeSnapshot.skills, ['JavaScript']);

    await JobApplication.updateOne(
      { _id: application._id },
      { $unset: { resumeSnapshot: 1, resumeForwardedAt: 1 } }
    );
    const recruiterApplications = await originalFetch(`${base}/api/jobs/${job._id}/applications`, {
      headers: { Authorization: `Bearer ${signAccessToken(recruiter)}` },
    });
    assert.equal(recruiterApplications.status, 200);
    const applicationsPayload = await recruiterApplications.json();
    const legacyPayload = applicationsPayload.find((item) => item._id === String(application._id));
    assert.equal(legacyPayload.parseStatus, 'parsed');
    assert.deepEqual(legacyPayload.resumeSnapshot.skills, ['JavaScript']);
    assert.deepEqual(legacyPayload.resumeSnapshot.education, []);
    assert.equal(legacyPayload.github.confirmed, false);

    const recruiterCandidates = await originalFetch(`${base}/api/jobs/${job._id}/candidates`, {
      headers: { Authorization: `Bearer ${signAccessToken(recruiter)}` },
    });
    assert.equal(recruiterCandidates.status, 200);
    const recruiterPayload = await recruiterCandidates.json();
    assert.deepEqual(recruiterPayload.candidates[0].resume.skills, ['JavaScript']);

    const report = await originalFetch(`${base}/api/candidates/${candidate._id}/report?jobId=${job._id}`, {
      headers: { Authorization: `Bearer ${signAccessToken(recruiter)}` },
    });
    assert.equal(report.status, 200);
    assert.deepEqual((await report.json()).resume.skills, ['JavaScript']);

    const correction = await originalFetch(`${base}/api/resume/${candidate._id}`, {
      method: 'PATCH',
      headers: {
        Authorization: `Bearer ${signAccessToken(candidate)}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ skills: ['JavaScript', 'Node.js'], education: [], experience: [], projects: [] }),
    });
    assert.equal(correction.status, 200);
    const refreshed = await JobApplication.findById(application._id);
    assert.deepEqual(refreshed.resumeSnapshot.skills, ['JavaScript', 'Node.js']);
  });
  global.fetch = async (url) => {
    if (String(url).startsWith('http://ai.test')) {
      return new Response(JSON.stringify({ detail: 'Unavailable' }), { status: 503 });
    }
    return originalFetch(url);
  };

  assert.equal(await recoverPendingParses(), 1);
  const profile = await waitFor(async () => {
    const current = await CandidateProfile.findOne({ candidateId: candidate._id });
    return current?.resume?.parseAttempts > 0 ? current : null;
  });
  assert.equal(profile.resume.parseAttempts, 1);
  await waitFor(async () => {
    const current = await CandidateProfile.findOne({ candidateId: candidate._id });
    return current?.resume?.parseStatus === 'failed' ? current : null;
  }, 16000);
});
