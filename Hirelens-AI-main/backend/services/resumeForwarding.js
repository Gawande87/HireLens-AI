'use strict';

const JobApplication = require('../models/JobApplication');

function createResumeSnapshot(profile) {
  const resume = profile?.resume || {};
  return {
    skills: Array.isArray(resume.skills) ? resume.skills : [],
    education: Array.isArray(resume.education) ? resume.education : [],
    experience: Array.isArray(resume.experience) ? resume.experience : [],
    projects: Array.isArray(resume.projects) ? resume.projects : [],
    githubUsername: resume.githubUsername || '',
    authenticityScore: resume.authenticityScore,
    parsingMode: resume.parsingMode || '',
    parsedAt: resume.parsedAt || null,
  };
}

async function refreshForwardedResume(profile) {
  const snapshot = createResumeSnapshot(profile);
  const forwardedAt = new Date();
  await JobApplication.updateMany(
    { candidateId: profile.candidateId },
    { $set: { resumeSnapshot: snapshot, resumeForwardedAt: forwardedAt } }
  );
  return snapshot;
}

module.exports = { createResumeSnapshot, refreshForwardedResume };
