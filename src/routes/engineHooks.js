// Webhook público del Motor de Prospección: Apollo manda aquí los teléfonos móviles que pidió
// el motor al revelar un lead (llegan minutos después). Montado en /api/public/engine.
// Seguridad: la URL lleva el id del lead firmado (HMAC); sin firma válida no se toca nada.
const crypto = require('crypto');
const express = require('express');
const supabase = require('../config/supabase');
const apolloUsage = require('../engine/apolloUsage');

const router = express.Router();
const secret = () => process.env.ENGINE_WEBHOOK_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || 'dev';
const sign = (leadId) => crypto.createHmac('sha256', secret()).update(`apollo-phone:${leadId}`).digest('hex').slice(0, 32);
const PUBLIC_API_URL = () => (process.env.PUBLIC_API_URL || 'https://bit-crm-backend-production.up.railway.app').replace(/\/+$/, '');
const phoneHookUrl = (leadId) => `${PUBLIC_API_URL()}/api/public/engine/apollo-phone?lead=${encodeURIComponent(leadId)}&t=${sign(leadId)}`;

function bestPhone(payload) {
  const people = Array.isArray(payload?.people) ? payload.people : [];
  const phones = people.flatMap((p) => (Array.isArray(p.phone_numbers) ? p.phone_numbers : []));
  const rank = (ph) => (ph.type_cd === 'mobile' ? 0 : ph.type_cd === 'work_direct' ? 1 : 2);
  const ok = phones.filter((ph) => ph && (ph.sanitized_number || ph.raw_number) && !/invalid|no_status_bad/i.test(String(ph.status_cd || '')));
  ok.sort((a, b) => rank(a) - rank(b));
  return ok[0] ? (ok[0].sanitized_number || ok[0].raw_number) : null;
}

router.post('/apollo-phone', async (req, res) => {
  const leadId = String(req.query.lead || '');
  const t = String(req.query.t || '');
  const expected = sign(leadId);
  if (!leadId || t.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(t), Buffer.from(expected))) {
    return res.status(401).json({ error: 'firma inválida' });
  }
  try {
    const phone = bestPhone(req.body);
    const { data: lead } = await supabase.from('engine_leads').select('id, phone, notes').eq('id', leadId).maybeSingle();
    if (!lead) return res.json({ ok: true, ignored: 'lead no existe' });
    if (!phone) {
      await supabase.from('engine_touches').insert({ lead_id: lead.id, channel: 'nota', kind: 'note', body: 'Apollo no encontró teléfono móvil' });
      return res.json({ ok: true, phone: false });
    }
    if (lead.phone) return res.json({ ok: true, phone: true, kept: true }); // idempotente: Apollo puede reintentar
    await supabase.from('engine_leads').update({ phone, updated_at: new Date().toISOString() }).eq('id', lead.id);
    await supabase.from('engine_touches').insert({ lead_id: lead.id, channel: 'nota', kind: 'note', body: `Apollo encontró el teléfono: ${phone}` });
    await apolloUsage.add({ phones: 1 });
    res.json({ ok: true, phone: true });
  } catch (err) {
    console.error('[engine-hooks]', err.message);
    res.status(500).json({ error: 'error interno' });
  }
});

module.exports = router;
module.exports.phoneHookUrl = phoneHookUrl;
module.exports.sign = sign;
module.exports.bestPhone = bestPhone;
