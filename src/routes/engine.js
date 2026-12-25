// src/routes/engine.js — Motor de Prospección (prospeccion.bitproximity.com)
// Montado en server.js: app.use('/api/engine', require('./routes/engine'));
//
// Flujo: Buscar (Apollo · Lusha · Google Maps) → Agregar al motor (engine_leads, por marca) →
// Revelar email/teléfono → Generar mensaje con IA (email · WhatsApp · LinkedIn · llamada) →
// Enviar email por Gmail / abrir WhatsApp/LinkedIn y marcar enviado → cadencia automática →
// Pasar al CRM (empresa + contacto + trato en el embudo de la marca).
//
// Permisos: página 'b2b' (admin y outbound). Lo que gasta créditos de Lusha/Apollo (búsqueda de Lusha
// y revelado) es solo admin. Requiere la migración 083_motor_prospeccion.sql.

const express = require('express');
const supabase = require('../config/supabase');
const { requireAuth } = require('../middleware/auth');
const { requirePage, roleCanAccess } = require('../middleware/pagePermissions');
const { loadCompanyMap, normalizeCompanyName, cleanName } = require('../utils/mergeRecords');
const { logAudit } = require('../utils/audit');
const { DEFAULT_BRANDS } = require('../engine/brands');
const sources = require('../engine/sources');
const { generateMessage } = require('../engine/ai');
const gmail = require('../engine/gmailSend');

const router = express.Router();
router.use(requireAuth);
router.use(requirePage('b2b'));

const STATUSES = ['nuevo', 'en_secuencia', 'respondio', 'reunion', 'descartado', 'ganado'];
const ACTIVE = ['nuevo', 'en_secuencia'];
const CHANNELS = ['email', 'whatsapp', 'linkedin', 'llamada', 'nota'];
const LEAD_FIELDS = ['first_name', 'last_name', 'title', 'email', 'phone', 'linkedin_url', 'company_name', 'company_domain', 'website', 'industry', 'city', 'country', 'address', 'rating', 'reviews', 'maps_url', 'notes'];

const canSpend = (req) => roleCanAccess(req.teamMember, '__admin_only__');
const isMissingTable = (e) => !!e && (e.code === '42P01' || e.code === 'PGRST205' || /engine_(leads|touches)/.test(String(e.message || '')) && /does not exist|schema cache|not find/i.test(String(e.message || '')));

function fail(res, err) {
  if (isMissingTable(err)) {
    return res.status(503).json({ code: 'MIGRATION_MISSING', error: 'Falta correr la migración 083_motor_prospeccion.sql en el Supabase del CRM.' });
  }
  const status = err?.status && err.status >= 400 && err.status < 600 ? err.status : 500;
  if (status >= 500) console.error('[engine]', err);
  return res.status(status).json({ error: err?.message || 'Error interno del motor.' });
}
const must = ({ data, error }) => { if (error) throw error; return data; };

// Límite simple por persona para lo que cuesta dinero (búsquedas e IA): 60 cada 10 min.
const hits = new Map();
function limited(id, max = 60) {
  const now = Date.now();
  const arr = (hits.get(id) || []).filter((t) => now - t < 600000);
  if (arr.length >= max) { hits.set(id, arr); return true; }
  arr.push(now); hits.set(id, arr);
  return false;
}

// ── Marcas ───────────────────────────────────────────────────────────────────
async function loadBrands() {
  const { data } = await supabase.from('crm_settings').select('value').eq('key', 'engine_brands').maybeSingle();
  const saved = Array.isArray(data?.value?.brands) ? data.value.brands : [];
  return DEFAULT_BRANDS.map((def) => {
    const s = saved.find((b) => b && b.id === def.id) || {};
    return { ...def, ...s, sender: { ...def.sender, ...(s.sender || {}) }, cadence: Array.isArray(s.cadence) && s.cadence.length ? s.cadence : def.cadence };
  });
}
async function brandOf(id) {
  const b = (await loadBrands()).find((x) => x.id === id);
  if (!b) throw Object.assign(new Error(`Marca desconocida: ${id}`), { status: 400 });
  return b;
}

// Encaje 0-100 con motivos (src/engine/scoring.js)
const { scoreLead, scoreDetail } = require('../engine/scoring');
const replies = require('../engine/replies');

// ── Tope de Google Maps ──────────────────────────────────────────────────────
// Cada búsqueda con teléfono/web es un evento «Text Search Enterprise»: Google regala 1.000 al mes
// (se reinicia el día 1, hora del Pacífico). El motor corta en PLACES_MONTHLY_CAP (900 por defecto)
// para no pagar nunca. Contador en crm_settings ('engine_places_usage').
const PLACES_MONTHLY_CAP = () => Math.max(0, parseInt(process.env.PLACES_MONTHLY_CAP || '900', 10));
const placesMonth = () => new Date(Date.now() - 8 * 3600000).toISOString().slice(0, 7); // mes en hora del Pacífico
async function placesUsage() {
  const { data } = await supabase.from('crm_settings').select('value').eq('key', 'engine_places_usage').maybeSingle();
  const v = data?.value || {};
  return { month: placesMonth(), used: v.month === placesMonth() ? Number(v.used) || 0 : 0, cap: PLACES_MONTHLY_CAP() };
}
async function reservePlacesCall() {
  const u = await placesUsage();
  if (u.used >= u.cap) {
    throw Object.assign(new Error(`Google Maps llegó al tope gratis del mes (${u.used}/${u.cap} búsquedas). Se reactiva el día 1. Usa Apollo o Lusha mientras tanto.`), { status: 429 });
  }
  must(await supabase.from('crm_settings').upsert({ key: 'engine_places_usage', value: { month: u.month, used: u.used + 1 }, updated_at: new Date().toISOString() }, { onConflict: 'key' }));
}

// ── Configuración ────────────────────────────────────────────────────────────
router.get('/config', async (req, res) => {
  try {
    const [brands, connections] = await Promise.all([loadBrands(), gmail.listConnections(req.teamMember.id)]);
    const { data: pipelines } = await supabase.from('pipelines').select('id, name, pipeline_stages(id, name, position)').order('position', { ascending: true });
    res.json({
      me: { id: req.teamMember.id, name: req.teamMember.full_name || req.teamMember.email, email: req.teamMember.email, role: req.teamMember.role },
      canSpend: canSpend(req),
      sources: sources.sourcesStatus(),
      placesUsage: await placesUsage().catch(() => null),
      lushaUsage: canSpend(req) ? await sources.lushaUsage().catch(() => null) : null,
      gmail: connections,
      brands,
      statuses: STATUSES,
      pipelines: (pipelines || []).map((p) => ({ id: p.id, name: p.name, stages: (p.pipeline_stages || []).sort((a, b) => a.position - b.position).map((s) => ({ id: s.id, name: s.name })) })),
    });
  } catch (err) { fail(res, err); }
});

router.put('/brands', async (req, res) => {
  try {
    if (!canSpend(req)) return res.status(403).json({ error: 'Solo un admin puede editar las marcas.' });
    const incoming = Array.isArray(req.body?.brands) ? req.body.brands : [];
    const allowed = ['pitch', 'mechanism', 'proof', 'pains', 'industries', 'titles', 'departments', 'placesQueries', 'cta', 'meetingUrl', 'sender', 'cadence', 'pipelineId', 'stageId'];
    const brands = incoming.filter((b) => DEFAULT_BRANDS.some((d) => d.id === b?.id)).map((b) => {
      const out = { id: b.id };
      for (const k of allowed) if (b[k] !== undefined) out[k] = b[k];
      if (Array.isArray(out.cadence)) out.cadence = out.cadence.slice(0, 12).map((c) => ({ day: Math.max(0, Math.min(90, parseInt(c.day, 10) || 0)), channel: CHANNELS.includes(c.channel) ? c.channel : 'email', goal: String(c.goal || '').slice(0, 300) }));
      return out;
    });
    must(await supabase.from('crm_settings').upsert({ key: 'engine_brands', value: { brands }, updated_at: new Date().toISOString() }, { onConflict: 'key' }));
    res.json({ brands: await loadBrands() });
  } catch (err) { fail(res, err); }
});

// ── Búsqueda ─────────────────────────────────────────────────────────────────
async function annotate(candidates, brandId) {
  if (!candidates.length) return;
  const keys = candidates.map((c) => c.source_key).filter(Boolean);
  const names = [...new Set(candidates.map((c) => c.company_name).filter(Boolean))];
  const [byKey, byCompany] = await Promise.all([
    keys.length ? supabase.from('engine_leads').select('id, brand, source_key, status').in('source_key', keys) : { data: [] },
    names.length ? supabase.from('engine_leads').select('id, brand, company_name, status').in('company_name', names.slice(0, 200)) : { data: [] },
  ]);
  if (byKey.error && !isMissingTable(byKey.error)) throw byKey.error;
  let companyMap = null;
  try { companyMap = await loadCompanyMap(); } catch { companyMap = null; }
  for (const c of candidates) {
    const same = (byKey.data || []).find((l) => l.source_key === c.source_key && l.brand === brandId);
    const other = (byCompany.data || []).filter((l) => l.company_name === c.company_name);
    c.in_engine = same ? { id: same.id, status: same.status } : null;
    c.company_in_engine = other.map((l) => ({ brand: l.brand, status: l.status }));
    c.crm_company_id = companyMap ? companyMap.get(normalizeCompanyName(c.company_name)) || null : null;
  }
}

router.post('/search', async (req, res) => {
  try {
    const { source, brand: brandId, filters = {}, page } = req.body || {};
    const brand = await brandOf(brandId);
    if (limited(req.teamMember.id)) return res.status(429).json({ error: 'Demasiadas búsquedas seguidas. Espera unos minutos.' });
    let out;
    const p = Math.min(100, Math.max(1, parseInt(page, 10) || 1));
    if (source === 'apollo') out = await sources.apollo({ ...filters, page: p });
    else if (source === 'lusha') {
      if (!canSpend(req)) return res.status(403).json({ error: 'La búsqueda en Lusha gasta créditos: solo admin.' });
      out = await sources.lusha({ ...filters, page: p });
    } else if (source === 'places') {
      await reservePlacesCall(); // tope mensual para no salir del cupo gratis de Google
      out = await sources.places(filters);
    }
    else return res.status(400).json({ error: 'Fuente desconocida (apollo, lusha o places).' });
    await annotate(out.candidates, brand.id);
    const ctx = { titles: filters.titles, keywords: filters.keywords || filters.query };
    out.candidates.forEach((c) => { const d = scoreDetail(c, brand, ctx); c.score = d.score; c.score_reasons = d.reasons; });
    out.candidates.sort((a, b) => b.score - a.score);
    out.known = out.candidates.filter((c) => c.in_engine || c.crm_company_id).length;
    if (source === 'lusha') out.lushaUsage = await sources.lushaUsage().catch(() => null);
    res.json({ ...out, page: p });
  } catch (err) { fail(res, err); }
});

// Decisores de una empresa (p. ej. un negocio que llegó por Google Maps): Apollo por dominio.
router.post('/leads/:id/decision-makers', async (req, res) => {
  try {
    const lead = must(await supabase.from('engine_leads').select('*').eq('id', req.params.id).single());
    const brand = await brandOf(lead.brand);
    if (!lead.company_domain) return res.status(400).json({ error: 'Este negocio no tiene web/dominio: busca a sus decisores por nombre en Apollo o LinkedIn.' });
    if (limited(req.teamMember.id)) return res.status(429).json({ error: 'Demasiadas búsquedas seguidas. Espera unos minutos.' });
    const out = await sources.apollo({ domains: [lead.company_domain], titles: req.body?.titles || brand.titles, page: 1 });
    out.candidates.forEach((c) => {
      c.city = c.city || lead.city; c.country = c.country || lead.country;
      c.phone = c.phone || null; c.industry = c.industry || lead.industry;
      c.website = c.website || lead.website; c.company_name = c.company_name || lead.company_name;
    });
    await annotate(out.candidates, brand.id);
    out.candidates.forEach((c) => { const d = scoreDetail(c, brand, {}); c.score = d.score; c.score_reasons = d.reasons; });
    out.candidates.sort((a, b) => b.score - a.score);
    res.json(out);
  } catch (err) { fail(res, err); }
});

// ── Leads ────────────────────────────────────────────────────────────────────
function pickLead(c) {
  const o = {};
  for (const k of LEAD_FIELDS) if (c[k] !== undefined && c[k] !== null && c[k] !== '') o[k] = typeof c[k] === 'string' ? cleanName(c[k]).slice(0, 1000) : c[k];
  if (o.rating != null) o.rating = Number(o.rating) || null;
  if (o.reviews != null) o.reviews = parseInt(o.reviews, 10) || null;
  if (o.email) o.email = String(o.email).toLowerCase();
  if (!o.company_domain && o.website) o.company_domain = sources.domainOf(o.website);
  return o;
}

router.post('/leads', async (req, res) => {
  try {
    const brand = await brandOf(req.body?.brand);
    const list = (Array.isArray(req.body?.candidates) ? req.body.candidates : []).slice(0, 200);
    if (!list.length) return res.status(400).json({ error: 'No hay prospectos para agregar.' });
    const now = new Date().toISOString();
    const rows = list.map((c) => {
      const base = pickLead(c);
      if (!base.company_name && !base.first_name) return null;
      return {
        ...base,
        brand: brand.id,
        source: ['apollo', 'lusha', 'places', 'manual', 'crm'].includes(c.source) ? c.source : 'manual',
        source_key: c.source_key ? String(c.source_key).slice(0, 200) : null,
        status: 'nuevo', step: 0, next_touch_at: now,
        score: Number.isFinite(Number(c.score)) && c.score !== null && c.score !== '' ? Math.max(0, Math.min(100, Math.round(Number(c.score)))) : scoreLead(base, brand),
        owner_id: req.teamMember.id,
        raw: c.raw || null,
      };
    }).filter(Boolean);

    // Sin source_key (manual): evitar duplicar por email o empresa+nombre en la misma marca
    const manual = rows.filter((r) => !r.source_key);
    const keyed = rows.filter((r) => r.source_key);
    let added = 0;
    if (keyed.length) {
      const existing = must(await supabase.from('engine_leads').select('source_key').eq('brand', brand.id).in('source_key', keyed.map((r) => r.source_key)));
      const have = new Set(existing.map((e) => e.source_key));
      const fresh = keyed.filter((r) => !have.has(r.source_key));
      if (fresh.length) { must(await supabase.from('engine_leads').insert(fresh)); added += fresh.length; }
    }
    for (const r of manual) {
      let q = supabase.from('engine_leads').select('id').eq('brand', brand.id).limit(1);
      q = r.email ? q.eq('email', r.email) : q.ilike('company_name', r.company_name || '').ilike('first_name', r.first_name || '');
      const dup = must(await q);
      if (!dup.length) { must(await supabase.from('engine_leads').insert(r)); added++; }
    }
    res.json({ added, skipped: rows.length - added });
  } catch (err) { fail(res, err); }
});

router.get('/leads', async (req, res) => {
  try {
    const { brand, status, q, source, owner } = req.query;
    const limit = Math.min(500, parseInt(req.query.limit, 10) || 200);
    let query = supabase.from('engine_leads').select('*', { count: 'exact' }).order('updated_at', { ascending: false }).limit(limit);
    if (brand) query = query.eq('brand', brand);
    if (status) query = query.in('status', String(status).split(','));
    if (source) query = query.eq('source', source);
    if (owner === 'me') query = query.eq('owner_id', req.teamMember.id);
    if (q) {
      const s = String(q).replace(/[%,()]/g, ' ').trim().slice(0, 80);
      if (s) query = query.or(`company_name.ilike.%${s}%,first_name.ilike.%${s}%,last_name.ilike.%${s}%,email.ilike.%${s}%,city.ilike.%${s}%`);
    }
    const { data, error, count } = await query;
    if (error) throw error;
    res.json({ leads: data || [], total: count ?? (data || []).length });
  } catch (err) { fail(res, err); }
});

router.get('/leads/:id', async (req, res) => {
  try {
    const lead = must(await supabase.from('engine_leads').select('*').eq('id', req.params.id).single());
    const touches = must(await supabase.from('engine_touches').select('*').eq('lead_id', lead.id).order('created_at', { ascending: false }).limit(100));
    res.json({ lead, touches });
  } catch (err) { fail(res, err); }
});

router.patch('/leads/:id', async (req, res) => {
  try {
    const patch = pickLead(req.body || {});
    if (req.body?.status !== undefined) {
      if (!STATUSES.includes(req.body.status)) return res.status(400).json({ error: 'Estado inválido.' });
      patch.status = req.body.status;
      if (!ACTIVE.includes(patch.status)) patch.next_touch_at = null;
    }
    if (req.body?.next_touch_at !== undefined) patch.next_touch_at = req.body.next_touch_at || null;
    if (req.body?.step !== undefined) patch.step = Math.max(0, parseInt(req.body.step, 10) || 0);
    patch.updated_at = new Date().toISOString();
    const lead = must(await supabase.from('engine_leads').update(patch).eq('id', req.params.id).select('*').single());
    if (req.body?.status && ['respondio', 'reunion', 'descartado', 'ganado'].includes(req.body.status)) {
      await supabase.from('engine_touches').insert({ lead_id: lead.id, channel: 'nota', kind: 'note', body: `Estado → ${req.body.status}`, team_member_id: req.teamMember.id });
    }
    res.json({ lead });
  } catch (err) { fail(res, err); }
});

router.delete('/leads/:id', async (req, res) => {
  try {
    must(await supabase.from('engine_leads').delete().eq('id', req.params.id));
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

// Revelar email/teléfono (gasta créditos — solo admin)
router.post('/leads/:id/reveal', async (req, res) => {
  try {
    if (!canSpend(req)) return res.status(403).json({ error: 'Revelar datos gasta créditos: solo admin.' });
    const lead = must(await supabase.from('engine_leads').select('*').eq('id', req.params.id).single());
    if (!lead.first_name) return res.status(400).json({ error: 'Solo se pueden revelar personas (este lead es un negocio). Busca primero a sus decisores.' });
    const provider = req.body?.provider || (lead.source === 'lusha' ? 'lusha' : 'apollo');
    const found = provider === 'lusha' ? await sources.revealLusha(lead) : await sources.revealApollo(lead);
    const patch = { updated_at: new Date().toISOString() };
    if (found.email && !lead.email) patch.email = found.email.toLowerCase();
    if (found.phone && !lead.phone) patch.phone = found.phone;
    if (found.linkedin_url && !lead.linkedin_url) patch.linkedin_url = found.linkedin_url;
    if (found.title && !lead.title) patch.title = found.title;
    if (found.last_name && (!lead.last_name || String(lead.last_name).includes('*'))) patch.last_name = found.last_name;
    const brand = await brandOf(lead.brand);
    // Mantiene el puntaje de la búsqueda y le suma lo que aportan los datos nuevos.
    patch.score = Math.max(0, Math.min(100, (lead.score ?? scoreLead(lead, brand)) + scoreLead({ ...lead, ...patch }, brand) - scoreLead(lead, brand)));
    const updated = must(await supabase.from('engine_leads').update(patch).eq('id', lead.id).select('*').single());
    res.json({ lead: updated, found: { email: !!found.email, phone: !!found.phone }, provider });
  } catch (err) { fail(res, err); }
});

// ── Mensajes ─────────────────────────────────────────────────────────────────
function stepInfo(brand, step) {
  const cad = brand.cadence || [];
  return cad[Math.min(step, cad.length - 1)] || { day: 0, channel: 'email', goal: 'primer contacto' };
}

router.post('/leads/:id/generate', async (req, res) => {
  try {
    if (limited(`ai:${req.teamMember.id}`, 120)) return res.status(429).json({ error: 'Demasiadas generaciones seguidas. Espera unos minutos.' });
    const lead = must(await supabase.from('engine_leads').select('*').eq('id', req.params.id).single());
    const brand = await brandOf(lead.brand);
    const step = req.body?.step != null ? Math.max(0, parseInt(req.body.step, 10) || 0) : lead.step;
    const info = stepInfo(brand, step);
    const channel = CHANNELS.includes(req.body?.channel) && req.body.channel !== 'nota' ? req.body.channel : info.channel;
    const previous = must(await supabase.from('engine_touches').select('channel, subject, body').eq('lead_id', lead.id).eq('kind', 'sent').order('created_at', { ascending: true }).limit(8));
    const msg = await generateMessage({
      brand, lead, channel, step, goal: info.channel === channel ? info.goal : `mensaje por ${channel} coherente con el paso ${step + 1}`,
      language: req.body?.language || 'es', tone: req.body?.tone, previous, instructions: req.body?.instructions,
    });
    res.json({ ...msg, channel, step, links: contactLinks(lead, msg.body) });
  } catch (err) { fail(res, err); }
});

function contactLinks(lead, body) {
  const digits = String(lead.phone || '').replace(/[^\d]/g, '');
  return {
    whatsapp: digits.length >= 8 ? `https://wa.me/${digits}?text=${encodeURIComponent(body || '')}` : null,
    linkedin: lead.linkedin_url || (lead.company_name ? `https://www.linkedin.com/search/results/people/?keywords=${encodeURIComponent([lead.first_name, lead.last_name && !String(lead.last_name).includes('*') ? lead.last_name : '', lead.company_name].filter(Boolean).join(' '))}` : null),
    maps: lead.maps_url || null,
  };
}

// Registra un toque y avanza la cadencia.
async function recordTouch(lead, brand, { channel, subject, body, meta, teamMemberId }) {
  must(await supabase.from('engine_touches').insert({ lead_id: lead.id, channel, kind: 'sent', step: lead.step, subject: subject || null, body: body || null, meta: meta || null, team_member_id: teamMemberId }));
  const cad = brand.cadence || [];
  const nextStep = lead.step + 1;
  const now = new Date();
  let next = null;
  if (nextStep < cad.length) {
    const gap = Math.max(1, (cad[nextStep].day || 0) - (cad[lead.step]?.day || 0));
    next = new Date(now.getTime() + gap * 86400000);
    next.setUTCHours(14, 0, 0, 0); // ~9:00 hora de Bogotá/Panamá
  }
  const patch = { step: nextStep, last_touch_at: now.toISOString(), next_touch_at: next ? next.toISOString() : null, updated_at: now.toISOString() };
  if (lead.status === 'nuevo') patch.status = 'en_secuencia';
  const updated = must(await supabase.from('engine_leads').update(patch).eq('id', lead.id).select('*').single());

  // Si el lead ya está en el CRM, el toque queda también como actividad completada del contacto/trato.
  if (lead.crm_contact_id || lead.crm_deal_id) {
    const type = channel === 'email' ? 'email' : channel === 'llamada' ? 'llamada' : channel === 'whatsapp' ? 'whatsapp' : 'nota';
    const label = channel === 'email' ? 'Email' : channel === 'whatsapp' ? 'WhatsApp' : channel === 'linkedin' ? 'LinkedIn' : 'Llamada';
    await supabase.from('activities').insert({
      type,
      title: `${label} en frío · ${brand.name}${subject ? ` — ${subject}` : ''}`.slice(0, 250),
      summary: String(body || '').slice(0, 4000),
      entity_type: lead.crm_deal_id ? 'deal' : 'contact',
      entity_id: lead.crm_deal_id || lead.crm_contact_id,
      occurred_at: now.toISOString(),
      done: true,
      author_id: teamMemberId,
    }).then(({ error }) => { if (error) console.warn('[engine] actividad CRM:', error.message); });
  }
  return updated;
}

router.post('/leads/:id/send-email', async (req, res) => {
  try {
    const lead = must(await supabase.from('engine_leads').select('*').eq('id', req.params.id).single());
    const brand = await brandOf(lead.brand);
    const { subject, body, from } = req.body || {};
    const to = req.body?.to || lead.email;
    const sent = await gmail.sendEmail({ teamMemberId: req.teamMember.id, from, fromName: brand.sender?.name, to, subject, body });
    const updated = await recordTouch(lead, brand, { channel: 'email', subject, body, meta: { gmail_id: sent.id, thread_id: sent.threadId, from: sent.from, to }, teamMemberId: req.teamMember.id });
    res.json({ lead: updated, sent });
  } catch (err) { fail(res, err); }
});

// WhatsApp / LinkedIn / llamada (se envían a mano) → marcar como hecho
router.post('/leads/:id/touch', async (req, res) => {
  try {
    const channel = req.body?.channel;
    if (!CHANNELS.includes(channel)) return res.status(400).json({ error: 'Canal inválido.' });
    const lead = must(await supabase.from('engine_leads').select('*').eq('id', req.params.id).single());
    const brand = await brandOf(lead.brand);
    if (channel === 'nota') {
      must(await supabase.from('engine_touches').insert({ lead_id: lead.id, channel, kind: 'note', body: String(req.body?.body || '').slice(0, 4000), team_member_id: req.teamMember.id }));
      return res.json({ lead });
    }
    const updated = await recordTouch(lead, brand, { channel, subject: req.body?.subject, body: req.body?.body, teamMemberId: req.teamMember.id });
    res.json({ lead: updated });
  } catch (err) { fail(res, err); }
});

router.post('/leads/:id/skip', async (req, res) => {
  try {
    const lead = must(await supabase.from('engine_leads').select('*').eq('id', req.params.id).single());
    const days = Math.max(1, Math.min(30, parseInt(req.body?.days, 10) || 1));
    const next = new Date(Date.now() + days * 86400000).toISOString();
    const updated = must(await supabase.from('engine_leads').update({ next_touch_at: next, updated_at: new Date().toISOString() }).eq('id', lead.id).select('*').single());
    res.json({ lead: updated });
  } catch (err) { fail(res, err); }
});

// ── Bandeja de hoy ───────────────────────────────────────────────────────────
router.get('/today', async (req, res) => {
  try {
    const brands = await loadBrands();
    let q = supabase.from('engine_leads').select('*').in('status', ACTIVE).lte('next_touch_at', new Date().toISOString()).order('score', { ascending: false, nullsFirst: false }).order('next_touch_at', { ascending: true }).limit(300);
    if (req.query.brand) q = q.eq('brand', req.query.brand);
    if (req.query.owner === 'me') q = q.eq('owner_id', req.teamMember.id);
    const leads = must(await q);
    const items = leads.map((l) => {
      const b = brands.find((x) => x.id === l.brand) || brands[0];
      const info = stepInfo(b, l.step);
      let channel = info.channel;
      // Si el canal del paso no se puede usar con los datos del lead, se sugiere el que sí.
      if (channel === 'email' && !l.email) channel = l.phone ? 'whatsapp' : 'linkedin';
      if (channel === 'whatsapp' && !l.phone) channel = l.email ? 'email' : 'linkedin';
      return { ...l, due_channel: channel, due_goal: info.goal, total_steps: (b.cadence || []).length };
    });
    res.json({ items });
  } catch (err) { fail(res, err); }
});

// ── Métricas ─────────────────────────────────────────────────────────────────
router.get('/stats', async (req, res) => {
  try {
    const since = new Date(Date.now() - (Math.min(365, parseInt(req.query.days, 10) || 30)) * 86400000).toISOString();
    const [leads, touches] = await Promise.all([
      supabase.from('engine_leads').select('brand, status, source, created_at').limit(20000),
      supabase.from('engine_touches').select('channel, kind, created_at, lead_id, team_member_id').gte('created_at', since).limit(20000),
    ]);
    if (leads.error) throw leads.error;
    if (touches.error) throw touches.error;
    const byBrand = {};
    for (const l of leads.data) {
      const b = (byBrand[l.brand] ||= { total: 0, nuevo: 0, en_secuencia: 0, respondio: 0, reunion: 0, descartado: 0, ganado: 0, nuevos_periodo: 0, sources: {} });
      b.total++; b[l.status] = (b[l.status] || 0) + 1; b.sources[l.source] = (b.sources[l.source] || 0) + 1;
      if (l.created_at >= since) b.nuevos_periodo++;
    }
    const byChannel = {};
    const byDay = {};
    for (const t of touches.data.filter((x) => x.kind === 'sent')) {
      byChannel[t.channel] = (byChannel[t.channel] || 0) + 1;
      const d = t.created_at.slice(0, 10);
      byDay[d] = (byDay[d] || 0) + 1;
    }
    res.json({ byBrand, byChannel, byDay, since });
  } catch (err) { fail(res, err); }
});

// ── Pasar al CRM ─────────────────────────────────────────────────────────────
router.post('/leads/:id/push-crm', async (req, res) => {
  try {
    const tm = req.teamMember;
    const lead = must(await supabase.from('engine_leads').select('*').eq('id', req.params.id).single());
    const brand = await brandOf(lead.brand);
    const out = { companyId: lead.crm_company_id, contactId: lead.crm_contact_id, dealId: lead.crm_deal_id, created: [] };

    // Empresa
    if (!out.companyId && lead.company_name) {
      const map = await loadCompanyMap();
      const norm = normalizeCompanyName(lead.company_name);
      out.companyId = map.get(norm) || null;
      if (!out.companyId) {
        const co = must(await supabase.from('companies').insert({ name: cleanName(lead.company_name), country: lead.country || null, industry: lead.industry || null, phone: lead.first_name ? null : lead.phone || null, owner_id: tm.id }).select('id').single());
        out.companyId = co.id; out.created.push('empresa');
        await logAudit('company', co.id, 'created', tm.id, { via: 'motor_prospeccion' });
      }
    }
    // Contacto (solo si el lead es una persona)
    if (!out.contactId && lead.first_name) {
      let q = supabase.from('contacts').select('id').limit(1);
      q = lead.email ? q.ilike('email', lead.email) : q.ilike('first_name', lead.first_name).eq('company_id', out.companyId);
      const existing = must(await q);
      if (existing.length) out.contactId = existing[0].id;
      else {
        const c = must(await supabase.from('contacts').insert({
          first_name: cleanName(lead.first_name), last_name: lead.last_name && !String(lead.last_name).includes('*') ? cleanName(lead.last_name) : null,
          email: lead.email || null, phone: lead.phone || null, position: lead.title || null, country: lead.country || null,
          linkedin_url: lead.linkedin_url || null, company_id: out.companyId, owner_id: tm.id, enrichment_source: lead.source,
        }).select('id').single());
        out.contactId = c.id; out.created.push('contacto');
        await logAudit('contact', c.id, 'created', tm.id, { via: 'motor_prospeccion' });
      }
    }
    // Trato
    const pipelineId = req.body?.pipelineId || brand.pipelineId;
    if (!out.dealId && req.body?.createDeal !== false && pipelineId) {
      const p = must(await supabase.from('pipelines').select('id, name, pipeline_stages(id, name, position)').eq('id', pipelineId).single());
      const stages = (p.pipeline_stages || []).sort((a, b) => a.position - b.position);
      const stage = stages.find((s) => s.id === (req.body?.stageId || brand.stageId)) || stages[0];
      if (!stage) return res.status(400).json({ error: 'Ese embudo no tiene etapas.' });
      const d = must(await supabase.from('deals').insert({
        title: `${lead.company_name || [lead.first_name, lead.last_name].filter(Boolean).join(' ')} | ${brand.name}`.slice(0, 200),
        value: Number(req.body?.value) || 0, currency: req.body?.currency || 'USD', status: 'abierto',
        pipeline_id: p.id, stage_id: stage.id, contact_id: out.contactId || null, company_id: out.companyId || null, owner_id: tm.id,
      }).select('id').single());
      out.dealId = d.id; out.created.push('trato');
      await logAudit('deal', d.id, 'created', tm.id, { via: 'motor_prospeccion', brand: brand.id });
    }
    const patch = { crm_company_id: out.companyId, crm_contact_id: out.contactId, crm_deal_id: out.dealId, updated_at: new Date().toISOString() };
    if (out.dealId && ACTIVE.includes(lead.status)) patch.status = 'reunion';
    const updated = must(await supabase.from('engine_leads').update(patch).eq('id', lead.id).select('*').single());
    await supabase.from('engine_touches').insert({ lead_id: lead.id, channel: 'nota', kind: 'note', body: `Pasado al CRM (${out.created.join(', ') || 'ya existía'})`, team_member_id: tm.id });
    res.json({ lead: updated, ...out });
  } catch (err) { fail(res, err); }
});

// Importar contactos que ya están en el CRM (p. ej. una Lista) para trabajarlos con secuencia.
router.post('/import-crm', async (req, res) => {
  try {
    const brand = await brandOf(req.body?.brand);
    const tagId = req.body?.tagId;
    if (!tagId) return res.status(400).json({ error: 'Elige una lista del CRM.' });
    const links = must(await supabase.from('taggables').select('entity_id').eq('tag_id', tagId).eq('entity_type', 'contact').limit(1000));
    const ids = links.map((l) => l.entity_id);
    if (!ids.length) return res.json({ added: 0, skipped: 0 });
    const contacts = must(await supabase.from('contacts').select('id, first_name, last_name, email, phone, position, country, linkedin_url, company_id, companies(name, industry, country)').in('id', ids.slice(0, 1000)));
    const now = new Date().toISOString();
    const rows = contacts.map((c) => {
      const base = { first_name: c.first_name, last_name: c.last_name, email: c.email ? c.email.toLowerCase() : null, phone: c.phone, title: c.position, country: c.country || c.companies?.country, linkedin_url: c.linkedin_url, company_name: c.companies?.name || null, industry: c.companies?.industry || null };
      return { ...base, brand: brand.id, source: 'crm', source_key: `crm:${c.id}`, status: 'nuevo', step: 0, next_touch_at: now, score: scoreLead(base, brand), owner_id: req.teamMember.id, crm_contact_id: c.id, crm_company_id: c.company_id };
    });
    const existing = must(await supabase.from('engine_leads').select('source_key').eq('brand', brand.id).in('source_key', rows.map((r) => r.source_key)));
    const have = new Set(existing.map((e) => e.source_key));
    const fresh = rows.filter((r) => !have.has(r.source_key));
    for (let i = 0; i < fresh.length; i += 500) must(await supabase.from('engine_leads').insert(fresh.slice(i, i + 500)));
    res.json({ added: fresh.length, skipped: rows.length - fresh.length });
  } catch (err) { fail(res, err); }
});

router.get('/crm-lists', async (req, res) => {
  try {
    const tags = must(await supabase.from('tags').select('id, name, color').order('name'));
    res.json({ lists: tags });
  } catch (err) { fail(res, err); }
});

// ── Revelar en lote (gasta créditos — solo admin) ────────────────────────────
router.post('/leads/reveal-bulk', async (req, res) => {
  try {
    if (!canSpend(req)) return res.status(403).json({ error: 'Revelar datos gasta créditos: solo admin.' });
    const ids = (Array.isArray(req.body?.ids) ? req.body.ids : []).slice(0, 25);
    if (!ids.length) return res.status(400).json({ error: 'Selecciona al menos un lead.' });
    const leads = must(await supabase.from('engine_leads').select('*').in('id', ids));
    const results = [];
    for (const lead of leads) {
      if (!lead.first_name) { results.push({ id: lead.id, ok: false, error: 'Es un negocio, no una persona.' }); continue; }
      if (lead.email && lead.phone) { results.push({ id: lead.id, ok: true, skipped: true }); continue; }
      try {
        const provider = req.body?.provider || (lead.source === 'lusha' ? 'lusha' : 'apollo');
        const found = provider === 'lusha' ? await sources.revealLusha(lead) : await sources.revealApollo(lead);
        const patch = { updated_at: new Date().toISOString() };
        if (found.email && !lead.email) patch.email = found.email.toLowerCase();
        if (found.phone && !lead.phone) patch.phone = found.phone;
        if (found.linkedin_url && !lead.linkedin_url) patch.linkedin_url = found.linkedin_url;
        if (found.last_name && (!lead.last_name || String(lead.last_name).includes('*'))) patch.last_name = found.last_name;
        const brand = await brandOf(lead.brand);
        patch.score = Math.max(0, Math.min(100, (lead.score ?? 0) + scoreLead({ ...lead, ...patch }, brand) - scoreLead(lead, brand)));
        const updated = must(await supabase.from('engine_leads').update(patch).eq('id', lead.id).select('*').single());
        results.push({ id: lead.id, ok: true, email: !!found.email, phone: !!found.phone, provider, lead: updated });
      } catch (err) {
        results.push({ id: lead.id, ok: false, error: err.message });
      }
    }
    res.json({
      results,
      summary: { total: results.length, emails: results.filter((r) => r.email).length, phones: results.filter((r) => r.phone).length, failed: results.filter((r) => !r.ok).length },
      lushaUsage: await sources.lushaUsage().catch(() => null),
    });
  } catch (err) { fail(res, err); }
});

router.get('/lusha-usage', async (req, res) => {
  try {
    if (!canSpend(req)) return res.json({ usage: null });
    res.json({ usage: await sources.lushaUsage() });
  } catch (err) { fail(res, err); }
});

// ── Comparar el mensaje entre marcas para el mismo prospecto ─────────────────
router.post('/leads/:id/preview-brands', async (req, res) => {
  try {
    const lead = must(await supabase.from('engine_leads').select('*').eq('id', req.params.id).single());
    const all = await loadBrands();
    const ids = (Array.isArray(req.body?.brands) && req.body.brands.length ? req.body.brands : all.map((b) => b.id)).slice(0, 5);
    const picked = all.filter((b) => ids.includes(b.id));
    if (limited(`ai:${req.teamMember.id}`, 120)) return res.status(429).json({ error: 'Demasiadas generaciones seguidas. Espera unos minutos.' });
    const channel = CHANNELS.includes(req.body?.channel) && req.body.channel !== 'nota' ? req.body.channel : 'email';
    const previews = await Promise.all(picked.map(async (brand) => {
      const info = stepInfo(brand, 0);
      const msg = await generateMessage({ brand, lead: { ...lead, brand: brand.id }, channel, step: 0, goal: info.goal, language: req.body?.language || 'es', previous: [] });
      return { brand: brand.id, name: brand.name, channel, ...msg, score: scoreLead(lead, brand) };
    }));
    res.json({ previews });
  } catch (err) { fail(res, err); }
});

// ── Respuestas de Gmail ──────────────────────────────────────────────────────
router.post('/check-replies', async (req, res) => {
  try {
    const out = await replies.checkReplies({ teamMemberId: canSpend(req) ? undefined : req.teamMember.id });
    res.json(out);
  } catch (err) { fail(res, err); }
});

// ── Búsquedas guardadas (compartidas por el equipo) ──────────────────────────
async function loadSaved() {
  const { data } = await supabase.from('crm_settings').select('value').eq('key', 'engine_saved_searches').maybeSingle();
  return Array.isArray(data?.value?.items) ? data.value.items : [];
}
const storeSaved = async (items) => must(await supabase.from('crm_settings').upsert({ key: 'engine_saved_searches', value: { items }, updated_at: new Date().toISOString() }, { onConflict: 'key' }));

router.get('/saved-searches', async (req, res) => {
  try { res.json({ items: await loadSaved() }); } catch (err) { fail(res, err); }
});

router.post('/saved-searches', async (req, res) => {
  try {
    const { name, brand, source, filters } = req.body || {};
    if (!String(name || '').trim()) return res.status(400).json({ error: 'Ponle un nombre a la búsqueda.' });
    if (!['apollo', 'lusha', 'places'].includes(source)) return res.status(400).json({ error: 'Fuente inválida.' });
    await brandOf(brand);
    const items = await loadSaved();
    const item = {
      id: `ss_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      name: String(name).trim().slice(0, 80), brand, source,
      filters: JSON.parse(JSON.stringify(filters || {})),
      owner_id: req.teamMember.id, owner_name: req.teamMember.full_name || req.teamMember.email,
      created_at: new Date().toISOString(), last_run_at: null, last_total: null, last_new: null,
    };
    if (JSON.stringify(item.filters).length > 4000) return res.status(400).json({ error: 'Filtros demasiado largos.' });
    await storeSaved([item, ...items].slice(0, 100));
    res.json({ item });
  } catch (err) { fail(res, err); }
});

router.post('/saved-searches/:id/ran', async (req, res) => {
  try {
    const items = await loadSaved();
    const it = items.find((x) => x.id === req.params.id);
    if (!it) return res.status(404).json({ error: 'No existe esa búsqueda.' });
    it.last_run_at = new Date().toISOString();
    it.last_total = Number.isFinite(Number(req.body?.total)) ? Number(req.body.total) : null;
    it.last_new = Number.isFinite(Number(req.body?.new)) ? Number(req.body.new) : null;
    await storeSaved(items);
    res.json({ item: it });
  } catch (err) { fail(res, err); }
});

router.delete('/saved-searches/:id', async (req, res) => {
  try {
    const items = await loadSaved();
    const it = items.find((x) => x.id === req.params.id);
    if (!it) return res.status(404).json({ error: 'No existe esa búsqueda.' });
    if (it.owner_id !== req.teamMember.id && !canSpend(req)) return res.status(403).json({ error: 'Solo quien la creó o un admin puede borrarla.' });
    await storeSaved(items.filter((x) => x.id !== req.params.id));
    res.json({ ok: true });
  } catch (err) { fail(res, err); }
});

router._test = { reservePlacesCall, placesUsage, scoreLead, pickLead, contactLinks, stepInfo, isMissingTable };
module.exports = router;
