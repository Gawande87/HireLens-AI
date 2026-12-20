'use strict';

const mongoose = require('mongoose');
const Interview = require('../models/Interview');

function computeInterviewScore(interview) {
  if (!interview || !interview.codingTestResults
    || !Number.isFinite(Number(interview.codingTestResults.scorePercent))
    || Number(interview.codingTestResults.totalTests || 0) <= 0) {
    return null;
  }
  const coding = Math.min(100, Math.max(0, Number(interview.codingTestResults.scorePercent)));
  const rubric = Number(interview.rubricEvaluation?.overallScore);
  if (!Number.isFinite(rubric)) return coding;
  return Math.round(coding * 0.6 + Math.min(100, Math.max(0, rubric)) * 0.4);
}

async function findInterviewScore(candidateId, jobId) {
  if (!mongoose.isValidObjectId(candidateId) || !mongoose.isValidObjectId(jobId)) return null;
  const interview = await Interview.findOne({ candidateId, jobId, status: 'completed' })
    .sort('-completedAt')
    .select('codingTestResults rubricEvaluation.overallScore')
    .lean();
  return computeInterviewScore(interview);
}

module.exports = { computeInterviewScore, findInterviewScore };
