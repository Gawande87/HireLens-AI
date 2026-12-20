const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AI_SERVICE_URL = 'http://ai.test';
process.env.AUTO_GITHUB_VERIFY = 'on';

const CandidateProfile = require('../models/CandidateProfile');
const ScoreRecord = require('../models/ScoreRecord');
const {
  verifyProfileGithub,
  scheduleGithubVerification,
  normalizeVerification,
  autoVerifyEnabled,
} = require('../services/githubVerification');
const { candidateCode } = require('../utils/candidateCode');

const originals = {
  fetch: global.fetch,
  updateOne: CandidateProfile.updateOne,
  findById: CandidateProfile.findById,
  scoreUpdate: ScoreRecord.findOneAndUpdate,
  flag: process.env.AUTO_GITHUB_VERIFY,
};

test.afterEach(() => {
  global.fetch = originals.fetch;
  CandidateProfile.updateOne = originals.updateOne;
  CandidateProfile.findById = originals.findById;
  ScoreRecord.findOneAndUpdate = originals.scoreUpdate;
  process.env.AUTO_GITHUB_VERIFY = originals.flag;
});

const analysis = (overrides = {}) => ({
  username: 'octo',
  skills: ['Python'],
  repositories: [{
    name: 'app', description: '', repositoryUrl: 'https://github.com/octo/app', ownerLogin: 'octo',
    languages: { Python: 90 }, activityWindowDays: 90, recentCommitCount: 3, recentCommitCountCapped: false,
    hasRecentCommit: true, lastCommit: null, isFork: false, forkedFrom: null, forksCount: 0,
  }],
  analysisLimits: { publicRepositoriesOnly: true, repositoryLimit: 10, repositoriesTruncated: false, commitWindowDays: 90, commitSampleLimit: 100, commitActivityScope: 'repo' },
  advisoryNotice: 'advisory',
  ...overrides,
});

const verification = (overrides = {}) => ({
  verifiedPercent: 66.7,
  coveragePercent: 100,
  assessableCount: 3,
  verifiedCount: 2,
  partialCount: 1,
  unverifiedCount: 0,
  notAssessableCount: 1,
  skills: [
    { skill: 'Python', status: 'verified', assessable: true, evidence: [{ source: 'language', repo: 'app', repositoryUrl: 'https://github.com/octo/app', isFork: false }] },
    { skill: 'FastAPI', status: 'verified', assessable: true, evidence: [{ source: 'dependency', repo: 'app', repositoryUrl: 'https://github.com/octo/app', isFork: false, file: 'requirements.txt' }] },
    { skill: 'Docker', status: 'partial', assessable: true, evidence: [{ source: 'mention', repo: 'app', repositoryUrl: 'https://github.com/octo/app', isFork: false }] },
    { skill: 'Teamwork', status: 'not_assessable', assessable: false, evidence: [] },
  ],
  githubSkills: ['Python', 'FastAPI'],
  evidenceTruncated: false,
  method: 'test',
  ...overrides,
});

function mockAi({ body, status = 200 } = {}) {
  const calls = [];
  global.fetch = async (url, options = {}) => {
    calls.push({ path: new URL(url).pathname, body: options.body ? JSON.parse(options.body) : null });
    return { ok: status === 200, status, json: async () => body ?? { analysis: analysis(), verification: verification() } };
  };
  return calls;
}

function mockWrites({ matchedCount = 1 } = {}) {
  const writes = [];
  CandidateProfile.updateOne = async (filter, update) => { writes.push({ filter, update }); return { matchedCount }; };
  return writes;
}

const profile = (resume = {}) => ({
  _id: 'p1',
  resume: { githubUsername: 'octo', githubConfirmedAt: new Date(), skills: ['Python', ' python ', 'FastAPI', 'Docker', 'Teamwork'], ...resume },
});

test('verifies the parsed skills against GitHub and stores an advisory result with evidence', async () => {
  const calls = mockAi();
  const writes = mockWrites();
  const doc = profile();
  const stored = await verifyProfileGithub(doc, { trigger: 'candidate_confirm' });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/ai/github/verify');
  assert.deepEqual(calls[0].body, { username: 'octo', resumeSkills: ['Python', 'FastAPI', 'Docker', 'Teamwork'] }, 'skills are de-duplicated');

  assert.equal(writes.length, 1);
  assert.deepEqual(writes[0].filter, {
    _id: 'p1',
    'resume.githubUsername': 'octo',
    'resume.githubConfirmedAt': doc.resume.githubConfirmedAt,
  }, 'write is pinned to the confirmed handle that was analysed');
  const { github, skillVerification } = writes[0].update.$set;
  assert.deepEqual(github.skills, ['Python', 'FastAPI'], 'framework skills from dependency files join the language list');
  assert.equal(github.trigger, 'candidate_confirm');
  assert.equal(skillVerification.verifiedPercent, 66.7);
  assert.equal(skillVerification.skills[1].evidence[0].file, 'requirements.txt');
  assert.equal(stored, skillVerification);
  assert.equal(doc.skillVerification, skillVerification, 'in-memory profile stays in sync for the caller');
});

test('verification does not run before confirmation and stores confirmed results after confirmation', async () => {
  let writes = mockWrites();
  const calls = mockAi();
  assert.equal(await verifyProfileGithub(profile({ githubConfirmedAt: null }), { trigger: 'candidate_edit' }), null);
  assert.equal(calls.length, 0);
  assert.equal(writes.length, 0);

  writes = mockWrites();
  const confirmedAt = new Date('2026-12-01T00:00:00Z');
  await verifyProfileGithub(profile({ githubConfirmedAt: confirmedAt }), { trigger: 'candidate_confirm', actorId: 'cand1' });
  assert.equal(writes[0].update.$set.skillVerification.handleConfirmed, true);
  assert.equal(writes[0].update.$set.github.confirmedAt, confirmedAt);
  assert.equal(writes[0].update.$set.github.analyzedBy, 'cand1');
});

test('does nothing without a valid handle or without skills, and makes no AI call', async () => {
  const calls = mockAi();
  const writes = mockWrites();
  assert.equal(await verifyProfileGithub(profile({ githubUsername: null })), null);
  assert.equal(await verifyProfileGithub(profile({ githubUsername: 'not a valid handle!' })), null);
  assert.equal(await verifyProfileGithub(profile({ skills: [] })), null);
  assert.equal(calls.length, 0);
  assert.equal(writes.length, 0);
});

test('rejects malformed AI responses instead of storing them', async () => {
  mockAi({ body: { analysis: analysis(), verification: verification({ verifiedPercent: 250 }) } });
  const writes = mockWrites();
  await assert.rejects(() => verifyProfileGithub(profile()), /Invalid GitHub verification response/);
  mockAi({ body: { analysis: analysis({ username: 'someone-else' }), verification: verification() } });
  await assert.rejects(() => verifyProfileGithub(profile()), /Invalid GitHub verification response/);
  assert.equal(writes.length, 0);
});

test('propagates AI-service failures so an explicit recruiter refresh can report them', async () => {
  mockAi({ status: 429 });
  mockWrites();
  await assert.rejects(() => verifyProfileGithub(profile()), (error) => error.status === 429);
});

test('does not overwrite the profile if the candidate changed their handle meanwhile', async () => {
  mockAi();
  mockWrites({ matchedCount: 0 });
  const doc = profile();
  assert.equal(await verifyProfileGithub(doc), null);
  assert.equal(doc.skillVerification, undefined);
});

test('normalizeVerification validates statuses, ranges and evidence links', () => {
  assert.ok(normalizeVerification(verification()));
  assert.equal(normalizeVerification(verification({ coveragePercent: -1 })), null);
  assert.equal(normalizeVerification(verification({ verifiedCount: 1.5 })), null);
  assert.equal(normalizeVerification(verification({ skills: [{ skill: 'X', status: 'great', assessable: true, evidence: [] }] })), null);
  assert.equal(normalizeVerification(null), null);
  const nothingAssessable = normalizeVerification(verification({ verifiedPercent: null, coveragePercent: null, assessableCount: 0, verifiedCount: 0, partialCount: 0, unverifiedCount: 0, skills: [] }));
  assert.equal(nothingAssessable.verifiedPercent, null);
  const dirty = verification();
  dirty.skills[0].evidence[0].repositoryUrl = 'https://evil.example/app';
  assert.equal(normalizeVerification(dirty).skills[0].evidence[0].repositoryUrl, '', 'non-GitHub links are dropped');
});

test('never touches candidate scores', async () => {
  mockAi();
  mockWrites();
  let touched = false;
  ScoreRecord.findOneAndUpdate = async () => { touched = true; return {}; };
  await verifyProfileGithub(profile());
  assert.equal(touched, false);
});

test('automatic verification is off under NODE_ENV=test unless explicitly enabled', () => {
  const nodeEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'test';
    delete process.env.AUTO_GITHUB_VERIFY;
    assert.equal(autoVerifyEnabled(), false);
    assert.equal(scheduleGithubVerification('p1'), false);
    process.env.AUTO_GITHUB_VERIFY = 'on';
    assert.equal(autoVerifyEnabled(), true);
    process.env.NODE_ENV = 'production';
    delete process.env.AUTO_GITHUB_VERIFY;
    assert.equal(autoVerifyEnabled(), true);
    process.env.AUTO_GITHUB_VERIFY = 'off';
    assert.equal(autoVerifyEnabled(), false);
  } finally {
    process.env.NODE_ENV = nodeEnv;
  }
});

test('background scheduling swallows failures and coalesces overlapping requests into one re-run', async () => {
  const calls = mockAi();
  mockWrites();
  const loaded = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  CandidateProfile.findById = async (id) => {
    loaded.push(id);
    if (loaded.length === 1) await gate; // hold the first run mid-flight, deterministically (no timers)
    return profile();
  };
  const until = async (check) => {
    for (let i = 0; i < 400 && !check(); i += 1) await new Promise((r) => setTimeout(r, 5));
    assert.ok(check(), 'condition not reached in time');
  };

  assert.equal(scheduleGithubVerification('p1', { trigger: 'auto_parse' }), true);
  // Arrives before the run has loaded the profile: covered by that run, which reads fresh data.
  scheduleGithubVerification('p1', { trigger: 'candidate_edit' });
  await until(() => loaded.length === 1); // the first run is now genuinely in flight
  scheduleGithubVerification('p1', { trigger: 'candidate_edit' });
  scheduleGithubVerification('p1', { trigger: 'candidate_confirm' });
  release();

  await until(() => calls.length >= 2);
  await new Promise((r) => setTimeout(r, 60)); // and no third run appears
  assert.equal(calls.length, 2, 'first run plus a single coalesced re-run for the mid-flight requests');
  assert.equal(loaded.length, 2);

  CandidateProfile.findById = async () => { throw new Error('db down'); };
  const warn = console.warn; console.warn = () => {};
  try {
    assert.equal(scheduleGithubVerification('p2'), true);
    await new Promise((r) => setTimeout(r, 30)); // a failing run is swallowed, never thrown
  } finally { console.warn = warn; }
});

test('candidate code is a stable readable ID derived from the ObjectId', () => {
  assert.equal(candidateCode('64a1f0c2e4b0a1d2c3e4f567'), 'HL-C3E4F567');
  assert.equal(candidateCode('64a1f0c2e4b0a1d2c3e4f567'), candidateCode('64A1F0C2E4B0A1D2C3E4F567'));
  assert.equal(candidateCode('not-an-id'), null);
  assert.equal(candidateCode(undefined), null);
});
