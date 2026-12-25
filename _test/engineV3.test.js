// Motor v3: CRM ⇄ motor (estado del trato, respuestas que entran solas al CRM, contactos repetidos),
// teléfonos de Apollo por webhook firmado, contador de Apollo y límite de LinkedIn.
const http = require('http');
const express = require('express');
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const { createFakeDb, install } = require('./fakeSupabase');

const fake = createFakeDb({
  engine_leads: [], engine_touches: [], crm_settings: [], activities: [], tags: [], taggables: [],
  gmail_connections: [{ id: 'g1', team_member_id: 'tm-1', email: 'mario@bitmusicapp.com', refresh_token: 'rt' }],
  companies: [{ id: 'co-melo', name: 'Grupo Melo', created_at: '2026-01-01' }],
  contacts: [{ id: 'ct-caro', first_name: 'Carolina', last_name: 'Mena', company_id: 'co-melo', linkedin_url: 'https://www.linkedin.com/in/caro-mena' }],
  deals: [],
  pipelines: [{ id: 'pl-music', name: 'Bit Music', pipeline_stages: [{ id: 'st-pro', name: 'Prospecto', position: 1 }, { id: 'st-resp', name: 'Respondió', position: 2 }, { id: 'st-reu', name: 'Reunión', position: 3 }] }],
});
install(fake);

const threads = {};
require.cache[require.resolve('googleapis')] = { id: 'googleapis', filename: 'googleapis', loaded: true, exports: { google: {
  gmail: () => ({ users: { threads: { get: async ({ id }) => ({ data: threads[id] || { messages: [] } }) } } }),
  auth: { OAuth2: function () { this.setCredentials = () => {}; } },
} } };

const calls = [];
let aiLong = false;
global.fetch = async (url, opts = {}) => {
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ url: String(url), body });
  const reply = (status, json) => ({ ok: status < 300, status, json: async () => json });
  const u = String(url);
  if (u.includes('mixed_people/api_search')) {
    return reply(200, { people: [
      { id: 'a1', first_name: 'Carolina', last_name_obfuscated: 'M***a', title: 'Gerente de Marketing', organization: { name: 'Grupo Melo' } },
      { id: 'a2', first_name: 'Pedro', last_name_obfuscated: 'L***z', title: 'Gerente de Marketing', organization: { name: 'Grupo Melo' } },
      { id: 'a3', first_name: 'Carol', last_name_obfuscated: 'X***x', title: 'Gerente de Marketing', organization: { name: 'Otra SA' }, linkedin_url: 'https://linkedin.com/in/caro-mena/' },
    ], pagination: { total_entries: 3, total_pages: 1 } });
  }
  if (u.includes('people/match')) return reply(200, { person: { email: 'p@melo.com', last_name: 'Lopez', phone_numbers: [] } });
  if (u.includes('api.anthropic.com')) {
    const long = 'Hola Pedro, vi que lideras marketing en Grupo Melo y me pareció interesante lo que hacen. '.repeat(5);
    return reply(200, { content: [{ type: 'text', text: JSON.stringify({ subject: '', body: aiLong ? long : 'Corto y claro.' }) }] });
  }
  return reply(404, {});
};
process.env.APOLLO_API_KEY = 'a'; process.env.ANTHROPIC_API_KEY = 'k'; process.env.ENGINE_WEBHOOK_SECRET = 's3cret';

const engine = require('../src/routes/engine');
const hooks = require('../src/routes/engineHooks');
const app = express(); app.use(express.json()); app.use('/api/engine', engine); app.use('/api/public/engine', hooks);

const srv = app.listen(0, async () => {
  const call = (method, p, body) => new Promise((r) => {
    const req = http.request({ port: srv.address().port, path: p, method, headers: { 'content-type': 'application/json', 'x-role': 'admin' } }, (res) => { let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => r({ status: res.statusCode, body: t ? JSON.parse(t) : null })); });
    if (body) req.write(JSON.stringify(body)); req.end();
  });
  try {
    // 1) Contactos repetidos a nivel persona
    let r = await call('POST', '/api/engine/search', { source: 'apollo', brand: 'bitmusic', filters: { titles: 'Gerente de Marketing' } });
    const by = (n) => r.body.candidates.find((c) => c.first_name === n);
    ok(by('Carolina').crm_contact_id === 'ct-caro', 'misma persona en la misma empresa (nombre + inicial) = contacto del CRM');
    ok(by('Pedro').crm_contact_id === null && by('Pedro').crm_company_id === 'co-melo', 'persona nueva en empresa conocida: solo empresa en el CRM');
    ok(by('Carol').crm_contact_id === 'ct-caro', 'mismo LinkedIn = contacto del CRM aunque cambie de empresa');
    ok(by('Carolina').score_reasons.some((x) => /contacto ya en el CRM/.test(x)) && by('Carolina').score < by('Pedro').score, 'contacto repetido baja más el puntaje');
    ok(r.body.knownContacts === 2 && r.body.known === 3, 'informa repetidos por persona y por empresa');

    // 2) Pasar al CRM reutiliza el contacto por LinkedIn
    await call('POST', '/api/engine/leads', { brand: 'bitmusic', candidates: [by('Carol'), by('Pedro')] });
    const lc = fake.db.engine_leads.find((l) => l.first_name === 'Carol');
    r = await call('POST', `/api/engine/leads/${lc.id}/push-crm`, {});
    ok(r.status === 200 && r.body.contactId === 'ct-caro' && !r.body.created.includes('contacto'), 'no duplica el contacto (lo encuentra por LinkedIn)');
    ok(r.body.dealId && fake.db.deals[0].pipeline_id === 'pl-music', 'usa el embudo con el nombre de la marca si no hay uno configurado');

    // 3) CRM → motor
    const deal = fake.db.deals[0];
    deal.status = 'ganado';
    r = await call('POST', '/api/engine/sync-crm');
    ok(r.body.changed === 1 && fake.db.engine_leads.find((l) => l.id === lc.id).status === 'ganado', 'trato ganado en el CRM → lead ganado');
    deal.status = 'perdido';
    await call('POST', '/api/engine/sync-crm');
    ok(fake.db.engine_leads.find((l) => l.id === lc.id).status === 'descartado', 'trato perdido → lead descartado');
    deal.status = 'abierto';
    r = await call('GET', `/api/engine/leads/${lc.id}`);
    ok(r.body.lead.status === 'reunion', 'al abrir el lead se sincroniza en vivo (trato reabierto → reunión)');
    ok(r.body.crmDeal && r.body.crmDeal.status === 'abierto', 'la ficha trae el trato del CRM');
    ok(fake.db.engine_touches.some((t) => /CRM: trato ganado/.test(t.body || '')), 'cada cambio queda en el historial');

    // 4) Respuesta → entra sola al CRM en la etapa «Respondió»
    const lp = fake.db.engine_leads.find((l) => l.first_name === 'Pedro');
    lp.status = 'en_secuencia'; lp.email = 'p@melo.com';
    const sentAt = new Date(Date.now() - 3600000).toISOString();
    fake.db.engine_touches.push({ id: 'tx', lead_id: lp.id, channel: 'email', kind: 'sent', created_at: sentAt, team_member_id: 'tm-1', meta: { thread_id: 'th9', from: 'mario@bitmusicapp.com' } });
    threads.th9 = { messages: [{ id: 'm9', internalDate: String(Date.now()), snippet: 'Me interesa', payload: { headers: [{ name: 'From', value: 'Pedro <p@melo.com>' }] }, labelIds: ['INBOX'] }] };
    r = await call('POST', '/api/engine/check-replies');
    const lp2 = fake.db.engine_leads.find((l) => l.id === lp.id);
    const d2 = fake.db.deals.find((d) => d.id === lp2.crm_deal_id);
    ok(r.body.replies === 1 && r.body.toCrm === 1 && d2 && d2.stage_id === 'st-resp' && d2.owner_id === 'tm-1', 'quien responde entra al CRM con trato en «Respondió» a nombre de quien envió');
    ok(lp2.status === 'respondio' && fake.db.activities.some((a) => a.entity_id === d2.id && /Respondió/.test(a.title)), 'lead queda en «respondió» y la respuesta como actividad del trato');

    // 5) Teléfono de Apollo por webhook firmado + contador
    r = await call('POST', `/api/engine/leads/${lp.id}/reveal`, { provider: 'apollo', withPhone: true });
    const m = calls.filter((c) => c.url.includes('people/match')).pop().url;
    ok(/reveal_phone_number=true/.test(m) && /webhook_url=https%3A%2F%2F.*apollo-phone/.test(m), 'pide el teléfono a Apollo con webhook');
    ok(r.body.found.phonePending === true, 'avisa que el teléfono llega después');
    const hookUrl = new URL(decodeURIComponent(m.match(/webhook_url=([^&]+)/)[1]));
    r = await call('POST', `/api/public/engine/apollo-phone?lead=${lp.id}&t=malo`, { people: [] });
    ok(r.status === 401, 'webhook sin firma válida: 401');
    r = await call('POST', `${hookUrl.pathname}${hookUrl.search}`, { people: [{ id: 'a2', phone_numbers: [{ type_cd: 'work_hq', sanitized_number: '+5070000' }, { type_cd: 'mobile', sanitized_number: '+50761234567' }] }] });
    ok(r.status === 200 && fake.db.engine_leads.find((l) => l.id === lp.id).phone === '+50761234567', 'webhook guarda el móvil (prefiere móvil)');
    r = await call('GET', '/api/engine/config');
    ok(r.body.apolloUsage && r.body.apolloUsage.phones === 1 && r.body.apolloUsage.credits >= 8, 'contador de Apollo suma teléfonos (8 créditos)');
    r = await call('POST', `${hookUrl.pathname}${hookUrl.search}`, { people: [{ phone_numbers: [{ type_cd: 'mobile', sanitized_number: '+50799999999' }] }] });
    ok(fake.db.engine_leads.find((l) => l.id === lp.id).phone === '+50761234567', 'webhook repetido no pisa el teléfono');

    // 6) LinkedIn ≤ 280
    aiLong = true;
    r = await call('POST', `/api/engine/leads/${lp.id}/generate`, { channel: 'linkedin' });
    ok(r.body.body.length <= 280 && !/\s\S{1,3}$/.test(r.body.body.replace(/[.…]$/, '')) , `LinkedIn queda en ${r.body.body.length} caracteres y termina en frase completa`);
    aiLong = false;
  } catch (e) { ok(false, `excepción: ${e.stack}`); }
  srv.close();
});
