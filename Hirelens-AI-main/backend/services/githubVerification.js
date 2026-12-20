'use strict';

/**
 * Automatic GitHub skill verification.
 *
 *   candidate confirms the GitHub handle -> AI service analyses public repos and checks
 *   resume skills against evidence -> stored on the profile
 *   so the recruiter sees "14 of 18 technical skills verified (78%)" with proof.
 *
 * Guarantees (same spirit as the screening pipeline):
 *   - ADVISORY ONLY. Nothing here touches ScoreRecord or the weighted score.
 *   - Never calls GitHub or the AI service until the candidate confirms the handle.
 *   - Never blocks or fails parsing: scheduling is fire-and-forget and errors are swallowed.
 *   - Stale-safe: the write only applies if the profile still has the same confirmed handle.
 */

const CandidateProfile = require('../models/CandidateProfile');
const { aiPost } = require('./aiClients');

const USERNAME_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/;
const STATUSES = new Set(['verified', 'partial', 'unverified', 'not_assessable']);
const SOURCES = new Set(['language', 'dependency', 'config', 'topic', 'mention']);
const MAX_RESUME_SKILLS = 100;

/** Off under NODE_ENV=test unless AUTO_GITHUB_VERIFY=on, so unrelated tests make no extra AI calls. */
function autoVerifyEnabled() {
  const flag = String(process.env.AUTO_GITHUB_VERIFY || '').toLowerCase();
  if (flag === 'on') return true;
  if (flag === 'off') return false;
  return process.env.NODE_ENV !== 'test';
}

function isGithubUrl(value) {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.hostname === 'github.com' && !url.username && !url.password;
  } catch {
    return false;
  }
}

const percentOrNull = (value) => {
  if (value === null || value === undefined) return null;
  return Number.isFinite(value) && value >= 0 && value <= 100 ? Math.round(value * 10) / 10 : undefined;
};
const count = (value) => (Number.isInteger(value) && value >= 0 && value <= 1000 ? value : undefined);

/** Validate what the AI service returned; never trust it blindly. Returns null when malformed. */
function normalizeVerification(raw) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.skills) || raw.skills.length > MAX_RESUME_SKILLS) return null;
  const verifiedPercent = percentOrNull(raw.verifiedPercent);
  const coveragePercent = percentOrNull(raw.coveragePercent);
  const counts = {
    assessableCount: count(raw.assessableCount),
    verifiedCount: count(raw.verifiedCount),
    partialCount: count(raw.partialCount),
    unverifiedCount: count(raw.unverifiedCount),
    notAssessableCount: count(raw.notAssessableCount),
  };
  if (verifiedPercent === undefined || coveragePercent === undefined || Object.values(counts).some((v) => v === undefined)) return null;

  const skills = [];
  for (const item of raw.skills) {
    if (!item || typeof item.skill !== 'string' || !item.skill.trim() || item.skill.length > 80) return null;
    if (!STATUSES.has(item.status) || typeof item.assessable !== 'boolean') return null;
    const evidence = (Array.isArray(item.evidence) ? item.evidence : []).slice(0, 5)
      .filter((e) => e && SOURCES.has(e.source) && typeof e.repo === 'string')
      .map((e) => ({
        source: e.source,
        repo: e.repo.slice(0, 100),
        repositoryUrl: isGithubUrl(e.repositoryUrl) ? e.repositoryUrl : '',
        isFork: e.isFork === true,
        ...(typeof e.file === 'string' ? { file: e.file.slice(0, 200) } : {}),
        ...(typeof e.via === 'string' ? { via: e.via.slice(0, 80) } : {}),
      }));
    skills.push({ skill: item.skill.trim(), status: item.status, assessable: item.assessable, evidence });
  }

  const githubSkills = [...new Set((Array.isArray(raw.githubSkills) ? raw.githubSkills : [])
    .filter((s) => typeof s === 'string' && s.trim() && s.length <= 80).map((s) => s.trim()))].slice(0, 50);

  return {
    verifiedPercent,
    coveragePercent,
    ...counts,
    skills,
    githubSkills,
    evidenceTruncated: raw.evidenceTruncated === true,
    method: typeof raw.method === 'string' ? raw.method.slice(0, 400) : '',
  };
}

function uniqueResumeSkills(skills) {
  const seen = new Set();
  const out = [];
  for (const skill of Array.isArray(skills) ? skills : []) {
    if (typeof skill !== 'string') continue;
    const trimmed = skill.trim().slice(0, 80);
    const key = trimmed.toLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= MAX_RESUME_SKILLS) break;
  }
  return out;
}

function mergeSkills(...lists) {
  const seen = new Set();
  const out = [];
  for (const skill of lists.flat()) {
    const key = String(skill).toLowerCase();
    if (!seen.has(key)) { seen.add(key); out.push(skill); }
  }
  return out.slice(0, 50);
}

/**
 * Analyse the profile's GitHub handle and verify its resume skills. Persists `github` and
 * `skillVerification`. Returns the stored verification, or null when there was nothing to do.
 * Throws on AI-service/GitHub errors so explicit callers (recruiter refresh) can report them.
 */
async function verifyProfileGithub(profile, { trigger = 'candidate_confirm', actorId } = {}) {
  const resume = profile?.resume || {};
  const username = typeof resume.githubUsername === 'string' ? resume.githubUsername.trim() : '';
  if (!resume.githubConfirmedAt || !username || !USERNAME_PATTERN.test(username)) return null;
  const resumeSkills = uniqueResumeSkills(resume.skills);
  if (!resumeSkills.length) return null;

  const { normalizeGitHubAnalysis } = require('../routes/AI_routes');
  const result = await aiPost('/github/verify', { username, resumeSkills });
  const analysis = normalizeGitHubAnalysis(result?.analysis, username);
  const verification = normalizeVerification(result?.verification);
  if (!analysis || !verification) throw Object.assign(new Error('Invalid GitHub verification response'), { status: 502 });

  const now = new Date();
  const confirmedAt = resume.githubConfirmedAt || null;
  const { githubSkills, ...verificationFields } = verification;
  const github = {
    ...analysis,
    // Languages plus the frameworks/tools found in dependency files, so downstream matching sees more than languages.
    skills: mergeSkills(analysis.skills, githubSkills),
    ...(actorId ? { analyzedBy: actorId } : {}),
    analyzedAt: now,
    confirmedAt,
    trigger,
  };
  const skillVerification = {
    ...verificationFields,
    githubUsername: username,
    handleConfirmed: Boolean(confirmedAt),
    trigger,
    computedAt: now,
  };

  // Only write if the candidate has not switched to a different handle while we were working.
  const written = await CandidateProfile.updateOne(
    { _id: profile._id, 'resume.githubUsername': username, 'resume.githubConfirmedAt': confirmedAt },
    { $set: { github, skillVerification } }
  );
  if (!written.matchedCount) return null;
  profile.github = github;
  profile.skillVerification = skillVerification;
  return skillVerification;
}

// ---- background scheduling: at most one run per profile, with one coalesced re-run ----
const active = new Set();
const rerun = new Map();

function scheduleGithubVerification(profileId, options = {}) {
  if (!autoVerifyEnabled()) return false;
  const id = String(profileId);
  if (active.has(id)) { rerun.set(id, options); return true; }
  active.add(id);
  setImmediate(async () => {
    let next = options;
    try {
      while (next) {
        rerun.delete(id);
        try {
          const profile = await CandidateProfile.findById(id);
          if (profile) await verifyProfileGithub(profile, next);
        } catch (error) {
          console.warn(`[GitHub verify] profile ${id} failed (${error?.name || 'Error'}${error?.status ? ` ${error.status}` : ''})`);
        }
        next = rerun.get(id) || null;
      }
    } finally {
      active.delete(id);
      rerun.delete(id);
    }
  });
  return true;
}

module.exports = {
  verifyProfileGithub,
  scheduleGithubVerification,
  normalizeVerification,
  autoVerifyEnabled,
};
