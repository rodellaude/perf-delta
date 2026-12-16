/**
 * SMTP Email Client (`dashboard-api/emailClient.js`)
 *
 * Uses `nodemailer` (pure JS, zero native binaries) to verify SMTP connections
 * and send rich HTML performance reports with inline `cid:` chart PNGs and
 * `.xlsx` / `.html` attachments.
 */

import nodemailer from 'nodemailer';

function buildTransporter({ host, port = 587, secure = 'starttls', user = '', pass = '' }) {
  const cleanHost = String(host || '').trim();
  const numPort = Number(port) || 587;
  if (!cleanHost) {
    throw new Error('SMTP host is required.');
  }

  const isSsl = secure === 'ssl' || secure === true || numPort === 465;
  const requireTls = secure === 'starttls';

  const opts = {
    host: cleanHost,
    port: numPort,
    secure: isSsl,
    requireTLS: !isSsl && requireTls,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 30000,
  };

  if (String(user || '').trim()) {
    opts.auth = {
      user: String(user).trim(),
      pass: String(pass || ''),
    };
  }

  return nodemailer.createTransport(opts);
}

function formatSmtpError(err) {
  const msg = String(err?.message || 'SMTP operation failed.');
  if (/534-5\.7\.9|InvalidSecondFactor|Application-specific password required/i.test(msg)) {
    return 'Gmail blocked your regular password (534-5.7.9). Turn on 2-Step Verification on your Google account and generate a 16-character App Password at https://myaccount.google.com/apppasswords, then paste that App Password here.';
  }
  return msg;
}

export async function testSmtpConnection({ host, port, secure, user, pass, from }) {
  try {
    const transporter = buildTransporter({ host, port, secure, user, pass });
    await transporter.verify();
    const sender = String(from || user || '').trim();
    return {
      ok: true,
      message: sender
        ? `SMTP connection verified for ${host}:${port} (From: ${sender}).`
        : `SMTP connection verified for ${host}:${port}.`,
    };
  } catch (err) {
    throw new Error(formatSmtpError(err));
  }
}

export async function sendPerfDeltaEmail({
  smtp,
  to,
  cc = '',
  subject,
  htmlBody,
  textBody = '',
  attachments = [],
}) {
  const cleanTo = String(to || '').trim();
  if (!cleanTo) {
    throw new Error('At least one recipient (To) email address is required.');
  }
  const cleanSubject = String(subject || '').trim() || 'Perf-Delta Performance Report';
  const fromAddr = String(smtp?.from || smtp?.user || '').trim();
  if (!fromAddr) {
    throw new Error('Sender (From) email address is required.');
  }

  const transporter = buildTransporter(smtp);

  const mailAttachments = Array.isArray(attachments)
    ? attachments
        .filter((a) => a && a.filename && a.base64)
        .map((a) => ({
          filename: String(a.filename),
          content: Buffer.from(String(a.base64), 'base64'),
          contentType: a.contentType || 'application/octet-stream',
          ...(a.cid ? { cid: String(a.cid) } : {}),
        }))
    : [];

  try {
    const info = await transporter.sendMail({
      from: fromAddr,
      to: cleanTo,
      ...(String(cc || '').trim() ? { cc: String(cc).trim() } : {}),
      subject: cleanSubject,
      html: String(htmlBody || ''),
      ...(textBody ? { text: String(textBody) } : {}),
      attachments: mailAttachments,
    });

    return {
      ok: true,
      messageId: String(info?.messageId || ''),
      accepted: Array.isArray(info?.accepted) ? info.accepted : [],
      rejected: Array.isArray(info?.rejected) ? info.rejected : [],
    };
  } catch (err) {
    throw new Error(formatSmtpError(err));
  }
}
