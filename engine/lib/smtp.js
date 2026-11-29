/**
 * LibraMail — Envoi SMTP (nodemailer)
 * Le message est envoyé avec le serveur du compte sélectionné. Une copie MIME
 * sans en-tête Bcc est renvoyée au moteur afin qu'il puisse l'ajouter dans le dossier
 * « Envoyés » du même compte via IMAP.
 */
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const nodemailer = require('nodemailer');
const mailAuth = require('./mail_auth'); // LibraMail 0.5.1 — socle d'authentification mail

function transporter(account) {
  return nodemailer.createTransport({
    host: account.smtp.host,
    port: account.smtp.port || 465,
    secure: account.smtp.secure !== false,
    auth: mailAuth.smtpAuth(account),
  });
}

function normalizeAttachments(attachments) {
  if (attachments != null && !Array.isArray(attachments)) {
    throw new Error('Liste de pièces jointes invalide');
  }
  return (attachments || []).map((attachment, index) => {
    const filename = String(attachment?.filename || `piece-jointe-${index + 1}`);
    if (typeof attachment?.path === 'string' && attachment.path) {
      const stats = fs.statSync(attachment.path);
      if (!stats.isFile()) throw new Error(`Pièce jointe inaccessible : ${filename}`);
      return { filename, path: attachment.path };
    }
    if (typeof attachment?.content === 'string') {
      return { filename, content: Buffer.from(attachment.content, 'base64') };
    }
    throw new Error(`Pièce jointe inaccessible : ${filename}`);
  });
}


function attachmentMetrics(attachments) {
  let count = 0;
  let bytes = 0;

  for (const attachment of attachments || []) {
    count++;
    try {
      if (attachment?.path) {
        bytes += Number(fs.statSync(attachment.path).size) || 0;
      } else if (attachment?.content) {
        bytes += Buffer.from(attachment.content || '', 'base64').length;
      }
    } catch {
      // Le diagnostic ne doit jamais interrompre ni modifier l'envoi.
    }
  }

  return { count, bytes };
}

function smtpDiagnostic(account, mail, error, elapsedMs) {
  const metrics = attachmentMetrics(mail?.attachments);
  return [
    `platform=${process.platform}/${process.arch}`,
    `host=${String(account?.smtp?.host || '(unknown)')}`,
    `port=${Number(account?.smtp?.port) || 465}`,
    `secure=${account?.smtp?.secure !== false}`,
    `attachments=${metrics.count}`,
    `attachmentBytes=${metrics.bytes}`,
    `elapsedMs=${Math.max(0, Number(elapsedMs) || 0)}`,
    `code=${String(error?.code || '')}`,
    `syscall=${String(error?.syscall || '')}`,
    `command=${String(error?.command || '')}`,
    `responseCode=${String(error?.responseCode || '')}`,
  ].join(' ');
}

function closeTransport(transport) {
  if (!transport || typeof transport.close !== 'function') return;
  try {
    transport.close();
  } catch (error) {
    console.warn(`[LibraMail][SMTP] Fermeture transport impossible : ${error.message}`);
  }
}

function createMessage(account, mail) {
  const domain = String(account.email || '').split('@')[1] || 'libramail.local';
  const messageId = mail.messageId || `<${crypto.randomUUID()}@${domain}>`;
  const receiptAddress = String(account.email || account.smtp?.user || account.pop3?.user || account.imap?.user || '').trim();
  const headers = {};

  // MDN : le destinataire reste libre d'accepter ou de refuser l'envoi
  // de l'accusé de lecture. Le second en-tête améliore la compatibilité
  // avec certains clients historiques.
  if (mail.readReceipt && receiptAddress) {
    headers['Disposition-Notification-To'] = receiptAddress;
    headers['X-Confirm-Reading-To'] = receiptAddress;
  }

  return {
    from: { name: account.displayName || '', address: account.email },
    to: mail.to,
    cc: mail.cc || undefined,
    bcc: mail.bcc || undefined,
    subject: mail.subject,
    text: mail.text || undefined,
    html: mail.html || undefined,
    inReplyTo: mail.inReplyTo || undefined,
    references: mail.references || undefined,
    attachments: normalizeAttachments(mail.attachments),
    headers: Object.keys(headers).length ? headers : undefined,
    dsn: mail.deliveryReceipt && receiptAddress ? {
      id: crypto.randomUUID(),
      return: 'headers',
      notify: ['success', 'failure', 'delay'],
      recipient: receiptAddress,
    } : undefined,
    messageId,
    date: new Date(),
  };
}

// Le transport stream est l'API publique de Nodemailer pour générer un MIME
// en mémoire, sans connexion SMTP. Ne pas dépendre de ses chemins internes.
async function buildSentCopy(message) {
  const transport = nodemailer.createTransport({ streamTransport: true, buffer: true, newline: 'windows' });
  try {
    const info = await transport.sendMail({ ...message, bcc: undefined, dsn: undefined });
    if (!Buffer.isBuffer(info.message)) throw new Error('Copie MIME invalide');
    return info.message;
  } finally {
    closeTransport(transport);
  }
}

async function send(account, mail) {
  const message = createMessage(account, mail);
  let transport;
  const startedAt = Date.now();

  try {
    // Préparer la copie avant l'envoi : une erreur de génération MIME ne doit
    // pas faire apparaître un message déjà accepté par SMTP comme non envoyé.
    const raw = await buildSentCopy(message);
    transport = transporter(account);
    const info = await transport.sendMail(message);

    return {
      messageId: info.messageId || message.messageId,
      accepted: info.accepted,
      rejected: info.rejected,
      raw,
    };
  } catch (error) {
    // Pas de retry automatique : après une coupure pendant DATA, le serveur
    // peut avoir accepté le message et une relance risquerait un doublon.
    console.error(
      `[LibraMail][SMTP] Échec envoi ${smtpDiagnostic(account, mail, error, Date.now() - startedAt)}`
    );
    throw error;
  } finally {
    // Notamment sous Windows, ne jamais laisser un transport/socket SMTP
    // survivre à un ECONNRESET ou à une autre erreur d'écriture.
    closeTransport(transport);
  }
}

async function verify(account) {
  const transport = transporter(account);
  try {
    return await transport.verify();
  } finally {
    closeTransport(transport);
  }
}

module.exports = { send, verify };
