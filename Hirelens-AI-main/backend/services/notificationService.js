const crypto = require('crypto');
const {
  buildInterviewInvitationEmail,
  buildOfferEmail,
  buildRejectionEmail,
  buildAppealReceiptEmail,
  buildStageChangeEmail,
} = require('../utils/emailTemplates');

function isSafeWebhookUrl(urlString) {
  if (!urlString || typeof urlString !== 'string') {
    return { safe: false, reason: 'Invalid or missing webhookUrl' };
  }
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    return { safe: false, reason: 'Malformed webhookUrl' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { safe: false, reason: `Disallowed protocol '${parsed.protocol}'` };
  }

  let hostname = parsed.hostname.toLowerCase().trim();
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    hostname = hostname.slice(1, -1);
  }

  // Block localhost, loopbacks, 0.0.0.0
  if (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '0.0.0.0' ||
    hostname === '::1' ||
    hostname === '::' ||
    hostname.endsWith('.localhost') ||
    hostname.endsWith('.local')
  ) {
    return { safe: false, reason: 'Webhook URL targets loopback or local address' };
  }

  // Block cloud metadata endpoints
  if (
    hostname === '169.254.169.254' ||
    hostname === 'metadata.google.internal' ||
    hostname === 'instance-data'
  ) {
    return { safe: false, reason: 'Webhook URL targets cloud metadata service' };
  }

  // Check IPv4 addresses
  const ipv4Match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(hostname);
  if (ipv4Match) {
    const octets = ipv4Match.slice(1, 5).map(Number);
    if (octets.some((o) => o < 0 || o > 255)) {
      return { safe: false, reason: 'Invalid IPv4 octets' };
    }
    const [o1, o2] = octets;

    // Loopback 127.0.0.0/8
    if (o1 === 127) {
      return { safe: false, reason: 'Webhook URL targets loopback subnet 127.0.0.0/8' };
    }
    // 0.0.0.0/8
    if (o1 === 0) {
      return { safe: false, reason: 'Webhook URL targets 0.0.0.0/8' };
    }
    // 10.0.0.0/8
    if (o1 === 10) {
      return { safe: false, reason: 'Webhook URL targets private network 10.0.0.0/8' };
    }
    // 172.16.0.0/12 (172.16 - 172.31)
    if (o1 === 172 && o2 >= 16 && o2 <= 31) {
      return { safe: false, reason: 'Webhook URL targets private network 172.16.0.0/12' };
    }
    // 192.168.0.0/16
    if (o1 === 192 && o2 === 168) {
      return { safe: false, reason: 'Webhook URL targets private network 192.168.0.0/16' };
    }
    // 100.64.0.0/10 (CGNAT 100.64 - 100.127)
    if (o1 === 100 && o2 >= 64 && o2 <= 127) {
      return { safe: false, reason: 'Webhook URL targets shared address space 100.64.0.0/10' };
    }
    // 169.254.0.0/16
    if (o1 === 169 && o2 === 254) {
      return { safe: false, reason: 'Webhook URL targets link-local / cloud metadata 169.254.0.0/16' };
    }
  }

  // IPv6 private / link-local
  if (
    hostname.startsWith('fe80:') ||
    hostname.startsWith('fc00:') ||
    hostname.startsWith('fd00:') ||
    hostname.startsWith('::ffff:127.') ||
    hostname.startsWith('::ffff:10.') ||
    hostname.startsWith('::ffff:192.168.') ||
    hostname.startsWith('::ffff:169.254.')
  ) {
    return { safe: false, reason: 'Webhook URL targets private or link-local IPv6 range' };
  }

  return { safe: true, parsed };
}

class NotificationDispatcher {
  constructor(options = {}) {
    this.provider = options.provider || 'mock'; // 'mock' | 'log' | 'webhook'
    this.sentEvents = [];
    this.sentEmails = [];
  }

  generateSignature(payload, secret) {
    const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
    return crypto.createHmac('sha256', secret).update(raw).digest('hex');
  }

  async sendEmail({ to, subject, html, text, attachments = [] }) {
    if (!to || !subject) {
      return { sent: false, reason: 'Recipient email and subject are required' };
    }

    // 1. Resend API
    if (process.env.RESEND_API_KEY) {
      try {
        const payload = {
          from: process.env.EMAIL_FROM || 'HireLens AI <notifications@hirelens.ai>',
          to: Array.isArray(to) ? to : [to],
          subject,
          html,
          text,
        };
        if (Array.isArray(attachments) && attachments.length > 0) {
          payload.attachments = attachments.map((a) => ({
            filename: a.filename,
            content: Buffer.isBuffer(a.content) ? a.content.toString('base64') : a.content,
          }));
        }
        const response = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(payload),
          signal: AbortSignal.timeout(5000),
        });
        const data = await response.json().catch(() => ({}));
        return { sent: response.ok, status: response.status, data, provider: 'resend' };
      } catch (err) {
        return { sent: false, error: err.message, provider: 'resend' };
      }
    }

    // 2. SMTP Transport (if configured)
    if (process.env.SMTP_HOST) {
      try {
        let nodemailer;
        try {
          nodemailer = require('nodemailer');
        } catch (_) {}
        if (nodemailer) {
          const transporter = nodemailer.createTransport({
            host: process.env.SMTP_HOST,
            port: Number(process.env.SMTP_PORT) || 587,
            secure: process.env.SMTP_SECURE === 'true',
            auth: {
              user: process.env.SMTP_USER,
              pass: process.env.SMTP_PASS,
            },
          });
          const info = await transporter.sendMail({
            from: process.env.EMAIL_FROM || 'HireLens AI <notifications@hirelens.ai>',
            to,
            subject,
            html,
            text,
            attachments,
          });
          return { sent: true, messageId: info.messageId, provider: 'smtp' };
        }
      } catch (smtpErr) {
        // Fall through to mock recording
      }
    }

    // 3. Mock / Local Development / Testing
    const emailRecord = {
      to,
      subject,
      html,
      text,
      attachments,
      timestamp: new Date().toISOString(),
    };
    this.sentEmails.push(emailRecord);
    return { sent: true, provider: 'mock', email: emailRecord };
  }

  async dispatchWebhook(webhookUrl, payload, secret = 'hirelens-webhook-secret-dev') {
    const check = isSafeWebhookUrl(webhookUrl);
    if (!check.safe) {
      return { dispatched: false, reason: check.reason };
    }

    const body = JSON.stringify({
      id: crypto.randomUUID(),
      timestamp: new Date().toISOString(),
      ...payload,
    });

    const signature = this.generateSignature(body, secret);

    try {
      const response = await fetch(webhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-HireLens-Signature': signature,
          'User-Agent': 'HireLens-Webhook-Dispatcher/1.0',
        },
        body,
        signal: AbortSignal.timeout(3000),
      }).catch((err) => ({ ok: false, status: 0, statusText: err.message }));

      return { dispatched: true, status: response.status };
    } catch (err) {
      return { dispatched: false, error: err.message };
    }
  }

  async notifyStageChange({ candidateEmail, jobTitle, previousStage, newStage, changedBy, note, webhookUrl, webhookSecret, applicationId }) {
    const event = {
      eventType: 'APPLICATION_STAGE_CHANGED',
      candidateEmail,
      jobTitle,
      previousStage,
      newStage,
      changedBy,
      note: note || '',
      applicationId: applicationId || null,
      timestamp: new Date().toISOString(),
    };

    this.sentEvents.push(event);

    if (candidateEmail) {
      let template;
      const attachments = [];
      const candidateName = candidateEmail.split('@')[0];
      if (newStage === 'offered') {
        template = buildOfferEmail({ candidateName, jobTitle, recruiterEmail: changedBy, notes: note });
        try {
          const { generateOfferLetterPDF } = require('./pdfService');
          const pdfBuffer = await generateOfferLetterPDF({
            candidateName,
            jobTitle,
          });
          attachments.push({
            filename: `${jobTitle.replace(/[^a-zA-Z0-9_-]/g, '_')}_Offer_Letter.pdf`,
            content: pdfBuffer,
            contentType: 'application/pdf',
          });
        } catch (pdfErr) {
          console.warn('[Notification] Could not attach PDF offer letter:', pdfErr.message);
        }
      } else if (newStage === 'rejected') {
        const appUrl = (process.env.APP_URL || 'http://localhost:5173').replace(/\/+$/, '');
        const appealUrl = applicationId ? `${appUrl}/jobs/applications/${applicationId}/appeal` : '';
        template = buildRejectionEmail({ candidateName, jobTitle, notes: note, appealUrl });
      } else {
        template = buildStageChangeEmail({ candidateName, jobTitle, newStage, note });
      }
      await this.sendEmail({ to: candidateEmail, ...template, attachments }).catch(() => {});
    }

    if (webhookUrl) {
      await this.dispatchWebhook(webhookUrl, event, webhookSecret);
    }

    return event;
  }

  async notifyInterviewScheduled({ candidateEmail, recruiterEmail, jobTitle, scheduledAt, interviewUrl, webhookUrl, webhookSecret }) {
    const event = {
      eventType: 'INTERVIEW_SCHEDULED',
      candidateEmail,
      recruiterEmail,
      jobTitle,
      scheduledAt,
      interviewUrl: interviewUrl || '#',
      timestamp: new Date().toISOString(),
    };

    this.sentEvents.push(event);

    if (candidateEmail) {
      const candidateName = candidateEmail.split('@')[0];
      const template = buildInterviewInvitationEmail({
        candidateName,
        jobTitle,
        interviewUrl: interviewUrl || '#',
        scheduledAt,
      });
      await this.sendEmail({ to: candidateEmail, ...template }).catch(() => {});
    }

    if (webhookUrl) {
      await this.dispatchWebhook(webhookUrl, event, webhookSecret);
    }

    return event;
  }

  async notifyAppealSubmitted({ candidateEmail, jobTitle, appealReason, webhookUrl, webhookSecret }) {
    const event = {
      eventType: 'ADVERSE_DECISION_APPEAL_SUBMITTED',
      candidateEmail,
      jobTitle,
      appealReason,
      timestamp: new Date().toISOString(),
    };

    this.sentEvents.push(event);

    if (candidateEmail) {
      const candidateName = candidateEmail.split('@')[0];
      const template = buildAppealReceiptEmail({ candidateName, jobTitle });
      await this.sendEmail({ to: candidateEmail, ...template }).catch(() => {});
    }

    if (webhookUrl) {
      await this.dispatchWebhook(webhookUrl, event, webhookSecret);
    }

    return event;
  }

  clear() {
    this.sentEvents = [];
    this.sentEmails = [];
  }
}

const defaultDispatcher = new NotificationDispatcher({ provider: process.env.NOTIFICATION_PROVIDER || 'mock' });

module.exports = defaultDispatcher;
module.exports.NotificationDispatcher = NotificationDispatcher;
module.exports.isSafeWebhookUrl = isSafeWebhookUrl;
