const { sendMail, escapeHtml } = require('./Mailer');

// Events that warrant an immediate recruiter alert.
const ALERT_LABELS = {
  phone_detected: 'Phone-like object detected in camera frame',
  tab_switch: 'Candidate switched tab / window',
  face_absent: 'Candidate face not visible (hidden or left the frame)',
  multiple_faces: 'More than one face in frame',
  looking_away: 'Candidate looking away from the screen',
};

const SEVERITY = {
  phone_detected: 'high',
  multiple_faces: 'high',
  face_absent: 'medium',
  tab_switch: 'medium',
  looking_away: 'low',
};

// Events that alert immediately; tab_switch/looking_away only after repeated occurrences.
const IMMEDIATE = new Set(['phone_detected', 'multiple_faces', 'face_absent']);
const REPEAT_THRESHOLD = { tab_switch: 3, looking_away: 3 };

// Per-interview, per-event email cooldown so a recruiter's inbox is never flooded.
const EMAIL_COOLDOWN_MS = Number(process.env.INTEGRITY_ALERT_COOLDOWN_MS) || 5 * 60 * 1000;
const MAX_ALERTS = 100;
const lastEmailed = new Map();

function shouldAlert(event, countSoFar) {
  if (IMMEDIATE.has(event)) return true;
  const threshold = REPEAT_THRESHOLD[event];
  return Boolean(threshold) && countSoFar > 0 && countSoFar % threshold === 0;
}

/**
 * Build alert records from newly logged events. `iv` must already include the new events in integrityLog.
 * Mutates iv.integrityAlerts (caller saves). Returns alerts that should also be emailed.
 */
function collectAlerts(iv, newEvents, nowMs = Date.now()) {
  const toEmail = [];
  if (!Array.isArray(iv.integrityAlerts)) iv.integrityAlerts = [];

  for (const ev of newEvents) {
    const count = iv.integrityLog.filter((item) => item.event === ev.event).length;
    if (!shouldAlert(ev.event, count)) continue;
    if (iv.integrityAlerts.length >= MAX_ALERTS) break;

    const alert = {
      event: ev.event,
      severity: SEVERITY[ev.event] || 'low',
      message: ALERT_LABELS[ev.event] || ev.event,
      occurrences: count,
      confidence: ev.confidence,
      timestamp: ev.timestamp || new Date(nowMs),
      acknowledged: false,
    };
    iv.integrityAlerts.push(alert);

    const key = `${iv._id}:${ev.event}`;
    const last = lastEmailed.get(key) || 0;
    if (nowMs - last >= EMAIL_COOLDOWN_MS) {
      lastEmailed.set(key, nowMs);
      toEmail.push(alert);
    }
  }
  return toEmail;
}

function buildAlertEmail({ recruiterName, candidateName, jobTitle, interviewId, alerts }) {
  const appUrl = (process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(',')[0].trim();
  const link = `${appUrl}/recruiter/interviews`;
  const lines = alerts.map((a) => `- [${a.severity.toUpperCase()}] ${a.message} (x${a.occurrences}) at ${new Date(a.timestamp).toISOString()}`);
  const subject = `Integrity alert: ${candidateName || 'Candidate'} - ${jobTitle}`;
  const text =
    `Hi ${recruiterName || 'there'},\n\nPossible unfair practice flagged during a live interview (${jobTitle}, candidate: ${candidateName || 'unknown'}, id ${interviewId}):\n\n` +
    `${lines.join('\n')}\n\nThese signals are automated and advisory only. They are not part of the skill score and must not be used for automatic rejection. Please review before acting.\n\nReview: ${link}`;
  const rows = alerts
    .map((a) => `<li><b>${escapeHtml(a.severity.toUpperCase())}</b> - ${escapeHtml(a.message)} (x${a.occurrences})</li>`)
    .join('');
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#0f172a">
      <h2 style="color:#e11d48;margin:0 0 4px">Integrity alert</h2>
      <p style="color:#64748b;margin:0 0 12px">${escapeHtml(jobTitle)} &middot; ${escapeHtml(candidateName || 'Candidate')}</p>
      <ul style="line-height:1.6">${rows}</ul>
      <p style="font-size:13px;color:#475569">Automated, advisory signals only. Not part of the skill score; never a basis for automatic rejection.</p>
      <p><a href="${escapeHtml(link)}" style="display:inline-block;background:#6366f1;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">Review interview</a></p>
    </div>`;
  return { subject, text, html };
}

/** Fire-and-forget email to the interview's recruiter. Never throws. */
async function emailRecruiter(iv, alerts) {
  if (!alerts.length) return { sent: false, reason: 'no_alerts' };
  try {
    await iv.populate([
      { path: 'recruiterId', select: 'name email' },
      { path: 'candidateId', select: 'name' },
    ]);
    const recruiter = iv.recruiterId;
    if (!recruiter?.email) return { sent: false, reason: 'no_recruiter_email' };
    const mail = buildAlertEmail({
      recruiterName: recruiter.name,
      candidateName: iv.candidateId?.name,
      jobTitle: iv.jobTitle,
      interviewId: iv._id,
      alerts,
    });
    return await sendMail({ to: recruiter.email, ...mail });
  } catch {
    return { sent: false, reason: 'error' };
  }
}

function resetAlertThrottle() {
  lastEmailed.clear();
}

module.exports = {
  ALERT_LABELS,
  collectAlerts,
  buildAlertEmail,
  emailRecruiter,
  resetAlertThrottle,
  shouldAlert,
};