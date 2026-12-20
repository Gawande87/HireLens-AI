const test = require('node:test');
const assert = require('node:assert/strict');

process.env.AUTO_SCREENING = 'on';

const JobApplication = require('../models/JobApplication');
const Job = require('../models/Job');
const CandidateProfile = require('../models/CandidateProfile');
const ScoreRecord = require('../models/ScoreRecord');
const { screenApplication } = require('../services/screeningPipeline');

const originals = {
  fetch: global.fetch,
  findApp: JobApplication.findById, updateOne: JobApplication.updateOne,
  findJob: Job.findById, findProfile: CandidateProfile.findOne, findOneAndUpdate: ScoreRecord.findOneAndUpdate,
};

let updates; let created; let aiCalls; let state;

function setup({ application = { _id: 'app1', jobId: 'job1', candidateId: 'cand1' }, job, profile, scoreResponse, scoreFails = false } = {}) {
  updates = []; created = []; aiCalls = [];
  state = { application, job, profile };
  JobApplication.findById = () => ({ select: async () => state.application });
  JobApplication.updateOne = async (filter, update) => { updates.push(update); return {}; };
  Job.findById = async () => state.job;
  CandidateProfile.findOne = async () => state.profile;
  ScoreRecord.findOneAndUpdate = async (filter, update) => {
    created.push(update.$set);
    return update.$set;
  };

  global.fetch = async (url, options = {}) => {
    const path = new URL(url).pathname.replace(/^\/ai/, '');
    const body = options.body ? JSON.parse(options.body) : null;
    aiCalls.push({ path, body });
    let payload;
    if (path.endsWith('/analyze')) {
      payload = { username: 'octo', skills: ['react'], repositories: [], advisoryNotice: 'advisory',
        analysisLimits: { publicRepositoriesOnly: true, commitWindowDays: 90, commitSampleLimit: 30, repositoryLimit: 10 } };
    } else if (path === '/github/match') {
      payload = { score: 90, matches: body.resumeSkills.map((s) => ({ resumeSkill: s, githubSkill: s, similarity: 90 })) };
    } else if (path === '/score/candidate') {
      if (scoreFails) return { ok: false, status: 503, json: async () => ({}) };
      payload = scoreResponse || { candidateId: body.candidateId, weightedScore: 80, breakdown: body, weights: {}, explanation: 'ok' };
    } else {
      return { ok: false, status: 404, json: async () => ({}) };
    }
    return { ok: true, status: 200, json: async () => payload };
  };
}

test.afterEach(() => {
  global.fetch = originals.fetch;
  JobApplication.findById = originals.findApp; JobApplication.updateOne = originals.updateOne;
  Job.findById = originals.findJob; CandidateProfile.findOne = originals.findProfile;
  ScoreRecord.findOneAndUpdate = originals.findOneAndUpdate;
});

const goodProfile = (extra = {}) => ({
  resume: {
    parsedAt: new Date(),
    skills: ['React', 'Node.js', 'MongoDB'],
    experience: [{ role: 'Backend Developer', company: 'Acme', duration: '2y' }],
    projects: [{ title: 'API', description: 'REST API on Node.js and MongoDB', techStack: ['React'] }],
    ...extra,
  },
  github: {},
  save: async function save() { return this; },
});
const goodJob = (extra = {}) => ({ _id: 'job1', recruiterId: 'rec1', title: 'Backend Developer', requiredSkills: ['Node.js', 'MongoDB'], shortlistThreshold: 70, ...extra });
const finalSet = () => updates.map((u) => u.$set).find((s) => s['screening.status'] === 'done');

test('scores on apply, records an auto ScoreRecord, flags shortlist, and never touches application status', async () => {
  setup({ job: goodJob(), profile: goodProfile() });
  const result = await screenApplication('app1');

  assert.deepEqual(result, { scored: 80 });
  assert.equal(created.length, 1);
  assert.equal(created[0].source, 'auto');
  assert.ok(created[0].notes.length > 0);

  const scoreCall = aiCalls.find((c) => c.path === '/score/candidate').body;
  assert.equal(scoreCall.githubVerification, 0);          // GitHub never influences the score
  assert.equal(scoreCall.skillMatch, 100);                // both required skills listed
  assert.equal(scoreCall.experienceRelevance, 100);       // evidenced in projects + title overlap

  assert.equal(finalSet().shortlistRecommended, true);    // 80 >= 70
  assert.ok(updates.every((u) => !('status' in (u.$set || {}))), 'application status must not be modified');
});

test('score below threshold is recorded but not recommended', async () => {
  setup({ job: goodJob({ shortlistThreshold: 90 }), profile: goodProfile() });
  await screenApplication('app1');
  assert.equal(finalSet().shortlistRecommended, false);
});

test('GitHub is not analysed until the resume handle is confirmed', async () => {
  setup({ job: goodJob(), profile: goodProfile({ githubUsername: 'octo' }) });
  await screenApplication('app1');
  assert.ok(!aiCalls.some((c) => c.path === '/github/octo/analyze'));

  setup({ job: goodJob(), profile: goodProfile({ githubUsername: 'octo', githubConfirmedAt: new Date() }) });
  await screenApplication('app1');
  assert.ok(aiCalls.some((c) => c.path === '/github/octo/analyze'));
});

test('skips (does not score) when the job has no required skills or the resume is unparsed', async () => {
  setup({ job: goodJob({ requiredSkills: [] }), profile: goodProfile() });
  assert.deepEqual(await screenApplication('app1'), { skipped: 'job_has_no_required_skills' });
  assert.equal(created.length, 0);

  setup({ job: goodJob(), profile: { resume: {} } });
  assert.deepEqual(await screenApplication('app1'), { skipped: 'no_parsed_resume' });
});

test('respects autoScreen=false unless forced, and does not redo finished work unless forced', async () => {
  setup({ job: goodJob({ autoScreen: false }), profile: goodProfile() });
  assert.deepEqual(await screenApplication('app1'), { skipped: 'auto_screening_disabled' });
  assert.deepEqual(await screenApplication('app1', { force: true }), { scored: 80 });

  setup({ application: { _id: 'app1', jobId: 'job1', candidateId: 'cand1', screening: { status: 'done' } }, job: goodJob(), profile: goodProfile() });
  assert.deepEqual(await screenApplication('app1'), { skipped: 'already_screened' });
});

test('an AI scoring outage throws so the queue can retry, and no score is stored', async () => {
  setup({ job: goodJob(), profile: goodProfile(), scoreFails: true });
  await assert.rejects(() => screenApplication('app1'), (e) => e.status === 503);
  assert.equal(created.length, 0);
});

test('semantic matcher outage falls back to exact matching instead of failing', async () => {
  setup({ job: goodJob(), profile: goodProfile() });
  const base = global.fetch;
  global.fetch = async (url, options) => (String(url).endsWith('/github/match')
    ? { ok: false, status: 503, json: async () => ({}) } : base(url, options));
  assert.deepEqual(await screenApplication('app1'), { scored: 80 });
  assert.match(created[0].notes.join(' '), /Exact skill matching only/);
});


test('nice-to-have skills are sent to matching and contribute 30 percent of the skill score', async () => {
  setup({ job: goodJob({ niceToHaveSkills: ['Docker'] }), profile: goodProfile() });
  const baseFetch = global.fetch;
  global.fetch = async (url, options) => (String(url).endsWith('/github/match')
    ? { ok: false, status: 503, json: async () => ({}) } : baseFetch(url, options));
  await screenApplication('app1');
  const matchBody = aiCalls.find((call) => call.path === '/github/match').body;
  assert.ok(matchBody.resumeSkills.includes('Docker'));
  const scoreBody = aiCalls.find((call) => call.path === '/score/candidate').body;
  assert.equal(scoreBody.skillMatch, 70);
  assert.match(created[0].notes.join(' | '), /Must-have skills matched: 2\/2/);
  assert.match(created[0].notes.join(' | '), /Nice-to-have skills matched: 0\/1; missing: Docker/);
});

test('jobs without nice-to-have skills retain the existing screening note format', async () => {
  setup({ job: goodJob(), profile: goodProfile() });
  await screenApplication('app1');
  const notes = created[0].notes.join(' | ');
  assert.match(notes, /Skills matched: 2\/2/);
  assert.doesNotMatch(notes, /Nice-to-have/);
});
