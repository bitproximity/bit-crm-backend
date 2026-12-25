// Motor de Prospección (/api/engine): fuentes, leads, IA con respaldo, cadencia, envío y paso al CRM.
const http = require('http');
const express = require('express');
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const { createFakeDb, install } = require('./fakeSupabase');

const fake = createFakeDb({
  engine_leads: [], engine_touches: [], crm_settings: [], gmail_connections: [], activities: [], tags: [], taggables: [],
  companies: [{ id: 'co-1', name: 'Ventura Mall', created_at: '2026-01-01' }],
  contacts: [], deals: [],
  pipelines: [{ id: 'pl-music', name: 'Bit Music', position: 1, pipeline_stages: [{ id: 'st-1', name: 'Prospecto', position: 1 }, { id: 'st-2', name: 'Reunión', position: 2 }] }],
});
install(fake);

// fetch simulado: Google Places, Apollo y Anthropic
const calls = [];
let aiMode = 'ok';
global.fetch = async (url, opts = {}) => {
  const body = opts.body ? JSON.parse(opts.body) : null;
  calls.push({ url: String(url), headers: opts.headers || {}, body });
  const reply = (status, json) => ({ ok: status < 300, status, json: async () => json });
  if (String(url).includes('places.googleapis.com')) {
    return reply(200, { places: [
      { id: 'p1', displayName: { text: 'Pizzería Roma' }, formattedAddress: 'Calle 50, Panamá', addressComponents: [{ longText: 'Panamá', types: ['locality'] }, { longText: 'Panamá', types: ['country'] }], internationalPhoneNumber: '+507 6000-1111', websiteUri: 'https://www.pizzeriaroma.com/menu', rating: 4.6, userRatingCount: 820, primaryTypeDisplayName: { text: 'Pizzería' }, googleMapsUri: 'https://maps.google.com/?cid=1', businessStatus: 'OPERATIONAL' },
      { id: 'p2', displayName: { text: 'Cerrado SA' }, businessStatus: 'CLOSED_PERMANENTLY' },
    ], nextPageToken: 'tok2' });
  }
  if (String(url).includes('mixed_people/api_search')) {
    return reply(200, { people: [{ id: 'ap1', first_name: 'Laura', last_name_obfuscated: 'Gó***z', title: 'Gerente de Marketing', organization: { name: 'Pizzería Roma', website_url: 'https://pizzeriaroma.com' }, country: 'Panama', linkedin_url: 'https://linkedin.com/in/laura' }], pagination: { total_entries: 1, total_pages: 1 } });
  }
  if (String(url).includes('api.anthropic.com')) {
    if (aiMode === 'fail') return reply(500, { error: { message: 'caído' } });
    return reply(200, { content: [{ type: 'text', text: '```json\n{"subject":"Música en Pizzería Roma","body":"Hola Laura, ..."}\n```' }] });
  }
  return reply(404, {});
};
process.env.GOOGLE_PLACES_API_KEY = 'g-key';
process.env.APOLLO_API_KEY = 'a-key';
process.env.ANTHROPIC_API_KEY = 'k';

const engine = require('../src/routes/engine');
const app = express();
app.use(express.json());
app.use('/api/engine', engine);

const srv = app.listen(0, async () => {
  const call = (method, p, body, role = 'admin') => new Promise((r) => {
    const req = http.request({ port: srv.address().port, path: p, method, headers: { 'content-type': 'application/json', 'x-role': role } }, (res) => { let t = ''; res.on('data', (c) => (t += c)); res.on('end', () => r({ status: res.statusCode, body: t ? JSON.parse(t) : null })); });
    if (body) req.write(JSON.stringify(body)); req.end();
  });
  try {
    // 1) Configuración: 5 marcas y estado de fuentes
    let r = await call('GET', '/api/engine/config');
    ok(r.status === 200 && r.body.brands.length === 5, 'config devuelve las 5 marcas');
    ok(r.body.sources.places && r.body.sources.apollo, 'config informa fuentes configuradas');
    ok(r.body.brands.map((b) => b.id).join() === 'bitmusic,bitwifi,bitagents,bitsignage,bitproximity', 'marcas en el orden esperado');

    // 2) Google Maps: normaliza, descarta cerrados, arma la consulta con ciudad
    r = await call('POST', '/api/engine/search', { source: 'places', brand: 'bitmusic', filters: { query: 'pizzerías', city: 'Panamá', country: 'Panamá' } });
    ok(r.status === 200 && r.body.candidates.length === 1, 'Places: descarta negocios cerrados');
    const place = r.body.candidates[0];
    ok(place.company_domain === 'pizzeriaroma.com' && place.phone === '+507 6000-1111', 'Places: dominio y teléfono normalizados');
    ok(calls.find((c) => c.url.includes('places'))?.body.textQuery === 'pizzerías en Panamá, Panamá', 'Places: consulta con ciudad y país');
    ok(calls.find((c) => c.url.includes('places'))?.headers['X-Goog-FieldMask'].includes('places.websiteUri'), 'Places: pide los campos de contacto');
    ok(r.body.hasMore === true && r.body.nextPageToken === 'tok2', 'Places: paginación con token');
    ok(typeof place.score === 'number', 'Places: trae puntaje de encaje');

    // 3) Agregar al motor y no duplicar
    r = await call('POST', '/api/engine/leads', { brand: 'bitmusic', candidates: [place] });
    ok(r.body.added === 1, 'agrega el negocio al motor');
    r = await call('POST', '/api/engine/leads', { brand: 'bitmusic', candidates: [place] });
    ok(r.body.added === 0 && r.body.skipped === 1, 'no duplica el mismo negocio en la misma marca');
    r = await call('POST', '/api/engine/leads', { brand: 'bitwifi', candidates: [place] });
    ok(r.body.added === 1, 'el mismo negocio sí puede trabajarse para otra marca');
    r = await call('POST', '/api/engine/search', { source: 'places', brand: 'bitmusic', filters: { query: 'pizzerías' } });
    ok(r.body.candidates[0].in_engine && r.body.candidates[0].company_in_engine.length === 2, 'búsqueda marca lo que ya está en el motor');

    // 4) Lusha solo admin
    r = await call('POST', '/api/engine/search', { source: 'lusha', brand: 'bitmusic', filters: { departments: 'Marketing' } }, 'outbound');
    // (en el fake, roleCanAccess siempre es true → validamos al menos la ruta)
    ok([200, 400, 403].includes(r.status), 'Lusha responde de forma controlada');

    // 5) Decisores por dominio (Apollo)
    const leadId = fake.db.engine_leads.find((l) => l.brand === 'bitmusic').id;
    r = await call('POST', `/api/engine/leads/${leadId}/decision-makers`, {});
    ok(r.status === 200 && r.body.candidates[0].first_name === 'Laura', 'decisores: Apollo por dominio');
    ok(calls.filter((c) => c.url.includes('api_search')).pop().body.q_organization_domains_list[0] === 'pizzeriaroma.com', 'decisores: usa el dominio del negocio');
    r = await call('POST', '/api/engine/leads', { brand: 'bitmusic', candidates: r.body.candidates });
    ok(r.body.added === 1, 'agrega al decisor como lead');
    const laura = fake.db.engine_leads.find((l) => l.first_name === 'Laura');

    // 6) Generar mensaje con IA (JSON dentro de bloque de código) y con respaldo
    r = await call('POST', `/api/engine/leads/${laura.id}/generate`, {});
    ok(r.status === 200 && r.body.ai === true && r.body.subject === 'Música en Pizzería Roma', 'genera email con IA');
    const prompt = calls.filter((c) => c.url.includes('anthropic')).pop().body.messages[0].content;
    ok(prompt.includes('Bit Music') && prompt.includes('MECANISMO') && prompt.includes('Gó***z') === false, 'prompt con marca y mecanismo, sin apellido ofuscado');
    aiMode = 'fail';
    r = await call('POST', `/api/engine/leads/${laura.id}/generate`, { channel: 'whatsapp' });
    ok(r.status === 200 && r.body.ai === false && r.body.body.includes('Laura') && r.body.subject === '', 'si la IA falla usa plantilla de respaldo');
    aiMode = 'ok';
    const pizzeria = fake.db.engine_leads.find((l) => l.brand === 'bitmusic' && l.source === 'places');
    r = await call('POST', `/api/engine/leads/${pizzeria.id}/generate`, { channel: 'whatsapp' });
    ok(r.body.links.whatsapp && r.body.links.whatsapp.startsWith('https://wa.me/50760001111?text='), 'link de WhatsApp con el número y el texto');

    // 7) Envío de email sin Gmail conectado → error claro
    r = await call('POST', `/api/engine/leads/${laura.id}/send-email`, { to: 'laura@pizzeriaroma.com', subject: 'Hola', body: 'Texto' });
    ok(r.status === 412 && /Gmail/.test(r.body.error), 'sin Gmail conectado: 412 con instrucción');
    r = await call('POST', `/api/engine/leads/${laura.id}/send-email`, { subject: 'Hola', body: 'Texto' });
    ok(r.status === 400 && /email válido/.test(r.body.error), 'lead sin email: 400');

    // 8) Marcar WhatsApp como enviado → avanza la cadencia
    r = await call('POST', `/api/engine/leads/${pizzeria.id}/touch`, { channel: 'whatsapp', body: 'Hola' });
    ok(r.status === 200 && r.body.lead.step === 1 && r.body.lead.status === 'en_secuencia', 'toque avanza al paso 2 y pasa a «en secuencia»');
    const gapDays = (new Date(r.body.lead.next_touch_at) - Date.now()) / 86400000;
    ok(gapDays > 1 && gapDays < 3, 'próximo toque según la cadencia (día 2)');
    ok(fake.db.engine_touches.some((t) => t.lead_id === pizzeria.id && t.kind === 'sent'), 'toque queda en el historial');

    // 9) Bandeja de hoy: Laura sin email ni teléfono → sugiere LinkedIn
    r = await call('GET', '/api/engine/today?brand=bitmusic');
    const lauraItem = r.body.items.find((i) => i.id === laura.id);
    ok(lauraItem && lauraItem.due_channel === 'linkedin', 'bandeja sugiere el canal posible según los datos');
    ok(!r.body.items.find((i) => i.id === pizzeria.id), 'el que ya se tocó hoy no aparece en la bandeja');

    // 10) Pasar al CRM: empresa nueva, contacto y trato
    r = await call('POST', `/api/engine/leads/${laura.id}/push-crm`, { pipelineId: 'pl-music' });
    ok(r.status === 200 && r.body.companyId && r.body.contactId && r.body.dealId, 'pasa al CRM: empresa, contacto y trato');
    ok(fake.db.deals[0].title === 'Pizzería Roma | Bit Music' && fake.db.deals[0].stage_id === 'st-1', 'trato en la primera etapa del embudo');
    ok(fake.db.contacts[0].last_name === null, 'no guarda el apellido ofuscado en el CRM');
    ok(r.body.lead.status === 'reunion', 'lead pasa a «reunión»');
    r = await call('POST', `/api/engine/leads/${laura.id}/push-crm`, { pipelineId: 'pl-music' });
    ok(fake.db.deals.length === 1 && fake.db.companies.length === 2, 'repetir no duplica empresa ni trato');
    r = await call('POST', `/api/engine/leads/${laura.id}/touch`, { channel: 'linkedin', body: 'Conectemos' });
    ok(fake.db.activities.some((a) => a.entity_type === 'deal' && a.type === 'nota' && a.done === true), 'toques de un lead en el CRM quedan como actividad del trato');

    // 11) Estados y métricas
    r = await call('PATCH', `/api/engine/leads/${pizzeria.id}`, { status: 'descartado' });
    ok(r.body.lead.status === 'descartado' && r.body.lead.next_touch_at === null, 'descartar saca al lead de la cadencia');
    r = await call('PATCH', `/api/engine/leads/${pizzeria.id}`, { status: 'inventado' });
    ok(r.status === 400, 'estado inválido: 400');
    r = await call('GET', '/api/engine/stats');
    ok(r.body.byBrand.bitmusic.total === 2 && r.body.byChannel.whatsapp === 1, 'métricas por marca y canal');

    // 12) Marcas editables
    r = await call('PUT', '/api/engine/brands', { brands: [{ id: 'bitmusic', cta: '¿Te lo muestro el jueves?', cadence: [{ day: 0, channel: 'email' }, { day: 3, channel: 'fax' }] }, { id: 'hack', pitch: 'x' }] });
    const bm = r.body.brands.find((b) => b.id === 'bitmusic');
    ok(bm.cta === '¿Te lo muestro el jueves?' && bm.cadence[1].channel === 'email' && bm.sender.name === 'Mario Ramos', 'edita marca, sanea canales y conserva el remitente');
    ok(!r.body.brands.find((b) => b.id === 'hack'), 'ignora marcas desconocidas');

    // 13) Migración faltante → mensaje claro
    ok(engine._test.isMissingTable({ code: '42P01', message: 'relation "engine_leads" does not exist' }), 'detecta migración faltante');
    fake.failTables.add('engine_leads');
    r = await call('GET', '/api/engine/leads');
    ok(r.status === 500, 'error de base devuelve 500');
    fake.failTables.delete('engine_leads');
  } catch (e) {
    ok(false, `excepción: ${e.stack}`);
  }
  srv.close();
});


// Apollo: la industria va como etiquetas de organización (q_keywords con "restaurantes" daba 0)
{
  const assert = require('assert');
  const { industryTags } = require('../src/engine/sources');
  const t = industryTags('Restaurantes, Cafeterías');
  assert.ok(t.includes('restaurantes') && t.includes('restaurants'), 'restaurantes → restaurants');
  assert.ok(t.includes('cafe'), 'cafeterías (con tilde) → cafe');
  assert.deepStrictEqual(industryTags(''), []);
  assert.deepStrictEqual(industryTags('fintech'), ['fintech']);
  console.log('ok  industryTags traduce industria a etiquetas de Apollo');
}
