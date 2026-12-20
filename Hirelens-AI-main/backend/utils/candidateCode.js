'use strict';

/**
 * Human-friendly candidate ID for recruiters, derived from the candidate's Mongo ObjectId.
 * It is deterministic (no extra storage or migration); `candidateId` remains the real key.
 *   64a1f0c2e4b0a1d2c3e4f567  ->  HL-C3E4F567
 */
function candidateCode(candidateId) {
  const id = String(candidateId ?? '');
  if (!/^[a-f0-9]{24}$/i.test(id)) return null;
  return `HL-${id.slice(-8).toUpperCase()}`;
}

module.exports = { candidateCode };
