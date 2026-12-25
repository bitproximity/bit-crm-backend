// Motor de Prospección v2: puntaje con motivos, cargo exacto/excluir, créditos de Lusha,
// búsquedas guardadas, revelar en lote, comparar marcas y detección de respuestas en Gmail.
const http = require('http');
const path = require('path');
const express = require('express');
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const { createFakeDb, install } = require('./fakeSupabase');

const fake = createFakeDb({
  engine_leads: [], engine_touches: [], crm_settings: [], activities: [], tags: [], taggables: [],
  gmail_connections: [{ id: 'g1', team_member_id: 'tm-1', email: 'mario@bitmusicapp.com', refresh_token: 'rt' }],
  companies: [{ id: 'co-melo', name: 'Grupo Melo', created_at: '2026-01-01' }],
  contacts: [], deals: [], pipelines: [],
});
install(fake);

// Gmail simulado para la detección de respuestas
const threads = {};
require.cache[require.resolve('googleapis')] = { id: 'googleapis', filename: 'googleapis', loaded: true, exports: { google: {
  gmail: () => ({ users: { threads: { get: async ({ id }) => ({ data: threads[id] || { messages: [] } }) } } }),
  auth: { OAuth2: function () { this.setCredentials = () => {}; this.generateAuthUrl = () => ''; } },
} } };

const calls = [];
global.fetch = async (url, opts = {}) => {
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ url: String(url), body });
  const reply = (status, json) => ({ ok: status < 300, status, json: async () => json });
  const u = String(url);
  if (u.includes('mixed_people/api_search')) {
    return reply(200, { people: [
      { id: 'a1', first_name: 'Ana', last_name_obfuscated: 'R***z', title: 'Gerente de Marketing', organization: { name: 'Pizzas Uno' }, has_email: true, linkedin_url: 'https://linkedin.com/in/ana' },
      { id: 'a2', first_name: 'Beto', last_name_obfuscated: 'S***s', title: 'Gerente de Operaciones Aeroportuarias', organization: { name: 'Copa' } },
      { id: 'a3', first_name: 'Caro', last_name_obfuscated: 'M***a', title: 'Marketing Manager', organization: { name: 'Grupo Melo' } },
      { id: 'a4', first_name: 'Dani', last_name_obfuscated: 'P***z', title: 'Asistente administrativa', organization: { name: 'Otra' } },
    ], pagination: { total_entries: 4, total_pages: 1 } });
  }
  if (u.includes('api.lusha.com/v3/contacts/prospecting')) {
    return reply(200, { results: [{ id: 'l1', firstName: 'Eva', lastName: 'Luna', jobTitle: 'Head of Marketing', company: { name: 'Rey', domain: 'rey.com.pa' } }], pagination: { total: 120 }, billing: { creditsCharged: 1 } });
  }
  if (u.includes('api.lusha.com/v3/account/usage')) {
    return reply(200, { credits: { total: 1000, used: 120, remaining: 880 }, pricing: { api_search: { credits: 1, perQuantity: 1 }, email: { credits: 1, perQuantity: 1 }, phone: { credits: 5, perQuantity: 1 } } });
  }
  if (u.includes('people/match')) return reply(200, { person: { email: 'ana@pizzasuno.com', last_name: 'Ruiz', phone_numbers: [] } });
  if (u.includes('api.anthropic.com')) return reply(200, { content: [{ type: 'text', text: '{"subject":"Hola","body":"Texto para la marca"}' }] });
  return reply(404, {});
};
process.env.APOLLO_API_KEY = 'a'; process.env.LUSHA_API_KEY = 'l'; process.env.ANTHROPIC_API_KEY = 'k';

const engine = require('../src/routes/engine');
const { scoreDetail, titleFit } = require('../src/engine/scoring');
const app = express(); app.use(express.json()); app.use('/api/engine', engine);

const srv = app.listen(0, async () => {
  const call = (method, p, body) => new Promise((r) => {
    const req = http.request({ port: srv.address().port, path: p, method, headers: { 'content-type': 'application/json', 'x-role': 'admin' } }, (res) => { let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => r({ status: res.statusCode, body: t ? JSON.parse(t) : null })); });
    if (body) req.write(JSON.stringify(body)); req.end();
  });
  try {
    // 1) Puntaje: ya no todos iguales
    ok(titleFit('Marketing Manager', ['Gerente de Marketing']).why === 'cargo exacto', 'cargo en inglés calza con el buscado en español');
    ok(titleFit('Gerente de Operaciones Aeroportuarias', ['Gerente de Marketing']).why === 'decisor de otra área', 'cargo de otra área puntúa bajo');
    const { scoreDetail: sd } = require('../src/engine/scoring');
    const sup = sd({ first_name: 'Y', title: 'Operations Manager | Executive Support to CEO' }, { titles: [] }, { titles: 'Gerente de Operaciones' });
    ok(!sup.reasons.some((x) => /alta dirección/.test(x)), 'apoyo al CEO no cuenta como alta dirección');
    let r = await call('POST', '/api/engine/search', { source: 'apollo', brand: 'bitmusic', filters: { titles: 'Gerente de Marketing', keywords: 'Restaurantes' } });
    const scores = r.body.candidates.map((c) => c.score);
    ok(new Set(scores).size >= 3, `puntajes distintos (${scores.join(', ')})`);
    ok(r.body.candidates[0].first_name === 'Ana' && r.body.candidates[0].score_reasons.length >= 3, 'ordena por puntaje y explica los motivos');
    const caro = r.body.candidates.find((c) => c.first_name === 'Caro');
    ok(caro.crm_company_id && caro.score_reasons.some((x) => /CRM/.test(x)), 'empresa ya en el CRM baja el puntaje');
    ok(r.body.known === 1, 'informa cuántos ya están en el CRM o el motor');

    // 2) Cargo exacto y excluir
    r = await call('POST', '/api/engine/search', { source: 'apollo', brand: 'bitmusic', filters: { titles: 'Gerente de Marketing', exactTitles: true, excludeTitles: 'aeroportuari, asistente' } });
    const sent = calls.filter((c) => c.url.includes('api_search')).pop().body;
    ok(sent.include_similar_titles === false && sent.person_not_titles.length === 2, 'Apollo recibe cargo exacto y exclusiones');
    ok(r.body.candidates.length === 2 && r.body.hidden === 2, 'oculta los cargos excluidos y lo informa');

    // 3) Lusha: créditos
    r = await call('POST', '/api/engine/search', { source: 'lusha', brand: 'bitmusic', filters: { departments: 'Marketing', size: 10 } });
    ok(calls.filter((c) => c.url.includes('prospecting')).pop().body.pagination.size === 10, 'Lusha respeta el tamaño de página elegido');
    ok(r.body.creditsCharged === 1 && r.body.lushaUsage.remaining === 880, 'Lusha devuelve créditos gastados y saldo');
    r = await call('GET', '/api/engine/config');
    ok(r.body.lushaUsage && r.body.lushaUsage.perResult === 1, 'config trae saldo y precio de Lusha');

    // 4) Búsquedas guardadas
    r = await call('POST', '/api/engine/saved-searches', { name: 'Restaurantes Panamá · Marketing', brand: 'bitmusic', source: 'apollo', filters: { titles: 'Gerente de Marketing', country: 'Panama' } });
    const ss = r.body.item;
    ok(r.status === 200 && ss.id, 'guarda una búsqueda');
    r = await call('POST', `/api/engine/saved-searches/${ss.id}/ran`, { total: 181, new: 12 });
    ok(r.body.item.last_new === 12 && r.body.item.last_run_at, 'registra cuántos nuevos trajo');
    r = await call('GET', '/api/engine/saved-searches');
    ok(r.body.items.length === 1 && r.body.items[0].last_total === 181, 'lista las búsquedas guardadas');
    r = await call('POST', '/api/engine/saved-searches', { name: '', brand: 'bitmusic', source: 'apollo' });
    ok(r.status === 400, 'sin nombre: 400');
    r = await call('DELETE', `/api/engine/saved-searches/${ss.id}`);
    ok(r.status === 200 && (await call('GET', '/api/engine/saved-searches')).body.items.length === 0, 'borra la búsqueda');

    // 5) Agregar con el puntaje de la búsqueda y revelar en lote
    r = await call('POST', '/api/engine/search', { source: 'apollo', brand: 'bitmusic', filters: { titles: 'Gerente de Marketing', keywords: 'Restaurantes' } });
    const ana = r.body.candidates.find((c) => c.first_name === 'Ana');
    await call('POST', '/api/engine/leads', { brand: 'bitmusic', candidates: [ana] });
    const lead = fake.db.engine_leads[0];
    ok(lead.score === ana.score, 'el lead guarda el puntaje de la búsqueda');
    r = await call('POST', '/api/engine/leads/reveal-bulk', { ids: [lead.id] });
    ok(r.status === 200 && r.body.summary.emails === 1 && fake.db.engine_leads[0].email === 'ana@pizzasuno.com', 'revela en lote');
    ok(fake.db.engine_leads[0].score >= lead.score && fake.db.engine_leads[0].last_name === 'Ruiz', 'al revelar mantiene el puntaje y completa el apellido');
    r = await call('POST', '/api/engine/leads/reveal-bulk', { ids: [] });
    ok(r.status === 400, 'revelar en lote sin selección: 400');

    // 6) Comparar marcas
    r = await call('POST', `/api/engine/leads/${lead.id}/preview-brands`, { brands: ['bitmusic', 'bitwifi'] });
    ok(r.status === 200 && r.body.previews.length === 2 && r.body.previews.every((p) => p.body), 'genera el mensaje para cada marca');

    // 7) Respuestas de Gmail
    const sentAt = new Date(Date.now() - 3600000).toISOString();
    fake.db.engine_leads[0].status = 'en_secuencia';
    fake.db.engine_touches.push({ id: 't1', lead_id: lead.id, channel: 'email', kind: 'sent', created_at: sentAt, team_member_id: 'tm-1', meta: { thread_id: 'th1', from: 'mario@bitmusicapp.com' } });
    threads.th1 = { messages: [
      { id: 'm0', internalDate: String(Date.parse(sentAt)), payload: { headers: [{ name: 'From', value: 'Mario <mario@bitmusicapp.com>' }] }, labelIds: ['SENT'] },
      { id: 'm1', internalDate: String(Date.now()), snippet: 'Hola Mario, me interesa, ¿el jueves?', payload: { headers: [{ name: 'From', value: 'Ana Ruiz <ana@pizzasuno.com>' }, { name: 'Subject', value: 'Re: Hola' }] }, labelIds: ['INBOX'] },
    ] };
    r = await call('POST', '/api/engine/check-replies');
    ok(r.status === 200 && r.body.replies === 1, 'detecta la respuesta en Gmail');
    ok(fake.db.engine_leads[0].status === 'respondio' && fake.db.engine_leads[0].next_touch_at === null, 'lead pasa a «respondió» y se corta la secuencia');
    ok(fake.db.engine_touches.some((t) => t.kind === 'reply' && /jueves/.test(t.body)), 'la respuesta queda en el historial');
    r = await call('POST', '/api/engine/check-replies');
    ok(r.body.replies === 0, 'no la cuenta dos veces');

    // 8) Rebote
    fake.db.engine_leads.push({ id: 'lead-b', brand: 'bitmusic', first_name: 'Rob', email: 'malo@x.com', status: 'en_secuencia', step: 1 });
    fake.db.engine_touches.push({ id: 't2', lead_id: 'lead-b', channel: 'email', kind: 'sent', created_at: sentAt, team_member_id: 'tm-1', meta: { thread_id: 'th2', from: 'mario@bitmusicapp.com' } });
    threads.th2 = { messages: [{ id: 'm2', internalDate: String(Date.now()), snippet: 'Address not found', payload: { headers: [{ name: 'From', value: 'Mail Delivery Subsystem <mailer-daemon@googlemail.com>' }] }, labelIds: ['INBOX'] }] };
    r = await call('POST', '/api/engine/check-replies');
    const rob = fake.db.engine_leads.find((l) => l.id === 'lead-b');
    ok(r.body.bounces === 1 && rob.email === null && rob.status === 'en_secuencia' && /malo@x.com/.test(rob.notes), 'rebote: quita el email malo y la secuencia sigue');
  } catch (e) { ok(false, `excepción: ${e.stack}`); }
  srv.close();
});
