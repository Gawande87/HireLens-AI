// HTML + plain-text email builders used by services/notificationService.js.
// Every builder returns { subject, html, text }. All dynamic values are HTML-escaped.

const BRAND = 'HireLens AI';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function titleCase(value) {
  return String(value ?? '')
    .replace(/[_-]+/g, ' ')
    .replace(/\w\S*/g, (w) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase());
}

function displayName(name) {
  const clean = String(name ?? '').replace(/[._-]+/g, ' ').trim();
  return clean ? titleCase(clean) : 'there';
}

function formatDate(value) {
  if (!value) return 'to be confirmed';
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? 'to be confirmed' : d.toUTCString();
}

function safeUrl(url) {
  try {
    const parsed = new URL(String(url));
    return ['http:', 'https:'].includes(parsed.protocol) ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function layout({ heading, bodyHtml, ctaLabel, ctaUrl }) {
  const href = safeUrl(ctaUrl);
  const cta = href && ctaLabel
    ? `<p style="margin:24px 0"><a href="${escapeHtml(href)}" style="background:#4f46e5;color:#ffffff;padding:12px 20px;border-radius:10px;text-decoration:none;font-weight:600">${escapeHtml(ctaLabel)}</a></p>`
    : '';
  return `<!doctype html>
<html><body style="margin:0;background:#f8fafc;font-family:Arial,Helvetica,sans-serif;color:#0f172a">
  <div style="max-width:560px;margin:0 auto;padding:24px">
    <div style="background:#ffffff;border:1px solid #e2e8f0;border-radius:16px;padding:28px">
      <p style="margin:0 0 4px;font-size:12px;letter-spacing:.08em;text-transform:uppercase;color:#6366f1;font-weight:700">${BRAND}</p>
      <h1 style="margin:0 0 16px;font-size:20px;color:#0f172a">${escapeHtml(heading)}</h1>
      ${bodyHtml}
      ${cta}
    </div>
    <p style="margin:16px 0 0;font-size:11px;color:#64748b;text-align:center">
      Automated screening results are advisory. A human reviews every hiring decision.
    </p>
  </div>
</body></html>`;
}

function noteBlock(note) {
  const clean = String(note ?? '').trim();
  if (!clean) return { html: '', text: '' };
  return {
    html: `<p style="margin:16px 0 0;padding:12px;background:#f1f5f9;border-radius:8px;font-size:14px">${escapeHtml(clean)}</p>`,
    text: `\nNote from the hiring team: ${clean}\n`,
  };
}

function buildInterviewInvitationEmail({ candidateName, jobTitle, interviewUrl, scheduledAt }) {
  const name = displayName(candidateName);
  const when = formatDate(scheduledAt);
  const subject = `Your technical interview for ${jobTitle || 'your application'}`;
  const bodyHtml = `
    <p>Hi ${escapeHtml(name)},</p>
    <p>You have been invited to complete a technical interview for <strong>${escapeHtml(jobTitle || 'the role')}</strong>.</p>
    <p>Available from: <strong>${escapeHtml(when)}</strong></p>
    <p style="font-size:14px;color:#475569">The session uses your camera for presence checks only. No video or audio is recorded, and these signals never cause automatic rejection.</p>`;
  const link = safeUrl(interviewUrl);
  const text = `Hi ${name},\n\nYou have been invited to complete a technical interview for ${jobTitle || 'the role'}.\nAvailable from: ${when}\n${link ? `Start here: ${link}\n` : ''}\nThe session uses your camera for presence checks only; nothing is recorded.\n`;
  return { subject, html: layout({ heading: 'Interview invitation', bodyHtml, ctaLabel: 'Open interview room', ctaUrl: interviewUrl }), text };
}

function buildOfferEmail({ candidateName, jobTitle, recruiterEmail, notes }) {
  const name = displayName(candidateName);
  const note = noteBlock(notes);
  const subject = `Offer of employment: ${jobTitle || 'your application'}`;
  const bodyHtml = `
    <p>Hi ${escapeHtml(name)},</p>
    <p>Congratulations! We are delighted to offer you the position of <strong>${escapeHtml(jobTitle || 'the role')}</strong>.</p>
    <p>Your offer letter is attached to this email as a PDF.</p>
    ${note.html}
    ${recruiterEmail ? `<p style="font-size:14px;color:#475569">Questions? Reply to ${escapeHtml(recruiterEmail)}.</p>` : ''}`;
  const text = `Hi ${name},\n\nCongratulations! We are delighted to offer you the position of ${jobTitle || 'the role'}.\nYour offer letter is attached as a PDF.\n${note.text}${recruiterEmail ? `\nQuestions? Contact ${recruiterEmail}.\n` : ''}`;
  return { subject, html: layout({ heading: 'You have an offer', bodyHtml }), text };
}

function buildRejectionEmail({ candidateName, jobTitle, notes, appealUrl }) {
  const name = displayName(candidateName);
  const note = noteBlock(notes);
  const link = safeUrl(appealUrl);
  const subject = `Update on your application: ${jobTitle || 'your application'}`;
  const bodyHtml = `
    <p>Hi ${escapeHtml(name)},</p>
    <p>Thank you for your interest in <strong>${escapeHtml(jobTitle || 'the role')}</strong>. After careful review, we will not be moving forward with your application at this time.</p>
    ${note.html}
    <p style="font-size:14px;color:#475569">If you believe this decision should be reconsidered, you can request a human review of your application and explain why.</p>`;
  const text = `Hi ${name},\n\nThank you for your interest in ${jobTitle || 'the role'}. After careful review, we will not be moving forward with your application at this time.\n${note.text}\nYou can request a human review of this decision${link ? `: ${link}` : ' from your candidate dashboard.'}\n`;
  return { subject, html: layout({ heading: 'Application update', bodyHtml, ctaLabel: 'Request human review', ctaUrl: appealUrl }), text };
}

function buildAppealReceiptEmail({ candidateName, jobTitle }) {
  const name = displayName(candidateName);
  const subject = `We received your appeal: ${jobTitle || 'your application'}`;
  const bodyHtml = `
    <p>Hi ${escapeHtml(name)},</p>
    <p>We have received your request for a human review of the decision on <strong>${escapeHtml(jobTitle || 'your application')}</strong>.</p>
    <p>A member of the hiring team will review it and you will be notified of the outcome.</p>`;
  const text = `Hi ${name},\n\nWe have received your request for a human review of the decision on ${jobTitle || 'your application'}. A member of the hiring team will review it and you will be notified of the outcome.\n`;
  return { subject, html: layout({ heading: 'Appeal received', bodyHtml }), text };
}

function buildStageChangeEmail({ candidateName, jobTitle, newStage, note }) {
  const name = displayName(candidateName);
  const stage = titleCase(newStage || 'updated');
  const n = noteBlock(note);
  const subject = `Application update: ${jobTitle || 'your application'} is now "${stage}"`;
  const bodyHtml = `
    <p>Hi ${escapeHtml(name)},</p>
    <p>Your application for <strong>${escapeHtml(jobTitle || 'the role')}</strong> has moved to the <strong>${escapeHtml(stage)}</strong> stage.</p>
    ${n.html}`;
  const text = `Hi ${name},\n\nYour application for ${jobTitle || 'the role'} has moved to the "${stage}" stage.\n${n.text}`;
  return { subject, html: layout({ heading: 'Application update', bodyHtml }), text };
}

module.exports = {
  escapeHtml,
  buildInterviewInvitationEmail,
  buildOfferEmail,
  buildRejectionEmail,
  buildAppealReceiptEmail,
  buildStageChangeEmail,
};
