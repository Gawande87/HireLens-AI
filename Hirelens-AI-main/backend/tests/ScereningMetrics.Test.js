const test = require('node:test');
const assert = require('node:assert/strict');
const {
  computeSkillMatch, dropOverlappingSkills, NICE_TO_HAVE_WEIGHT,
} = require('../services/screeningMetrics');

test('nice-to-have skills have a lower 30 percent contribution', () => {
  const result = computeSkillMatch(['React'], ['React'], null, ['Docker']);
  assert.equal(NICE_TO_HAVE_WEIGHT, 0.3);
  assert.equal(result.mustHaveScore, 100);
  assert.equal(result.score, 70);
  assert.deepEqual(result.niceToHave.missing, ['Docker']);
});

test('nice-to-have skills can lift a score when present', () => {
  const result = computeSkillMatch(['React'], ['React', 'Docker'], null, ['Docker']);
  assert.equal(result.score, 100);
  assert.deepEqual(result.niceToHave.matched, ['Docker']);
});

test('required skills are not counted again as nice-to-have skills', () => {
  const result = computeSkillMatch(['React'], ['React'], null, ['ReactJS', 'react']);
  assert.equal(result.niceToHave, null);
  assert.deepEqual(dropOverlappingSkills(['React', 'SQL'], ['ReactJS', 'Docker', 'sql']), ['Docker']);
});

test('nice-to-have skills cannot create a score when required skills are empty', () => {
  assert.equal(computeSkillMatch([], ['React'], null, ['React']), null);
});

test('jobs without nice-to-have skills retain the must-have score', () => {
  const plain = computeSkillMatch(['React', 'Node.js'], ['React']);
  const explicitEmpty = computeSkillMatch(['React', 'Node.js'], ['React'], null, []);
  assert.equal(explicitEmpty.score, plain.score);
  assert.equal(explicitEmpty.niceToHave, null);
});
