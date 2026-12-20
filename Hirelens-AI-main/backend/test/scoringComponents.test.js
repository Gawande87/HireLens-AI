const test = require('node:test');
const assert = require('node:assert/strict');
const { computeInterviewScore } = require('../services/scoringComponents');

test('interview component is absent without objective coding results', () => {
  assert.equal(computeInterviewScore(null), null);
  assert.equal(computeInterviewScore({ rubricEvaluation: { overallScore: 90 } }), null);
});

test('interview component combines coding tests and recruiter rubric only', () => {
  const score = computeInterviewScore({
    codingTestResults: { totalTests: 10, scorePercent: 80 },
    rubricEvaluation: { overallScore: 90 },
    integrityLog: [{ event: 'looking_away' }],
  });
  assert.equal(score, 84);
});
