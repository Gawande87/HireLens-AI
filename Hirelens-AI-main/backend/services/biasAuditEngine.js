/**
 * Bias Audit & Disparate Impact Calculator.
 * Provides an advisory score-distribution check. This is not a demographic fairness audit
 * or a certification of compliance with NYC Local Law 144 / EEOC AEDT requirements.
 */
const ScoreRecord = require('../models/ScoreRecord');

async function performBiasAudit(jobId) {
  const records = await ScoreRecord.find({ jobId }).select('weightedScore breakdown createdAt').lean();

  if (!records || records.length === 0) {
    return {
      jobId,
      auditedAt: new Date(),
      sampleSize: 0,
      metrics: {
        meanScore: 0,
        medianScore: 0,
        standardDeviation: 0,
      },
      fourFifthsRatio: 1.0,
      adverseImpactDetected: false,
      auditStatus: 'insufficient_sample_size',
      summary: 'No candidate scores recorded for this job yet.',
    };
  }

  const scores = records.map((r) => r.weightedScore).sort((a, b) => a - b);
  const count = scores.length;
  const sum = scores.reduce((acc, val) => acc + val, 0);
  const meanScore = Number((sum / count).toFixed(2));

  // Median
  const mid = Math.floor(count / 2);
  const medianScore = count % 2 !== 0 ? scores[mid] : Number(((scores[mid - 1] + scores[mid]) / 2).toFixed(2));

  // Standard Deviation
  const variance = scores.reduce((acc, val) => acc + Math.pow(val - meanScore, 2), 0) / count;
  const standardDeviation = Number(Math.sqrt(variance).toFixed(2));

  // Top score tier (>= 80) selection rate vs. Median selection rate (EEOC 4/5ths Rule)
  const topTierCount = scores.filter((s) => s >= 80).length;
  const medianTierCount = scores.filter((s) => s >= medianScore).length;

  const topTierRate = topTierCount / count;
  const medianTierRate = (medianTierCount / count) || 1;
  const fourFifthsRatio = Number(Math.min(1.0, topTierRate / medianTierRate).toFixed(2));

  // Adverse impact flagged if four-fifths ratio < 0.80 and sample >= 5
  const adverseImpactDetected = count >= 5 && fourFifthsRatio < 0.80;

  await ScoreRecord.updateMany({ jobId }, { $set: { biasAuditStatus: 'completed' } });

  return {
    jobId,
    auditedAt: new Date(),
    sampleSize: count,
    metrics: {
      meanScore,
      medianScore,
      standardDeviation,
    },
    fourFifthsRatio,
    adverseImpactDetected,
    auditStatus: adverseImpactDetected ? 'review_required' : 'no_flagged_raised',
    summary: adverseImpactDetected
      ? 'Advisory: Score distribution indicates potential adverse impact under this 4/5ths heuristic; review candidate outcomes and relevant demographic selection rates with a qualified human auditor.'
      : 'No adverse impact signal was flagged by the score-distribution heuristic. This does not constitute a demographic fairness audit or compliance certification.',
  };
}

module.exports = { performBiasAudit };
