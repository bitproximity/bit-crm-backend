// Motor de Prospección — envío de emails desde la cuenta de Gmail que cada persona conectó en el CRM.
// Requiere el permiso gmail.send: quien conectó Gmail antes de que existiera debe reconectar
// (CRM → Perfil → Conectar Gmail) para aceptar el nuevo permiso.

const { google } = require('googleapis');
const supabase = require('../config/supabase');
const { getOAuthClient } = require('../config/googleOAuth');
const { primaryFirst } = require('../utils/googleConnections');

class SendError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

async function listConnections(teamMemberId) {
  const { data } = await supabase.from('gmail_connections').select('*').eq('team_member_id', teamMemberId);
  return primaryFirst(data || []).map((c) => ({ email: c.email, is_primary: c.is_primary === true }));
}

// RFC 2047 para asuntos y nombres con tildes/ñ
const encodeHeader = (s) => (/^[\x20-\x7e]*$/.test(s) ? s : `=?UTF-8?B?${Buffer.from(s, 'utf8').toString('base64')}?=`);
const escapeHtml = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

function buildRaw({ from, fromName, to, subject, body, replyTo }) {
  const clean = (v) => String(v || '').replace(/[\r\n]+/g, ' ').trim();
  const boundary = `bitmotor_${Date.now().toString(36)}`;
  const html = `<div style="font-family:Arial,Helvetica,sans-serif;font-size:14px;line-height:1.55;color:#1a1a1a">${escapeHtml(body).replace(/\n/g, '<br>')}</div>`;
  const lines = [
    `From: ${fromName ? `${encodeHeader(clean(fromName))} <${clean(from)}>` : clean(from)}`,
    `To: ${clean(to)}`,
    `Subject: ${encodeHeader(clean(subject))}`,
    replyTo ? `Reply-To: ${clean(replyTo)}` : null,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(body, 'utf8').toString('base64'),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(html, 'utf8').toString('base64'),
    `--${boundary}--`,
  ].filter((l) => l !== null);
  return Buffer.from(lines.join('\r\n'), 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

const EMAIL_RE = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

async function sendEmail({ teamMemberId, from, fromName, to, subject, body }) {
  if (!EMAIL_RE.test(String(to || ''))) throw new SendError('El prospecto no tiene un email válido.');
  if (!String(subject || '').trim() || !String(body || '').trim()) throw new SendError('Falta asunto o cuerpo del email.');
  const { data: conns } = await supabase.from('gmail_connections').select('*').eq('team_member_id', teamMemberId);
  const list = primaryFirst(conns || []);
  if (!list.length) throw new SendError('No tienes Gmail conectado. Conéctalo en el CRM → Perfil → Gmail.', 412);
  const conn = from ? list.find((c) => String(c.email).toLowerCase() === String(from).toLowerCase()) : list[0];
  if (!conn) throw new SendError(`La cuenta ${from} no está conectada a tu usuario del CRM.`);

  const client = getOAuthClient();
  client.setCredentials({ refresh_token: conn.refresh_token });
  const gmail = google.gmail({ version: 'v1', auth: client });
  try {
    const raw = buildRaw({ from: conn.email, fromName, to, subject, body });
    const { data } = await gmail.users.messages.send({ userId: 'me', requestBody: { raw } });
    return { id: data.id, threadId: data.threadId, from: conn.email };
  } catch (err) {
    const msg = String(err?.message || err);
    if (/insufficient|scope|PERMISSION_DENIED/i.test(msg) || err?.code === 403) {
      throw new SendError(`Gmail (${conn.email}) no tiene permiso de envío. Reconecta Gmail en el CRM → Perfil para aceptar el permiso «enviar correo».`, 412);
    }
    if (/invalid_grant/i.test(msg)) throw new SendError(`La conexión de Gmail (${conn.email}) venció. Reconéctala en el CRM → Perfil.`, 412);
    throw new SendError(`Gmail rechazó el envío: ${msg}`, 502);
  }
}

module.exports = { sendEmail, listConnections, buildRaw, SendError };
