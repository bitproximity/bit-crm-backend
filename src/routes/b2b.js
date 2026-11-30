const express = require('express');
const { cleanName } = require('../utils/mergeRecords');
const crypto = require('crypto');
const supabase = require('../config/supabase');
const { fetchAll, selectIn } = require('../utils/fetchAll');
const { requireAuth } = require('../middleware/auth');
const { requirePage } = require('../middleware/pagePermissions');
const { computeB2bDashboard } = require('../utils/b2bDashboard');
const { logAudit } = require('../utils/audit');
const { isExcludedFromBitProspect, isExcludedExecutive, tagFormerRecords } = require('../utils/bitProspectTeam');
const { todayInTz } = require('../utils/businessDate');
const { findCompanyIdByName } = require('../utils/findCompany');

const router = express.Router();
router.use(requireAuth);
router.use(requirePage('b2b'));

// Convierte UN registro de Bit Prospect en Contacto + Empresa reales del CRM (creando o
// reutilizando por nombre), y lo etiqueta en la lista "Bit Prospect <cliente>". Se usa tanto
// desde el botón manual "Ver en Listas" como automáticamente cada vez que se crea/importa
// un registro — así el equipo comercial ve esa gente en Contactos sin pasos extra.
async function syncRecordToContact(record, clientName, ownerId) {
  if (!record.target_company) return { skipped: true };

  const listName = `Bit Prospect ${clientName}`;
  const { data: existingTag } = await supabase.from('tags').select('id').ilike('name', listName).maybeSingle();
  let tagId = existingTag?.id;
  if (!tagId) {
    const { data: newTag, error: tagError } = await supabase.from('tags').insert({ name: listName }).select('id').single();
    if (tagError) return { skipped: true, error: tagError.message };
    tagId = newTag.id;
  }

  let companyId;
  // limit(1) en vez de maybeSingle(): si ya había 2 empresas con ese nombre, maybeSingle()
  // devolvía error -> "no existe" -> creaba una TERCERA. Y se compara el nombre limpio.
  const targetName = cleanName(record.target_company);
  const existingCompanyId = await findCompanyIdByName(targetName);
  if (existingCompanyId) {
    companyId = existingCompanyId;
  } else {
    const { data: newCompany, error: companyError } = await supabase
      .from('companies').insert({ name: targetName, country: record.country || null, industry: record.industry || null }).select('id').single();
    if (companyError) return { skipped: true, error: companyError.message };
    companyId = newCompany.id;
  }

  const [firstName, ...rest] = (record.target_contact || record.target_company).trim().split(' ');
  const { data: dupe } = await supabase
    .from('contacts').select('id').eq('company_id', companyId).ilike('first_name', firstName).maybeSingle();

  let contactId = dupe?.id;
  if (!contactId) {
    const { data: contact, error: contactError } = await supabase
      .from('contacts')
      .insert({
        first_name: firstName || record.target_company,
        last_name: rest.join(' ') || null,
        position: record.target_position || null,
        email: record.target_email || null,
        phone: record.target_phone || null,
        country: record.country || null,
        company_id: companyId,
        owner_id: ownerId,
        source: 'bit_prospect',
      })
      .select('id')
      .single();
    if (contactError) return { skipped: true, error: contactError.message };
    contactId = contact.id;
  }

  const { data: alreadyTagged } = await supabase
    .from('taggables').select('tag_id').eq('tag_id', tagId).eq('entity_type', 'contact').eq('entity_id', contactId).maybeSingle();
  if (!alreadyTagged) {
    await supabase.from('taggables').insert({ tag_id: tagId, entity_type: 'contact', entity_id: contactId });
  }
  return { skipped: false, companyId, contactId };
}

// Personas que hacen prospección/reuniones para Bit Prospect (no todo el equipo del CRM
// aplica — ej. soporte técnico o un socio externo no deben aparecer en "Rendimiento por
// persona"). La lista de excluidos vive en utils/bitProspectTeam.js — compartida con
// quotas.js para que ambos coincidan siempre.
async function getBitProspectTeam() {
  const { data } = await supabase.from('team_members').select('full_name').eq('active', true);
  return (data || []).filter((m) => !isExcludedFromBitProspect(m.full_name));
}

// GET /api/b2b/clients — empresas marcadas como clientes del servicio
router.get('/clients', async (req, res) => {
  // Igual que el blindaje que ya tiene deals.js: si un campo nuevo (ej. una migración
  // que todavía no corrió) no existe en la tabla, antes esto tumbaba TODA la pantalla de
  // Bit Prospect con un error crudo de Postgres, en vez de solo omitir ese campo puntual.
  let { data, error } = await supabase
    .from('companies')
    .select('id, name, industry, country, b2b_share_token, b2b_order, b2b_meeting_target')
    .eq('is_b2b_client', true)
    .order('b2b_order', { ascending: true, nullsFirst: false })
    .order('name');

  if (error && /column companies\.(\w+) does not exist/.test(error.message)) {
    const missing = error.message.match(/column companies\.(\w+) does not exist/)[1];
    console.warn(`GET /api/b2b/clients: falta la columna "${missing}" (¿migración sin correr?) — se reintenta sin ella.`);
    ({ data, error } = await supabase
      .from('companies')
      .select('id, name, industry, country, b2b_share_token, b2b_order')
      .eq('is_b2b_client', true)
      .order('b2b_order', { ascending: true, nullsFirst: false })
      .order('name'));
  }

  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// PATCH /api/b2b/clients/reorder  { ordered_ids: [uuid, ...] } — define el orden del selector de marcas
router.patch('/clients/reorder', async (req, res) => {
  const { ordered_ids } = req.body;
  if (!Array.isArray(ordered_ids) || ordered_ids.length === 0) {
    return res.status(400).json({ error: 'ordered_ids debe ser un array de IDs.' });
  }
  for (let i = 0; i < ordered_ids.length; i++) {
    const { error } = await supabase.from('companies').update({ b2b_order: i }).eq('id', ordered_ids[i]);
    if (error) return res.status(400).json({ error: `Falló en el ID ${ordered_ids[i]}: ${error.message}` });
  }
  res.json({ reordered: true, count: ordered_ids.length });
});

// POST /api/b2b/clients  { company_id }  — marca una empresa existente como cliente del servicio
router.post('/clients', async (req, res) => {
  const { company_id } = req.body;
  if (!company_id) return res.status(400).json({ error: 'Falta company_id' });
  const { data, error } = await supabase.from('companies').update({ is_b2b_client: true }).eq('id', company_id).select().single();
  if (error) return res.status(400).json({ error: error.message });
  res.json(data);
});

// POST /api/b2b/clients/:id/share-link — genera (o reutiliza) el link público de solo lectura del cliente
router.post('/clients/:id/share-link', async (req, res) => {
  const { data: company } = await supabase.from('companies').select('b2b_share_token').eq('id', req.params.id).single();
  let token = company?.b2b_share_token;
  if (!token) {
    const { data, error } = await supabase.from('companies').update({ b2b_share_token: crypto.randomUUID() }).eq('id', req.params.id).select('b2b_share_token').single();
    if (error) return res.status(400).json({ error: error.message });
    token = data.b2b_share_token;
  }
  res.json({ token });
});

// GET /api/b2b/records?client_company_id=&status=
router.get('/records', async (req, res) => {
  const { client_company_id, status } = req.query;
  if (!client_company_id) return res.status(400).json({ error: 'Falta client_company_id' });

  let query = supabase.from('b2b_records').select('*').eq('client_company_id', client_company_id).order('created_at', { ascending: false });
  if (status) query = query.eq('status', status);

  const { data, error } = await query;
  if (error) return res.status(500).json({ error: error.message });
  res.json(data);
});

// POST /api/b2b/records — crear un registro manual (un contacto o una reunión, cargado a mano)
router.post('/records', async (req, res) => {
  const { data, error } = await supabase.from('b2b_records').insert({ ...req.body, created_by: req.teamMember.id }).select().single();
  if (error) return res.status(400).json({ error: error.message });

  // Se registra en audit_log — antes Bit Prospect nunca dejaba rastro en "Actividad reciente"
  // pese a ser donde el equipo outbound (Sofía, Mariana, Martina...) realmente trabaja a diario.
  await logAudit('b2b_record', data.id, 'created', req.teamMember.id);

  // Sincroniza al toque con Contactos/Empresas — no hace falta ir a apretar "Ver en Listas"
  // cada vez que se agrega un registro a mano.
  if (data.client_company_id) {
    const { data: client } = await supabase.from('companies').select('name').eq('id', data.client_company_id).maybeSingle();
    if (client) await syncRecordToContact(data, client.name, req.teamMember.id);
  }

  res.status(201).json(data);
});

// PATCH /api/b2b/records/:id — editar cualquier campo de un registro (manual, desde la tarjeta)
router.patch('/records/:id', async (req, res) => {
  const { data, error } = await supabase.from('b2b_records').update({ ...req.body, updated_at: new Date().toISOString() }).eq('id', req.params.id).select().single();
  if (error) return res.status(400).json({ error: error.message });

  await logAudit('b2b_record', data.id, 'updated', req.teamMember.id, { fields: Object.keys(req.body) });

  if (data.client_company_id) {
    const { data: client } = await supabase.from('companies').select('name').eq('id', data.client_company_id).maybeSingle();
    if (client) await syncRecordToContact(data, client.name, req.teamMember.id);
  }

  res.json(data);
});

router.delete('/records/:id', async (req, res) => {
  const { error } = await supabase.from('b2b_records').delete().eq('id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  await logAudit('b2b_record', req.params.id, 'deleted', req.teamMember.id);
  res.status(204).send();
});

// PATCH /api/b2b/clients/:id/mark-all-realizada — marca TODOS los registros de un cliente como
// "reunión realizada" de una sola pasada (para bases que ya fueron reuniones reales aunque no
// se haya cargado la fecha exacta en el archivo original).
router.patch('/clients/:id/mark-all-realizada', async (req, res) => {
  // No pisa realized_date si un registro ya la tenía cargada — solo completa la de hoy
  // para los que todavía no tienen fecha de realización.
  const { error, count } = await supabase
    .from('b2b_records')
    .update({ status: 'reunion_realizada' }, { count: 'exact' })
    .eq('client_company_id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });

  await supabase
    .from('b2b_records')
    .update({ realized_date: todayInTz() })
    .eq('client_company_id', req.params.id)
    .is('realized_date', null);

  res.json({ updated: count || 0 });
});

// DELETE /api/b2b/clients/:id/records — borra TODOS los registros de un cliente puntual
// (para recargar desde cero sin arriesgar datos de otras marcas)
router.delete('/clients/:id/records', async (req, res) => {
  const { error, count } = await supabase.from('b2b_records').delete({ count: 'exact' }).eq('client_company_id', req.params.id);
  if (error) return res.status(400).json({ error: error.message });
  res.json({ deleted: count || 0 });
});

// POST /api/b2b/import  { client_company_id, mode: 'contactados' | 'reuniones', records: [...], mergeByCompany? }
// Carga masiva desde CSV. En modo 'reuniones', si mergeByCompany=true (default) y el target_company
// ya existe como 'contactado' para ese cliente, lo actualiza en vez de duplicar la fila — pensado para
// una base donde cada empresa aparece una sola vez. Si mergeByCompany=false, cada fila se inserta
// siempre como un registro nuevo — pensado para un historial donde la misma empresa puede tener
// varias reuniones reales en fechas distintas (no se deben fusionar).
router.post('/import', async (req, res) => {
  const { client_company_id, mode, records, mergeByCompany = true } = req.body;
  if (!client_company_id || !Array.isArray(records) || records.length === 0) {
    return res.status(400).json({ error: 'Falta client_company_id o records' });
  }

  const { data: client } = await supabase.from('companies').select('name').eq('id', client_company_id).maybeSingle();

  let inserted = 0;
  let updated = 0;
  const BATCH = 500;

  if (mode === 'reuniones') {
    const today = todayInTz();
    const statusFor = (r) => (r.realized_date ? 'reunion_realizada' : (r.meeting_date && r.meeting_date < today ? 'reunion_realizada' : 'reunion_agendada'));

    const existingMap = new Map();
    if (mergeByCompany) {
      const { data: existing } = await supabase
        .from('b2b_records')
        .select('id, target_company')
        .eq('client_company_id', client_company_id);
      (existing || []).forEach((r) => existingMap.set(r.target_company.toLowerCase().trim(), r.id));
    }

    const toInsert = [];
    for (const r of records) {
      const key = (r.target_company || '').toLowerCase().trim();
      if (mergeByCompany && key && existingMap.has(key)) {
        await supabase.from('b2b_records').update({
          status: statusFor(r),
          meeting_date: r.meeting_date || null,
          realized_date: r.realized_date || null,
          target_contact: r.target_contact || undefined,
          target_position: r.target_position || undefined,
          target_email: r.target_email || undefined,
          target_phone: r.target_phone || undefined,
          executive: r.executive || undefined,
          commercial: r.commercial || undefined,
          city: r.city || undefined,
          notes: r.notes || undefined,
          updated_at: new Date().toISOString(),
        }).eq('id', existingMap.get(key));
        updated++;
      } else {
        toInsert.push({
          client_company_id, target_company: r.target_company, target_contact: r.target_contact || null,
          industry: r.industry || null, country: r.country || null, city: r.city || null,
          target_position: r.target_position || null, target_email: r.target_email || null,
          target_phone: r.target_phone || null, executive: r.executive || null, commercial: r.commercial || null,
          meeting_date: r.meeting_date || null, realized_date: r.realized_date || null, status: statusFor(r), notes: r.notes || null,
          created_by: req.teamMember.id,
        });
      }
    }
    for (let i = 0; i < toInsert.length; i += BATCH) {
      const { error } = await supabase.from('b2b_records').insert(toInsert.slice(i, i + BATCH));
      if (error) return res.status(400).json({ error: error.message });
      inserted += toInsert.slice(i, i + BATCH).length;
    }
  } else {
    const toInsert = records.map((r) => ({
      client_company_id, target_company: r.target_company, target_contact: r.target_contact || null,
      industry: r.industry || null, country: r.country || null, city: r.city || null,
      target_position: r.target_position || null, target_email: r.target_email || null,
      target_phone: r.target_phone || null, executive: r.executive || null, commercial: r.commercial || null,
      contacted_at: r.contacted_at || null, status: 'contactado', notes: r.notes || null,
      created_by: req.teamMember.id,
    }));
    for (let i = 0; i < toInsert.length; i += BATCH) {
      const { error } = await supabase.from('b2b_records').insert(toInsert.slice(i, i + BATCH));
      if (error) return res.status(400).json({ error: error.message });
      inserted += toInsert.slice(i, i + BATCH).length;
    }
  }

  // Sincroniza toda la tanda con Contactos/Empresas de una — antes había que apretar
  // "Ver en Listas" a mano después de cada import.
  if (client) {
    for (const r of records) {
      await syncRecordToContact(r, client.name, req.teamMember.id);
    }
  }

  // Un solo registro de auditoría por import (no uno por fila, para no inundar el feed) —
  // antes cargar una base entera a Bit Prospect no dejaba ningún rastro en "Actividad reciente".
  await logAudit('company', client_company_id, 'imported', req.teamMember.id, { inserted, updated, mode });

  res.json({ inserted, updated });
});

// GET /api/b2b/dashboard?client_company_id=
router.get('/dashboard', async (req, res) => {
  const { client_company_id } = req.query;
  if (!client_company_id) return res.status(400).json({ error: 'Falta client_company_id' });

  const [{ data: records, error }, team] = await Promise.all([
    supabase.from('b2b_records').select('*, team_members(full_name)').eq('client_company_id', client_company_id),
    getBitProspectTeam(),
  ]);
  if (error) return res.status(500).json({ error: error.message });
  res.json(computeB2bDashboard(tagFormerRecords(records), team));
});

// GET /api/b2b/leaderboard — rendimiento por persona cruzando TODOS los clientes,
// para comparar el equipo de Outbound en conjunto (no cliente por cliente).
router.get('/leaderboard', async (req, res) => {
  let [{ data: records, error }, team] = await Promise.all([
    fetchAll(supabase.from('b2b_records').select('*, team_members(full_name), companies(name)')),
    getBitProspectTeam(),
  ]);
  if (error) return res.status(500).json({ error: error.message });
  records = tagFormerRecords(records || []);

  // Totales con todas las reuniones; en las filas por persona no aparece quien ya no está en el equipo.
  const global = computeB2bDashboard(records, team || []);
  global.by_person = (global.by_person || []).filter((p) => !isExcludedExecutive(p.name));

  // Además del total, desglosa cada persona por cliente para ver dónde está parada su carga.
  // Se siembra igual con todo el equipo (aunque no tengan registros en ningún cliente todavía).
  const byPersonByClient = {};
  (team || []).forEach((m) => { byPersonByClient[m.full_name] = { name: m.full_name, clients: {} }; });

  records.forEach((r) => {
    const personKey = (r.executive && r.executive.trim()) || r.team_members?.full_name || 'Sin asignar';
    const clientName = r.companies?.name || 'Sin cliente';
    if (!byPersonByClient[personKey]) byPersonByClient[personKey] = { name: personKey, clients: {} };
    if (!byPersonByClient[personKey].clients[clientName]) byPersonByClient[personKey].clients[clientName] = { contacted: 0, meetings: 0 };
    byPersonByClient[personKey].clients[clientName].contacted += 1;
    if (r.meeting_date || r.realized_date || r.status === 'reunion_agendada' || r.status === 'reunion_realizada') {
      byPersonByClient[personKey].clients[clientName].meetings += 1;
    }
  });

  res.json({
    ...global,
    by_person_by_client: Object.values(byPersonByClient).filter((p) => !isExcludedExecutive(p.name)).map((p) => ({
      name: p.name,
      clients: Object.entries(p.clients).map(([client, stats]) => ({ client, ...stats })),
    })),
  });
});

// GET /api/b2b/team — quiénes pueden figurar como ejecutivo de una reunión (equipo de Bit Prospect,
// sin las personas excluidas como Jorge Iván, Martina, Diego, Mario…).
router.get('/team', async (req, res) => {
  const team = await getBitProspectTeam();
  res.json(team.map((m) => ({ full_name: m.full_name, active: true })).sort((a, b) => a.full_name.localeCompare(b.full_name)));
});

// GET /api/b2b/global-summary?from=YYYY-MM&to=YYYY-MM&executive=Nombre — todas las marcas juntas:
// reuniones de cada ejecutivo por mes y su reparto por marca, industria y país (from=all = todo).
router.get('/global-summary', async (req, res) => {
  const ym = (v) => (typeof v === 'string' && /^\d{4}-\d{2}$/.test(v) ? v : undefined);
  const [{ data: records, error }, team] = await Promise.all([
    fetchAll(supabase.from('b2b_records').select('id, status, meeting_date, realized_date, executive, industry, country, client_company_id, created_by, created_at, team_members(full_name), companies(name)')),
    getBitProspectTeam(),
  ]);
  if (error) return res.status(500).json({ error: error.message });
  const { computeGlobalSummary } = require('../utils/b2bGlobalSummary');
  res.json(computeGlobalSummary(tagFormerRecords(records || []), {
    hideExecutive: isExcludedExecutive,
    from: req.query.from === 'all' ? 'all' : ym(req.query.from),
    to: ym(req.query.to),
    executive: typeof req.query.executive === 'string' && req.query.executive.trim() ? req.query.executive.trim().slice(0, 120) : undefined,
    team: (team || []).map((m) => m.full_name),
    today: todayInTz(),
  }));
});

// POST /api/b2b/clients/:id/export-to-contacts — convierte los registros de un cliente de Bit Prospect
// en Contactos + Empresas reales del CRM, agrupados en una Lista (tag) "Bit Prospect <cliente>"
// para que aparezcan junto a las listas de Apollo/Lusha en el módulo de Listas.
router.post('/clients/:id/export-to-contacts', async (req, res) => {
  const { data: client } = await supabase.from('companies').select('name').eq('id', req.params.id).maybeSingle();
  if (!client) return res.status(404).json({ error: 'Cliente no encontrado.' });

  const { data: records, error: recordsError } = await supabase
    .from('b2b_records').select('*').eq('client_company_id', req.params.id);
  if (recordsError) return res.status(500).json({ error: recordsError.message });

  let created = 0;
  let skipped = 0;
  for (const r of records) {
    const result = await syncRecordToContact(r, client.name, req.teamMember.id);
    if (result.skipped) skipped++; else created++;
  }

  res.json({ created, skipped, list_name: `Bit Prospect ${client.name}` });
});

module.exports = router;
