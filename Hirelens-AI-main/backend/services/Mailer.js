const nodemailer = require('nodemailer');

let transporter = null;

function isMailConfigured() {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function getTransporter() {
  if (transporter) return transporter;
  transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT) || 587,
    secure: String(process.env.SMTP_SECURE || '').toLowerCase() === 'true',
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
  });
  return transporter;
}

const escapeHtml = (value = '') =>
  String(value).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/**
 * Send an email. Never throws: mail failures must not break interview or feedback flows.
 * @returns {Promise<{ sent: boolean, reason?: string }>}
 */
// Strict single-address check. Rejects anything with CR/LF/commas/angle brackets so a value taken from
// user data can never inject extra headers or recipients.
function isValidEmailAddress(value) {
  return typeof value === 'string'
    && value.length <= 254
    && /^[^\s@<>,;"'\\]+@[^\s@<>,;"'\\]+\.[^\s@<>,;"'\\]+$/.test(value);
}

function buildReplyTo(replyTo) {
  if (!replyTo) return undefined;
  const address = typeof replyTo === 'string' ? replyTo : replyTo.address;
  if (!isValidEmailAddress(address)) return undefined;
  const name = typeof replyTo === 'object' && replyTo.name
    ? String(replyTo.name).replace(/[\r\n"<>]/g, ' ').trim().slice(0, 80)
    : '';
  return name ? { name, address } : address;
}

async function sendMail({ to, subject, text, html, replyTo }) {
  if (!to) return { sent: false, reason: 'no_recipient' };
  if (!isMailConfigured()) {
    console.warn('[Mailer] SMTP not configured; email skipped');
    return { sent: false, reason: 'not_configured' };
  }
  try {
    await getTransporter().sendMail({
      from: process.env.MAIL_FROM || `Hirelens AI <${process.env.SMTP_USER}>`,
      to,
      subject,
      text,
      html,
      ...(buildReplyTo(replyTo) ? { replyTo: buildReplyTo(replyTo) } : {}),
    });
    return { sent: true };
  } catch (error) {
    // Log only the error code - never the body, which contains candidate data.
    console.error(`[Mailer] Send failed (${error.code || error.name})`);
    return { sent: false, reason: 'send_failed' };
  }
}

function buildFeedbackEmail({ candidateName, jobTitle, decision, text }) {
  const selected = decision === 'selected';
  const subject = selected
    ? `Update on your application for ${jobTitle}: moving forward`
    : `Update on your application for ${jobTitle}`;
  const appUrl = (process.env.CLIENT_ORIGIN || 'http://localhost:5173').split(',')[0].trim();
  const plain = `Hi ${candidateName || 'there'},\n\n${text}\n\nYou can also view this feedback in your dashboard: ${appUrl}/feedback\n\n- Hirelens AI`;
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:560px;margin:auto;color:#0f172a">
      <h2 style="margin:0 0 4px">${selected ? 'Good news' : 'Application update'}</h2>
      <p style="color:#64748b;margin:0 0 16px">${escapeHtml(jobTitle)}</p>
      <p>Hi ${escapeHtml(candidateName || 'there')},</p>
      <p style="white-space:pre-line;line-height:1.55">${escapeHtml(text)}</p>
      <p><a href="${escapeHtml(appUrl)}/feedback" style="display:inline-block;background:#6366f1;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none">View feedback</a></p>
      <p style="color:#94a3b8;font-size:12px">Sent by Hirelens AI</p>
    </div>`;
  return { subject, text: plain, html };
}

module.exports = { sendMail, isMailConfigured, buildFeedbackEmail, escapeHtml, isValidEmailAddress, buildReplyTo };