// Motor de Prospección — detecta respuestas y rebotes en Gmail.
// Por cada email en frío enviado desde el motor (engine_touches con meta.thread_id) de un lead que
// sigue activo, revisa el hilo en la cuenta de Gmail que lo envió:
//  · Si llegó un mensaje de otra persona después del envío → el lead pasa a «respondió», se corta
//    la secuencia y la respuesta queda en el historial (y como actividad en el CRM si ya está allí).
//  · Si llegó un rebote (mailer-daemon/postmaster) → se anota, se quita el email malo del lead y la
//    secuencia sigue por WhatsApp/LinkedIn.
// Quien responde y no estaba en el CRM entra solo (empresa + contacto + trato en etapa «respondió»).
// Corre sola cada 15 minutos (startEngineRepliesScheduler) y también a demanda desde el panel.

const { google } = require('googleapis');
const supabase = require('../config/supabase');
const { getOAuthClient } = require('../config/googleOAuth');
const { loadBrands } = require('./brandsStore');
const crm = require('./crmSync');

const ACTIVE = ['nuevo', 'en_secuencia'];
const LOOKBACK_DAYS = 45;
const INTERVAL_MS = 15 * 60 * 1000;
const BOUNCE_RE = /mailer-daemon|postmaster|mail delivery (subsystem|system)/i;

const header = (msg, name) => (msg.payload?.headers || []).find((h) => h.name.toLowerCase() === name.toLowerCase())?.value || '';
const addr = (s) => (String(s).match(/<([^>]+)>/)?.[1] || String(s)).trim().toLowerCase();

function gmailFor(conn) {
  const client = getOAuthClient();
  client.setCredentials({ refresh_token: conn.refresh_token });
  return google.gmail({ version: 'v1', auth: client });
}

// Revisa un hilo: devuelve { kind: 'reply'|'bounce', message } con el primer mensaje ajeno posterior al envío.
async function inspectThread(gmail, threadId, ourEmail, sentAtMs) {
  const { data } = await gmail.users.threads.get({ userId: 'me', id: threadId, format: 'metadata', metadataHeaders: ['From', 'Subject'] });
  for (const m of data.messages || []) {
    if (Number(m.internalDate) <= sentAtMs) continue;
    const from = header(m, 'From');
    if (!from || addr(from) === ourEmail) continue;
    if ((m.labelIds || []).includes('SENT')) continue;
    return { kind: BOUNCE_RE.test(from) ? 'bounce' : 'reply', message: { id: m.id, from, subject: header(m, 'Subject'), snippet: m.snippet || '', at: new Date(Number(m.internalDate)).toISOString() } };
  }
  return null;
}

async function checkReplies({ teamMemberId, autoCrm = true } = {}) {
  let brands = null;
  const since = new Date(Date.now() - LOOKBACK_DAYS * 86400000).toISOString();
  let q = supabase.from('engine_touches').select('id, lead_id, meta, created_at, team_member_id, subject').eq('kind', 'sent').eq('channel', 'email').gte('created_at', since).order('created_at', { ascending: false }).limit(1000);
  if (teamMemberId) q = q.eq('team_member_id', teamMemberId);
  const { data: touches, error } = await q;
  if (error) throw error;
  const withThread = (touches || []).filter((t) => t.meta?.thread_id && t.meta?.from);
  if (!withThread.length) return { checked: 0, replies: 0, bounces: 0, errors: 0, toCrm: 0 };

  const leadIds = [...new Set(withThread.map((t) => t.lead_id))];
  const { data: leads } = await supabase.from('engine_leads').select('*').in('id', leadIds).in('status', ACTIVE);
  const activeLeads = new Map((leads || []).map((l) => [l.id, l]));
  // Último email enviado por lead (si hay varios, basta con revisar sus hilos de más nuevo a más viejo)
  const todo = withThread.filter((t) => activeLeads.has(t.lead_id));

  const { data: conns } = await supabase.from('gmail_connections').select('team_member_id, email, refresh_token');
  const clientCache = new Map();
  const clientOf = (tm, email) => {
    const k = `${tm}|${String(email).toLowerCase()}`;
    if (!clientCache.has(k)) {
      const c = (conns || []).find((x) => x.team_member_id === tm && String(x.email).toLowerCase() === String(email).toLowerCase());
      clientCache.set(k, c ? gmailFor(c) : null);
    }
    return clientCache.get(k);
  };

  const out = { checked: 0, replies: 0, bounces: 0, errors: 0, toCrm: 0 };
  const done = new Set();
  for (const t of todo) {
    if (done.has(t.lead_id)) continue;
    const gmail = clientOf(t.team_member_id, t.meta.from);
    if (!gmail) continue;
    out.checked++;
    let found;
    try {
      found = await inspectThread(gmail, t.meta.thread_id, String(t.meta.from).toLowerCase(), new Date(t.created_at).getTime());
    } catch (err) {
      out.errors++;
      if (!/invalid_grant|insufficient|403|404/i.test(String(err?.message || err))) console.warn('[engine-replies]', err.message);
      continue;
    }
    if (!found) continue;
    done.add(t.lead_id);
    const lead = activeLeads.get(t.lead_id);
    const { data: prev } = await supabase.from('engine_touches').select('id, meta').eq('lead_id', lead.id).eq('kind', 'reply');
    if ((prev || []).some((p) => p.meta?.gmail_id === found.message.id)) continue;
    const now = new Date().toISOString();
    if (found.kind === 'reply') {
      out.replies++;
      await supabase.from('engine_touches').insert({ lead_id: lead.id, channel: 'email', kind: 'reply', subject: found.message.subject || null, body: found.message.snippet, meta: { gmail_id: found.message.id, thread_id: t.meta.thread_id, from: found.message.from, at: found.message.at }, team_member_id: t.team_member_id });
      await supabase.from('engine_leads').update({ status: 'respondio', next_touch_at: null, updated_at: now }).eq('id', lead.id);
      // Quien responde entra solo al CRM: empresa + contacto + trato en la etapa de «respondió», a nombre de quien envió.
      if (!lead.crm_deal_id && autoCrm) {
        try {
          const brand = (brands ||= await loadBrands()).find((b) => b.id === lead.brand);
          if (brand) {
            const pushed = await crm.pushToCrm({ lead: { ...lead, status: 'respondio' }, brand, teamMemberId: t.team_member_id, stageHint: 'respondio' });
            Object.assign(lead, { crm_contact_id: pushed.contactId, crm_deal_id: pushed.dealId, crm_company_id: pushed.companyId });
            if (pushed.dealId) out.toCrm++;
          }
        } catch (e) { console.warn('[engine-replies] pasar al CRM:', e.message); }
      }
      if (lead.crm_contact_id || lead.crm_deal_id) {
        await supabase.from('activities').insert({
          type: 'email', title: `Respondió el email en frío${found.message.subject ? ` — ${found.message.subject}` : ''}`.slice(0, 250),
          summary: found.message.snippet.slice(0, 4000), entity_type: lead.crm_deal_id ? 'deal' : 'contact', entity_id: lead.crm_deal_id || lead.crm_contact_id,
          occurred_at: found.message.at, done: true, author_id: t.team_member_id,
        }).then(({ error: e }) => { if (e) console.warn('[engine-replies] actividad CRM:', e.message); });
      }
    } else {
      out.bounces++;
      await supabase.from('engine_touches').insert({ lead_id: lead.id, channel: 'email', kind: 'reply', subject: 'Rebote', body: `El email ${lead.email || ''} rebotó: ${found.message.snippet}`.slice(0, 4000), meta: { gmail_id: found.message.id, thread_id: t.meta.thread_id, bounce: true, bounced_email: lead.email }, team_member_id: t.team_member_id });
      const notes = [lead.notes, `Email rebotado: ${lead.email}`].filter(Boolean).join('\n').slice(0, 1000);
      await supabase.from('engine_leads').update({ email: null, notes, updated_at: now }).eq('id', lead.id);
    }
  }
  return out;
}

function startEngineRepliesScheduler() {
  const run = () => checkReplies().then((r) => { if (r.replies || r.bounces) console.log(`[engine-replies] ${r.replies} respuestas · ${r.bounces} rebotes`); }).catch((e) => console.error('[engine-replies] falló:', e.message));
  setTimeout(run, 120_000);
  setInterval(run, INTERVAL_MS);
  console.log('[engine-replies] activo — revisa respuestas de Gmail cada 15 min');
}

module.exports = { checkReplies, inspectThread, startEngineRepliesScheduler };
