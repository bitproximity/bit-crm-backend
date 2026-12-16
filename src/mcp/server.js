const { McpServer } = require('@modelcontextprotocol/sdk/server/mcp.js');
const { z } = require('zod');
const supabase = require('../config/supabase');
const { escapeLike } = require('../utils/escape');
const { fetchAll } = require('../utils/fetchAll');
const { mergeCompanies, findDuplicateCompanyGroups, cleanName } = require('../utils/mergeRecords');
const { BLOCKABLE_PAGES } = require('../middleware/pagePermissions');
const { logAudit } = require('../utils/audit');

// ── Helpers compartidos ──────────────────────────────────────────────

function textResult(data) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }], structuredContent: data };
}

function errorResult(message) {
  return { content: [{ type: 'text', text: `Error: ${message}` }], isError: true };
}

async function resolvePipelineAndStage(pipelineName, stageName) {
  const { data: pipeline } = await supabase.from('pipelines').select('*, pipeline_stages(*)').ilike('name', pipelineName).maybeSingle();
  if (!pipeline) return { error: `No encontré un embudo llamado "${pipelineName}". Usa bitcrm_list_pipelines para ver los nombres exactos.` };
  // Los pipelines por país y WiFi Marketing se ocultaron al pasar a un pipeline por línea (30/11/2026).
  if (pipeline.is_hidden) return { error: `El embudo "${pipeline.name}" está oculto: los tratos van al pipeline de su línea (Bit Proximity, Bit Music, Bit WiFi, Bit Signage, Neomedia, Bit Agents o Bit Ads) y el país sale de la empresa.` };
  let stage = null;
  if (stageName) {
    stage = pipeline.pipeline_stages.find((s) => s.name.toLowerCase() === stageName.toLowerCase());
    if (!stage) return { error: `El embudo "${pipeline.name}" no tiene una etapa llamada "${stageName}".` };
  } else {
    stage = [...pipeline.pipeline_stages].sort((a, b) => a.position - b.position)[0];
  }
  return { pipeline, stage };
}

async function resolveOrCreateContact(name, email, phone) {
  if (!name && !email) return null;
  if (email) {
    const { data: existing } = await supabase.from('contacts').select('id').eq('email', email).maybeSingle();
    if (existing) return existing.id;
  }
  const parts = (name || email).trim().split(/\s+/);
  const { data: created } = await supabase
    .from('contacts')
    .insert({ first_name: parts[0], last_name: parts.slice(1).join(' ') || null, email: email || null, phone: phone || null })
    .select('id')
    .single();
  return created?.id || null;
}

async function resolveOrCreateCompany(name) {
  if (!name) return null;
  const clean = cleanName(name);
  const existingId = await require('../utils/findCompany').findCompanyIdByName(clean);
  if (existingId) return existingId;
  const { data: created } = await supabase.from('companies').insert({ name: clean }).select('id').single();
  return created?.id || null;
}

// ── Construye un McpServer nuevo por request, con las herramientas ──
// atadas al equipo autenticado (teamMember) vía closure. Esto es lo que
// recomienda el SDK para transporte HTTP sin estado (stateless).
// Limpieza de un trato que vino de un formulario (pruebas o spam): el trato, sus respuestas,
// campos, notas y avisos; el contacto y la empresa solo si quedan sueltos.
async function cleanupFormDeal(deal_id, confirm, actorId) {
  const { data: deal } = await supabase.from('deals').select('id, title, contact_id, company_id').eq('id', deal_id).maybeSingle();
  if (!deal) return { error: 'Trato no encontrado.' };
  const count = async (table, col, val, extra) => {
    let q = supabase.from(table).select('id', { count: 'exact', head: true }).eq(col, val);
    if (extra) q = extra(q);
    const { count: c } = await q;
    return c || 0;
  };
  const subs = await count('lead_form_submissions', 'deal_id', deal.id);
  let deleteContact = false; let deleteCompany = false;
  if (deal.contact_id) deleteContact = (await count('deals', 'contact_id', deal.contact_id, (q) => q.neq('id', deal.id))) === 0;
  if (deal.company_id) {
    const otherDeals = await count('deals', 'company_id', deal.company_id, (q) => q.neq('id', deal.id));
    const otherContacts = await count('contacts', 'company_id', deal.company_id, deal.contact_id && deleteContact ? (q) => q.neq('id', deal.contact_id) : undefined);
    const invoices = await count('invoices', 'company_id', deal.company_id);
    deleteCompany = otherDeals === 0 && otherContacts === 0 && invoices === 0;
  }
  const plan = { deal: deal.title, form_responses: subs, delete_contact: deleteContact, delete_company: deleteCompany };
  if (!confirm) return { result: { preview: true, ...plan } };
  await supabase.from('lead_form_submissions').delete().eq('deal_id', deal.id);
  await supabase.from('custom_field_values').delete().eq('entity_id', deal.id);
  await supabase.from('activities').delete().eq('entity_type', 'deal').eq('entity_id', deal.id);
  await supabase.from('notifications').delete().eq('entity_type', 'deal').eq('entity_id', deal.id);
  const { error } = await supabase.from('deals').delete().eq('id', deal.id);
  if (error) return { error: error.message };
  if (deleteContact) await supabase.from('contacts').delete().eq('id', deal.contact_id);
  if (deleteCompany) await supabase.from('companies').delete().eq('id', deal.company_id);
  await logAudit('deal', deal.id, 'deleted', actorId, { via: 'mcp', form_cleanup: plan });
  return { result: { deleted: true, ...plan } };
}

// Mueve las respuestas de formulario de un trato a otro (p. ej. el formulario creó un trato nuevo
// pero el cliente ya tenía uno en otro pipeline): copia las respuestas como campos del trato
// destino, deja una nota con todo y apunta los envíos al destino.
async function moveFormResponses(sourceId, targetId, actorId) {
  const { data: target } = await supabase.from('deals').select('id, title').eq('id', targetId).maybeSingle();
  if (!target) return { error: 'Trato destino no encontrado.' };
  const { data: subs } = await supabase.from('lead_form_submissions').select('*').eq('deal_id', sourceId);
  let moved = 0;
  for (const sub of subs || []) {
    const { data: form } = await supabase.from('lead_forms').select('name, field_ids').eq('id', sub.form_id).maybeSingle();
    const custom = sub.answers?.custom || {};
    const rows = Object.entries(custom).filter(([fid, v]) => (form?.field_ids || []).includes(fid) && String(v ?? '').trim() !== '')
      .map(([field_id, value]) => ({ field_id, entity_id: target.id, value: String(value), updated_at: new Date().toISOString() }));
    if (rows.length) {
      const { error } = await supabase.from('custom_field_values').upsert(rows, { onConflict: 'field_id,entity_id' });
      if (error) return { error: error.message };
    }
    let lines = [];
    if (rows.length) {
      const { data: defs } = await supabase.from('custom_field_definitions').select('id, label').in('id', rows.map((r) => r.field_id));
      lines = rows.map((r) => `${defs?.find((d) => d.id === r.field_id)?.label || 'Pregunta'}: ${r.value}`);
    }
    const a = sub.answers || {};
    await supabase.from('activities').insert({
      entity_type: 'deal', entity_id: target.id, type: 'nota',
      title: `Respuestas del formulario «${form?.name || ''}»`,
      summary: [`${a.name || ''}${a.company ? ` (${a.company})` : ''}${a.email ? ` · ${a.email}` : ''}`, ...lines, a.message ? `Mensaje: ${a.message}` : ''].filter(Boolean).join('\n').slice(0, 8000),
    });
    const { error: uErr } = await supabase.from('lead_form_submissions').update({ deal_id: target.id, matched_existing: true }).eq('id', sub.id);
    if (uErr) return { error: uErr.message };
    moved += 1;
  }
  await logAudit('deal', target.id, 'updated', actorId, { via: 'mcp', form_responses_moved_from: sourceId, moved });
  return { moved, target };
}

function buildServer(teamMember) {
  const server = new McpServer({ name: 'bit-crm-mcp-server', version: '1.0.0' });

  // ─── DEALS ───
  server.registerTool(
    'bitcrm_list_deals',
    {
      title: 'Listar tratos del pipeline',
      description: 'Lista deals (tratos) de Bit CRM, opcionalmente filtrados por embudo, estado o texto de búsqueda en el título. Devuelve id, título, valor, moneda, estado y etapa de cada uno.',
      inputSchema: {
        pipeline_name: z.string().optional().describe('Nombre exacto o parcial del embudo (ej. "Bit Colombia")'),
        status: z.enum(['abierto', 'ganado', 'perdido']).optional().describe('Filtrar por estado del trato'),
        search: z.string().optional().describe('Texto a buscar en el título del trato'),
        limit: z.number().int().min(1).max(100).default(30).describe('Máximo de resultados'),
        offset: z.number().int().min(0).default(0).describe('Desde qué posición empezar (para paginar más allá de 100 resultados)'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ pipeline_name, status, search, limit, offset }) => {
      let query = supabase
        .from('deals')
        .select('id, title, value, currency, status, created_at, pipelines(name), pipeline_stages(name), companies(name), contacts(first_name,last_name)', { count: 'exact' })
        .order('created_at', { ascending: false })
        .range(offset, offset + limit - 1);
      if (status) query = query.eq('status', status);
      if (search) query = query.ilike('title', `%${search}%`);
      if (pipeline_name) {
        const { data: pipeline } = await supabase.from('pipelines').select('id').ilike('name', pipeline_name).maybeSingle();
        if (!pipeline) return errorResult(`No encontré un embudo llamado "${pipeline_name}".`);
        query = query.eq('pipeline_id', pipeline.id);
      }
      const { data, error, count } = await query;
      if (error) return errorResult(error.message);
      return textResult({
        count: data.length,
        total: count,
        offset,
        hasMore: offset + data.length < count,
        deals: data.map((d) => ({
          id: d.id, title: d.title, value: d.value, currency: d.currency, status: d.status,
          pipeline: d.pipelines?.name, stage: d.pipeline_stages?.name, company: d.companies?.name,
          contact: d.contacts ? `${d.contacts.first_name} ${d.contacts.last_name || ''}`.trim() : null,
        })),
      });
    }
  );

  server.registerTool(
    'bitcrm_get_deal',
    {
      title: 'Ver detalle de un trato',
      description: 'Obtiene el detalle completo de un deal por su ID: valor, etapa, contacto, empresa, tareas asociadas y notas recientes.',
      inputSchema: { deal_id: z.string().uuid().describe('ID del trato') },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ deal_id }) => {
      const [{ data: deal, error }, { data: activities }] = await Promise.all([
        supabase.from('deals').select('*, pipelines(name), pipeline_stages(name), companies(name), contacts(first_name,last_name,email,phone)').eq('id', deal_id).single(),
        supabase.from('activities').select('type, summary, occurred_at').eq('entity_type', 'deal').eq('entity_id', deal_id).order('occurred_at', { ascending: false }).limit(5),
      ]);
      if (error) return errorResult('Trato no encontrado.');
      return textResult({ ...deal, recent_activity: activities || [] });
    }
  );

  server.registerTool(
    'bitcrm_create_deal',
    {
      title: 'Crear un trato nuevo',
      description: 'Crea un deal nuevo en un embudo de Bit CRM. Si el contacto o la empresa no existen, los crea automáticamente por nombre.',
      inputSchema: {
        title: z.string().min(1).describe('Título del trato'),
        pipeline_name: z.string().describe('Nombre del embudo donde crear el trato (ej. "Bit Colombia")'),
        stage_name: z.string().optional().describe('Nombre de la etapa; si se omite usa la primera etapa del embudo'),
        value: z.number().min(0).default(0).describe('Valor del trato'),
        currency: z.enum(['USD', 'COP', 'MXN', 'PYG', 'DOP', 'EUR']).default('USD'),
        contact_name: z.string().optional().describe('Nombre del contacto (se crea si no existe)'),
        contact_email: z.string().email().optional(),
        company_name: z.string().optional().describe('Nombre de la empresa (se crea si no existe)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, pipeline_name, stage_name, value, currency, contact_name, contact_email, company_name }) => {
      const resolved = await resolvePipelineAndStage(pipeline_name, stage_name);
      if (resolved.error) return errorResult(resolved.error);

      const [contactId, companyId] = await Promise.all([
        resolveOrCreateContact(contact_name, contact_email, null),
        resolveOrCreateCompany(company_name),
      ]);

      const { data: deal, error } = await supabase
        .from('deals')
        .insert({
          title, value, currency, status: 'abierto',
          pipeline_id: resolved.pipeline.id, stage_id: resolved.stage.id,
          contact_id: contactId, company_id: companyId, owner_id: teamMember.id,
        })
        .select()
        .single();
      if (error) return errorResult(error.message);
      return textResult({ created: true, deal_id: deal.id, title: deal.title, pipeline: resolved.pipeline.name, stage: resolved.stage.name });
    }
  );

  server.registerTool(
    'bitcrm_update_deal_stage',
    {
      title: 'Mover un trato de etapa, o marcarlo ganado/perdido',
      description: 'Cambia la etapa de un deal dentro de su embudo actual, o lo marca como ganado o perdido.',
      inputSchema: {
        deal_id: z.string().uuid(),
        stage_name: z.string().optional().describe('Nueva etapa dentro del mismo embudo'),
        outcome: z.enum(['ganado', 'perdido']).optional().describe('Marcar el trato como ganado o perdido'),
        lost_reason: z.string().optional().describe('Motivo, solo si outcome=perdido'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ deal_id, stage_name, outcome, lost_reason }) => {
      if (outcome === 'ganado') {
        const { error } = await supabase.from('deals').update({ status: 'ganado', closed_at: new Date().toISOString() }).eq('id', deal_id);
        if (error) return errorResult(error.message);
        return textResult({ updated: true, deal_id, status: 'ganado' });
      }
      if (outcome === 'perdido') {
        const { error } = await supabase.from('deals').update({ status: 'perdido', closed_at: new Date().toISOString(), lost_reason: lost_reason || null }).eq('id', deal_id);
        if (error) return errorResult(error.message);
        return textResult({ updated: true, deal_id, status: 'perdido' });
      }
      if (stage_name) {
        const { data: deal } = await supabase.from('deals').select('pipeline_id').eq('id', deal_id).single();
        if (!deal) return errorResult('Trato no encontrado.');
        const { data: stage } = await supabase.from('pipeline_stages').select('id').eq('pipeline_id', deal.pipeline_id).ilike('name', stage_name).maybeSingle();
        if (!stage) return errorResult(`No encontré la etapa "${stage_name}" en el embudo de este trato.`);
        const { error } = await supabase.from('deals').update({ stage_id: stage.id }).eq('id', deal_id);
        if (error) return errorResult(error.message);
        await supabase.from('deal_stage_history').insert({ deal_id, to_stage_id: stage.id, changed_by: teamMember.id });
        return textResult({ updated: true, deal_id, stage: stage_name });
      }
      return errorResult('Debes indicar stage_name u outcome.');
    }
  );

  // ─── CONTACTOS Y EMPRESAS ───
  server.registerTool(
    'bitcrm_list_contacts',
    {
      title: 'Buscar contactos',
      description: 'Busca contactos por nombre, apellido o correo. Devuelve id, nombre, correo, teléfono y empresa asociada.',
      inputSchema: {
        search: z.string().optional().describe('Texto a buscar en nombre/apellido/correo'),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ search, limit }) => {
      let query = supabase.from('contacts').select('id, first_name, last_name, email, phone, companies(name)').order('created_at', { ascending: false }).limit(limit);
      if (search && escapeLike(search)) query = query.or(`first_name.ilike.%${escapeLike(search)}%,last_name.ilike.%${escapeLike(search)}%,email.ilike.%${escapeLike(search)}%`);
      const { data, error } = await query;
      if (error) return errorResult(error.message);
      return textResult({ count: data.length, contacts: data.map((c) => ({ id: c.id, name: `${c.first_name} ${c.last_name || ''}`.trim(), email: c.email, phone: c.phone, company: c.companies?.name })) });
    }
  );

  server.registerTool(
    'bitcrm_create_contact',
    {
      title: 'Crear un contacto',
      description: 'Crea una persona de contacto nueva en Bit CRM, opcionalmente vinculada a una empresa (se crea si no existe).',
      inputSchema: {
        first_name: z.string().min(1),
        last_name: z.string().optional(),
        email: z.string().email().optional(),
        phone: z.string().optional(),
        company_name: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ first_name, last_name, email, phone, company_name }) => {
      const companyId = await resolveOrCreateCompany(company_name);
      const { data, error } = await supabase
        .from('contacts')
        .insert({ first_name, last_name: last_name || null, email: email || null, phone: phone || null, company_id: companyId, owner_id: teamMember.id })
        .select()
        .single();
      if (error) return errorResult(error.message);
      return textResult({ created: true, contact_id: data.id });
    }
  );

  server.registerTool(
    'bitcrm_list_companies',
    {
      title: 'Buscar empresas',
      description: 'Busca empresas por nombre, con paginación (offset). Devuelve id, nombre, industria, país y el total de empresas que coinciden.',
      inputSchema: {
        search: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).default(0).describe('Desde qué posición empezar (para recorrer más de 100)'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ search, limit, offset }) => {
      let query = supabase.from('companies').select('id, name, industry, country', { count: 'exact' }).order('created_at', { ascending: false }).order('id').range(offset, offset + limit - 1);
      if (search) query = query.ilike('name', `%${search}%`);
      const { data, error, count } = await query;
      if (error) return errorResult(error.message);
      return textResult({ total: count, offset, count: data.length, companies: data });
    }
  );

  server.registerTool(
    'bitcrm_find_duplicate_companies',
    {
      title: 'Detectar empresas duplicadas',
      description: 'Recorre TODAS las empresas y agrupa las que tienen el mismo nombre normalizado (sin tildes, mayúsculas, espacios sobrantes ni sufijos legales como SAS/LLC/S.A.). Devuelve cada grupo con conteo de tratos y contactos para elegir cuál conservar.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      try {
        const out = await findDuplicateCompanyGroups();
        return textResult({ total_companies: out.total_companies, duplicate_groups: out.groups.length, groups: out.groups });
      } catch (err) {
        return errorResult(err.message);
      }
    }
  );

  server.registerTool(
    'bitcrm_merge_companies',
    {
      title: 'Fusionar empresas duplicadas',
      description: 'Fusiona empresas duplicadas en una principal: mueve tratos, contactos, facturas, proyectos, documentos, actividades, archivos de Drive y registros de Bit Prospect a la principal y borra las duplicadas. Solo admin. Con confirm=false (default) solo muestra qué se movería.',
      inputSchema: {
        primary_id: z.string().uuid().describe('Empresa que se conserva'),
        duplicate_ids: z.array(z.string().uuid()).min(1).describe('Empresas que se fusionan en la principal y se borran'),
        confirm: z.boolean().default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ primary_id, duplicate_ids, confirm }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede fusionar empresas.');
      if (duplicate_ids.includes(primary_id)) return errorResult('primary_id no puede estar en duplicate_ids.');
      const { data: rows } = await supabase.from('companies').select('id, name').in('id', [primary_id, ...duplicate_ids]);
      const primary = (rows || []).find((r) => r.id === primary_id);
      if (!primary) return errorResult('No encontré la empresa principal.');
      const dups = (rows || []).filter((r) => r.id !== primary_id);
      if (!confirm) {
        return textResult({ preview: true, keep: primary, merge_and_delete: dups, note: 'Nada fue modificado. Llama con confirm=true para ejecutar.' });
      }
      try {
        await mergeCompanies(primary_id, dups.map((d) => d.id));
        await logAudit('company', primary_id, 'merged_duplicates', teamMember.id, { duplicate_ids: dups.map((d) => d.id), via: 'mcp' });
        return textResult({ merged: true, kept: primary, deleted: dups });
      } catch (err) {
        return errorResult(err.message);
      }
    }
  );

  // ─── TAREAS ───
  server.registerTool(
    'bitcrm_list_tasks',
    {
      title: 'Listar tareas',
      description: 'Lista tareas de Bit CRM. Sin filtros, devuelve las tareas asignadas a quien hace la consulta. Se puede filtrar por proyecto, estado o solo las vencidas.',
      inputSchema: {
        project_id: z.string().uuid().optional(),
        status: z.enum(['pendiente', 'en_progreso', 'bloqueada', 'completada']).optional(),
        only_mine: z.boolean().default(true).describe('Si es true (default), solo tareas asignadas a quien consulta'),
        overdue_only: z.boolean().default(false),
        limit: z.number().int().min(1).max(100).default(30),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ project_id, status, only_mine, overdue_only, limit }) => {
      let query = supabase.from('tasks').select('id, title, status, priority, due_date, projects(name)').order('due_date', { ascending: true, nullsFirst: false }).limit(limit);
      if (project_id) query = query.eq('project_id', project_id);
      if (status) query = query.eq('status', status);
      if (only_mine) query = query.eq('assignee_id', teamMember.id);
      if (overdue_only) query = query.lt('due_date', new Date().toISOString()).neq('status', 'completada');
      const { data, error } = await query;
      if (error) return errorResult(error.message);
      return textResult({ count: data.length, tasks: data.map((t) => ({ id: t.id, title: t.title, status: t.status, priority: t.priority, due_date: t.due_date, project: t.projects?.name })) });
    }
  );

  server.registerTool(
    'bitcrm_create_task',
    {
      title: 'Crear una tarea',
      description: 'Crea una tarea nueva, opcionalmente dentro de un proyecto y asignada a alguien del equipo.',
      inputSchema: {
        title: z.string().min(1),
        project_id: z.string().uuid().optional(),
        due_date: z.string().optional().describe('Fecha límite en formato ISO (ej. 2026-08-20)'),
        priority: z.enum(['baja', 'media', 'alta', 'urgente']).default('media'),
        assign_to_me: z.boolean().default(false).describe('Si es true, se asigna a quien crea la tarea'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ title, project_id, due_date, priority, assign_to_me }) => {
      const { data, error } = await supabase
        .from('tasks')
        .insert({
          title, project_id: project_id || null, due_date: due_date || null, priority,
          status: 'pendiente', assignee_id: assign_to_me ? teamMember.id : null, created_by: teamMember.id,
        })
        .select()
        .single();
      if (error) return errorResult(error.message);
      return textResult({ created: true, task_id: data.id });
    }
  );

  server.registerTool(
    'bitcrm_update_task',
    {
      title: 'Actualizar una tarea',
      description: 'Cambia el estado, la prioridad o la fecha límite de una tarea existente.',
      inputSchema: {
        task_id: z.string().uuid(),
        status: z.enum(['pendiente', 'en_progreso', 'bloqueada', 'completada']).optional(),
        priority: z.enum(['baja', 'media', 'alta', 'urgente']).optional(),
        due_date: z.string().optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ task_id, status, priority, due_date }) => {
      const update = {};
      if (status) update.status = status;
      if (priority) update.priority = priority;
      if (due_date) update.due_date = due_date;
      if (Object.keys(update).length === 0) return errorResult('No indicaste ningún campo para actualizar.');
      const { error } = await supabase.from('tasks').update(update).eq('id', task_id);
      if (error) return errorResult(error.message);
      return textResult({ updated: true, task_id, ...update });
    }
  );

  // ─── PROYECTOS ───
  server.registerTool(
    'bitcrm_list_projects',
    {
      title: 'Listar proyectos',
      description: 'Lista los proyectos de Bit CRM con su estado y espacio.',
      inputSchema: {
        space_id: z.string().uuid().optional(),
        status: z.enum(['activo', 'pausado', 'completado', 'cancelado']).optional(),
        limit: z.number().int().min(1).max(100).default(30),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ space_id, status, limit }) => {
      let query = supabase.from('projects').select('id, name, status, spaces(name)').order('created_at', { ascending: false }).limit(limit);
      if (space_id) query = query.eq('space_id', space_id);
      if (status) query = query.eq('status', status);
      const { data, error } = await query;
      if (error) return errorResult(error.message);
      return textResult({ count: data.length, projects: data.map((p) => ({ id: p.id, name: p.name, status: p.status, space: p.spaces?.name })) });
    }
  );

  // ─── MÉTRICAS ───
  server.registerTool(
    'bitcrm_get_metrics_summary',
    {
      title: 'Resumen de métricas del CRM',
      description: 'Devuelve el resumen general: tratos abiertos, ganados este mes, tareas vencidas, tareas propias pendientes y valor total del pipeline abierto en USD. Con include_catalog=true agrega el catálogo de productos (nombre, tipo, cobro, precio, disponible).',
      inputSchema: {
        include_catalog: z.preprocess((v) => (v === 'false' ? false : v === 'true' ? true : v), z.boolean()).optional()
          .describe('true = incluir el catálogo de productos que aparece en «Producto» de los tratos'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ include_catalog } = {}) => {
      const firstDay = require('../utils/businessDate').startOfMonthInTz();
      const [{ count: openDeals }, { count: wonThisMonth }, { count: overdueTasks }, { data: valueRows }, { data: rates }] = await Promise.all([
        supabase.from('deals').select('*', { count: 'exact', head: true }).eq('status', 'abierto'),
        supabase.from('deals').select('*', { count: 'exact', head: true }).eq('status', 'ganado').gte('closed_at', firstDay),
        supabase.from('tasks').select('*', { count: 'exact', head: true }).lt('due_date', new Date().toISOString()).neq('status', 'completada'),
        fetchAll(supabase.from('deals').select('value, currency').eq('status', 'abierto')),
        supabase.from('exchange_rates').select('*'),
      ]);
      const conv = require('../utils/currency').buildConverter(rates);
      const openPipelineValueUsd = (valueRows || []).reduce((sum, d) => sum + conv.toUsd(d.value, d.currency), 0);
      return textResult({
        open_deals: openDeals || 0,
        won_this_month: wonThisMonth || 0,
        overdue_tasks: overdueTasks || 0,
        open_pipeline_value_usd: Math.round(openPipelineValueUsd),
        ...(include_catalog ? { catalog: await (async () => {
          const { data } = await supabase.from('products').select('name, type, billing_frequency, price, currency, active').order('name');
          return (data || []).map((p) => ({ name: p.name, type: p.type, billing: p.billing_frequency, price: p.price, currency: p.currency, available: p.active !== false }));
        })() } : {}),
      });
    }
  );

  server.registerTool(
    'bitcrm_list_pipelines',
    {
      title: 'Listar embudos y sus etapas',
      description: 'Lista los embudos (pipelines) visibles de Bit CRM con el nombre exacto de sus etapas — útil antes de crear o mover un trato. Hay uno por línea (Bit Proximity, Bit Music, Bit WiFi, Bit Signage, Neomedia, Bit Agents, Bit Ads); el país es de la empresa.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const { data, error } = await supabase.from('pipelines').select('name, position, is_hidden, pipeline_stages(name, position)').order('position', { nullsFirst: false }).order('name');
      if (error) return errorResult(error.message);
      return textResult({
        pipelines: data.filter((p) => !p.is_hidden).map((p) => ({ name: p.name, stages: p.pipeline_stages.sort((a, b) => a.position - b.position).map((s) => s.name) })),
      });
    }
  );

  server.registerTool(
    'bitcrm_reorder_pipelines',
    {
      title: 'Reordenar la lista de embudos',
      description: 'Define el orden en que aparecen los embudos (pipelines) en el selector del CRM.',
      inputSchema: {
        ordered_pipeline_names: z.array(z.string()).min(1).describe('Nombres de los embudos en el orden deseado, de primero a último'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ ordered_pipeline_names }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede reordenar los embudos.');
      const results = [];
      for (let i = 0; i < ordered_pipeline_names.length; i++) {
        const name = ordered_pipeline_names[i];
        const { data, error } = await supabase.from('pipelines').update({ position: i }).ilike('name', name).select('name').maybeSingle();
        if (error) return errorResult(`Falló en "${name}": ${error.message}`);
        if (!data) return errorResult(`No encontré un embudo llamado "${name}". Nada se guardó después de este punto — revisa el nombre y reintenta.`);
        results.push({ name: data.name, position: i });
      }
      return textResult({ reordered: true, order: results });
    }
  );

  // ─── ETAPAS DE PIPELINE ───
  server.registerTool(
    'bitcrm_create_pipeline_stage',
    {
      title: 'Crear una etapa nueva en un embudo',
      description: 'Agrega una etapa nueva a un embudo existente, en la posición indicada (o al final si se omite).',
      inputSchema: {
        pipeline_name: z.string().describe('Nombre exacto o parcial del embudo'),
        stage_name: z.string().min(1).describe('Nombre de la etapa nueva'),
        position: z.number().int().min(0).optional().describe('Posición (0 = primera). Si se omite, se agrega al final.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ pipeline_name, stage_name, position }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede crear etapas del embudo.');
      const { data: pipeline } = await supabase.from('pipelines').select('id, name, pipeline_stages(id, name, position)').ilike('name', pipeline_name).maybeSingle();
      if (!pipeline) return errorResult(`No encontré un embudo llamado "${pipeline_name}".`);
      if (pipeline.pipeline_stages.some((s) => s.name.toLowerCase() === stage_name.toLowerCase())) {
        return errorResult(`El embudo "${pipeline.name}" ya tiene una etapa llamada "${stage_name}".`);
      }
      const stages = [...pipeline.pipeline_stages].sort((a, b) => a.position - b.position);
      const insertPos = position === undefined ? stages.length : Math.min(position, stages.length);

      // Corre las posiciones de las etapas siguientes para abrir espacio
      const toShift = stages.filter((s) => s.position >= insertPos);
      for (const s of toShift) {
        await supabase.from('pipeline_stages').update({ position: s.position + 1 }).eq('id', s.id);
      }

      const { data: created, error } = await supabase
        .from('pipeline_stages')
        .insert({ pipeline_id: pipeline.id, name: stage_name, position: insertPos })
        .select()
        .single();
      if (error) return errorResult(error.message);
      return textResult({ created: true, pipeline: pipeline.name, stage: created.name, position: created.position });
    }
  );

  server.registerTool(
    'bitcrm_rename_pipeline_stage',
    {
      title: 'Renombrar una etapa de un embudo',
      description: 'Cambia el nombre de una etapa existente dentro de un embudo, sin mover los tratos que están en ella.',
      inputSchema: {
        pipeline_name: z.string().describe('Nombre exacto o parcial del embudo'),
        old_stage_name: z.string().describe('Nombre actual de la etapa'),
        new_stage_name: z.string().min(1).describe('Nombre nuevo de la etapa'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ pipeline_name, old_stage_name, new_stage_name }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede renombrar etapas del embudo.');
      const { data: pipeline } = await supabase.from('pipelines').select('id, name, pipeline_stages(id, name)').ilike('name', pipeline_name).maybeSingle();
      if (!pipeline) return errorResult(`No encontré un embudo llamado "${pipeline_name}".`);
      const stage = pipeline.pipeline_stages.find((s) => s.name.toLowerCase() === old_stage_name.toLowerCase());
      if (!stage) return errorResult(`El embudo "${pipeline.name}" no tiene una etapa llamada "${old_stage_name}".`);
      const { error } = await supabase.from('pipeline_stages').update({ name: new_stage_name }).eq('id', stage.id);
      if (error) return errorResult(error.message);
      return textResult({ updated: true, pipeline: pipeline.name, old_name: old_stage_name, new_name: new_stage_name });
    }
  );

  server.registerTool(
    'bitcrm_delete_pipeline_stage',
    {
      title: 'Borrar una etapa de un embudo',
      description: 'Borra una etapa de un embudo. Si tiene tratos, hay que indicar move_deals_to_stage_name para reubicarlos primero — nunca se borran tratos ni se dejan huérfanos.',
      inputSchema: {
        pipeline_name: z.string().describe('Nombre exacto o parcial del embudo'),
        stage_name: z.string().describe('Nombre de la etapa a borrar'),
        move_deals_to_stage_name: z.string().optional().describe('Etapa del mismo embudo a la que se mueven los tratos existentes antes de borrar'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ pipeline_name, stage_name, move_deals_to_stage_name }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede eliminar etapas del embudo.');
      const { data: pipeline } = await supabase.from('pipelines').select('id, name, pipeline_stages(id, name)').ilike('name', pipeline_name).maybeSingle();
      if (!pipeline) return errorResult(`No encontré un embudo llamado "${pipeline_name}".`);
      const stage = pipeline.pipeline_stages.find((s) => s.name.toLowerCase() === stage_name.toLowerCase());
      if (!stage) return errorResult(`El embudo "${pipeline.name}" no tiene una etapa llamada "${stage_name}".`);

      const { count: dealsInStage } = await supabase.from('deals').select('*', { count: 'exact', head: true }).eq('stage_id', stage.id);

      if (dealsInStage > 0) {
        if (!move_deals_to_stage_name) {
          return errorResult(`La etapa "${stage_name}" tiene ${dealsInStage} trato(s). Indica move_deals_to_stage_name para reubicarlos antes de borrar.`);
        }
        const targetStage = pipeline.pipeline_stages.find((s) => s.name.toLowerCase() === move_deals_to_stage_name.toLowerCase());
        if (!targetStage) return errorResult(`El embudo "${pipeline.name}" no tiene una etapa llamada "${move_deals_to_stage_name}".`);
        const { error: moveError } = await supabase.from('deals').update({ stage_id: targetStage.id }).eq('stage_id', stage.id);
        if (moveError) return errorResult(moveError.message);
      }

      const { error } = await supabase.from('pipeline_stages').delete().eq('id', stage.id);
      if (error) return errorResult(error.message);
      return textResult({ deleted: true, pipeline: pipeline.name, stage: stage_name, deals_moved: dealsInStage > 0 ? dealsInStage : 0, moved_to: dealsInStage > 0 ? move_deals_to_stage_name : null });
    }
  );

  // ─── BORRADO ───
  server.registerTool(
    'bitcrm_delete_deal',
    {
      title: 'Borrar un trato',
      description: 'Borra permanentemente un trato de Bit CRM por su ID. Acción irreversible.',
      inputSchema: {
        deal_id: z.string().uuid().describe('ID del trato a borrar'),
        with_form_cleanup: z.preprocess((v) => (v === 'false' ? false : v === 'true' ? true : v), z.boolean()).optional()
          .describe('true = además borra sus respuestas de formulario, campos y notas, y el contacto/empresa si quedan sueltos (pruebas o spam)'),
        move_form_responses_to: z.string().uuid().optional()
          .describe('ID de otro trato: antes de borrar, pasa ahí las respuestas de formulario de este trato (duplicado creado por el formulario)'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ deal_id, with_form_cleanup, move_form_responses_to }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede borrar tratos.');
      if (move_form_responses_to) {
        if (move_form_responses_to === deal_id) return errorResult('El trato destino no puede ser el mismo.');
        const m = await moveFormResponses(deal_id, move_form_responses_to, teamMember.id);
        if (m.error) return errorResult(m.error);
        const { data: src } = await supabase.from('deals').select('title').eq('id', deal_id).maybeSingle();
        await supabase.from('custom_field_values').delete().eq('entity_id', deal_id);
        await supabase.from('notifications').delete().eq('entity_type', 'deal').eq('entity_id', deal_id);
        const { error } = await supabase.from('deals').delete().eq('id', deal_id);
        if (error) return errorResult(`Las respuestas ya están en «${m.target.title}», pero no se pudo borrar el duplicado: ${error.message}`);
        return textResult({ moved_responses: m.moved, to: m.target.title, deleted: src?.title || deal_id });
      }
      if (with_form_cleanup) {
        const r = await cleanupFormDeal(deal_id, true, teamMember.id);
        return r.error ? errorResult(r.error) : textResult(r.result);
      }
      const { data: deal } = await supabase.from('deals').select('id, title').eq('id', deal_id).maybeSingle();
      if (!deal) return errorResult('Trato no encontrado.');
      const { error } = await supabase.from('deals').delete().eq('id', deal_id);
      if (error) return errorResult(error.message);
      return textResult({ deleted: true, deal_id, title: deal.title });
    }
  );

  server.registerTool(
    'bitcrm_delete_form_response_deal',
    {
      title: 'Borrar un trato creado por un formulario (y su contacto/empresa si quedan sueltos)',
      description: 'Para limpiar pruebas o spam de los formularios: borra el trato, sus respuestas de formulario, campos y notas, y además el contacto y la empresa SOLO si no tienen otros tratos, contactos ni facturas. Con confirm=false solo muestra qué borraría.',
      inputSchema: {
        deal_id: z.string().uuid(),
        confirm: z.preprocess((v) => (v === 'false' ? false : v === 'true' ? true : v), z.boolean()).default(false),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ deal_id, confirm }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede borrar.');
      const r = await cleanupFormDeal(deal_id, confirm, teamMember.id);
      return r.error ? errorResult(r.error) : textResult(r.result);
    }
  );

  server.registerTool(
    'bitcrm_bulk_delete_deals_except',
    {
      title: 'Borrar en lote todos los tratos de un embudo excepto los indicados',
      description: 'Borra TODOS los tratos de un embudo, dejando únicamente los IDs indicados en keep_deal_ids. Con confirm=false (default) solo hace un conteo de vista previa, sin borrar nada. Requiere confirm=true para ejecutar el borrado real.',
      inputSchema: {
        pipeline_name: z.string().describe('Nombre exacto o parcial del embudo'),
        keep_deal_ids: z.array(z.string().uuid()).describe('IDs de los tratos que NO se deben borrar'),
        confirm: z.boolean().default(false).describe('Debe ser true para ejecutar el borrado real. false = solo vista previa (conteo, sin borrar).'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    async ({ pipeline_name, keep_deal_ids, confirm }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede borrar tratos en bloque.');
      const { data: pipeline } = await supabase.from('pipelines').select('id, name').ilike('name', pipeline_name).maybeSingle();
      if (!pipeline) return errorResult(`No encontré un embudo llamado "${pipeline_name}".`);

      const { data: toDelete, error: selError } = await supabase
        .from('deals')
        .select('id, title')
        .eq('pipeline_id', pipeline.id)
        .not('id', 'in', `(${keep_deal_ids.join(',')})`);
      if (selError) return errorResult(selError.message);

      if (!confirm) {
        return textResult({
          preview: true,
          pipeline: pipeline.name,
          would_delete_count: toDelete.length,
          would_keep_count: keep_deal_ids.length,
          sample_titles: toDelete.slice(0, 15).map((d) => d.title),
          note: 'Nada fue borrado. Vuelve a llamar con confirm=true para ejecutar.',
        });
      }

      const idsToDelete = toDelete.map((d) => d.id);
      let deletedCount = 0;
      const chunkSize = 200;
      for (let i = 0; i < idsToDelete.length; i += chunkSize) {
        const chunk = idsToDelete.slice(i, i + chunkSize);
        const { error: delError, count } = await supabase.from('deals').delete({ count: 'exact' }).in('id', chunk);
        if (delError) return errorResult(`Se borraron ${deletedCount} antes de fallar: ${delError.message}`);
        deletedCount += count || chunk.length;
      }

      return textResult({ deleted: true, pipeline: pipeline.name, deleted_count: deletedCount, kept_count: keep_deal_ids.length });
    }
  );

  // ─── COBRADO POR PRODUCTO Y PAÍS ───
  server.registerTool(
    'bitcrm_get_revenue_breakdown',
    {
      title: 'Cobrado por producto y país',
      description: 'Devuelve lo realmente cobrado (facturas, no tratos) en USD a la tasa del día, desglosado por producto y por país, con los 3 productos principales de cada país, el porcentaje de lo cobrado que tiene detalle de productos y las descripciones que no se pudieron clasificar. El país es el de la empresa vinculada a la factura o, si no hay, el de la empresa que facturó. Solo admin con acceso a Facturación.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede ver la facturación.');
      if ((teamMember.blocked_pages || []).includes('facturacion')) return errorResult('Tu acceso a Facturación está bloqueado.');
      try {
        return textResult(await require('../utils/revenueBreakdown').loadRevenueBreakdown());
      } catch (err) {
        return errorResult(err.message);
      }
    }
  );

  // ─── FACTURACIÓN ───
  // Lectura de facturas emitidas (Stripe, Alegra, Facturero Móvil y manuales), con montos también en USD
  // a la tasa del día. Mismas reglas que la pantalla Facturación: solo admin y respetando blocked_pages.
  server.registerTool(
    'bitcrm_list_invoices',
    {
      title: 'Listar facturas emitidas',
      description: 'Lista las facturas emitidas de Bit CRM (módulo Facturación) con su estado de cobro, montos en moneda original y en USD a la tasa del día, empresa emisora (source_account), origen (stripe, alegra, facturero_movil o manual), trato y empresa asociados. Filtros: desde/hasta fecha de emisión, estado, empresa emisora, modificadas desde una fecha. Pagina de a 1000. Solo admin con acceso a Facturación.',
      inputSchema: {
        issued_from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha de emisión desde (YYYY-MM-DD, inclusive)'),
        issued_to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe('Fecha de emisión hasta (YYYY-MM-DD, inclusive)'),
        status: z.enum(['pendiente', 'parcial', 'pagada', 'cancelada']).optional().describe('Filtrar por estado de cobro'),
        source_account: z.string().optional().describe('Empresa emisora exacta (ej. "BitProximity LLC", "Bit Colombia SAS")'),
        updated_since: z.string().optional().describe('Solo facturas creadas o modificadas desde este instante (ISO 8601) — para sincronizar en incremental'),
        include_cancelled: z.boolean().default(false).describe('Incluir facturas anuladas sin cobros (por defecto se omiten)'),
        limit: z.number().int().min(1).max(1000).default(1000).describe('Máximo de facturas por página'),
        offset: z.number().int().min(0).default(0).describe('Desde qué posición empezar'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ issued_from, issued_to, status, source_account, updated_since, include_cancelled, limit, offset }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede ver la facturación.');
      if ((teamMember.blocked_pages || []).includes('facturacion')) return errorResult('Tu acceso a Facturación está bloqueado.');
      let query = supabase
        .from('invoices')
        .select('id, invoice_number, issue_date, due_date, client_name, currency, subtotal, tax, total, paid_amount, status, source_account, external_source, deal_id, company_id, updated_at, created_at, deals(title), companies(name)', { count: 'exact' })
        .order('issue_date', { ascending: false })
        .order('id', { ascending: true })
        .range(offset, offset + limit - 1);
      if (issued_from) query = query.gte('issue_date', issued_from);
      if (issued_to) query = query.lte('issue_date', issued_to);
      if (status) query = query.eq('status', status);
      if (source_account) query = query.eq('source_account', source_account);
      if (updated_since) query = query.gte('updated_at', updated_since);
      const [{ data, error, count }, { data: rates }] = await Promise.all([query, supabase.from('exchange_rates').select('*')]);
      if (error) return errorResult(error.message);
      const { buildConverter, round2 } = require('../utils/currency');
      const { todayInTz } = require('../utils/businessDate');
      const conv = buildConverter(rates);
      const today = todayInTz();
      const rows = (data || [])
        .filter((inv) => include_cancelled || status === 'cancelada' || !(inv.status === 'cancelada' && Number(inv.paid_amount || 0) === 0))
        .map((inv) => {
          const total = Number(inv.total || 0);
          const subtotal = Number(inv.subtotal) > 0 ? Number(inv.subtotal) : round2(total - Number(inv.tax || 0));
          const totalUsd = round2(conv.toUsd(total, inv.currency));
          const paidUsd = round2(conv.toUsd(inv.paid_amount, inv.currency));
          const open = inv.status !== 'pagada' && inv.status !== 'cancelada';
          const overdue = !!(open && inv.due_date && inv.due_date < today);
          return {
            id: inv.id, invoice_number: inv.invoice_number, issue_date: inv.issue_date, due_date: inv.due_date,
            client_name: inv.client_name, company: inv.companies?.name || null, deal_id: inv.deal_id, deal: inv.deals?.title || null,
            source_account: inv.source_account || null, external_source: inv.external_source ? String(inv.external_source).split(':')[0] : 'manual',
            currency: inv.currency, subtotal, tax: inv.tax != null ? Number(inv.tax) : null, total, paid_amount: Number(inv.paid_amount || 0),
            subtotal_usd: round2(conv.toUsd(subtotal, inv.currency)), total_usd: totalUsd, paid_usd: paidUsd,
            pending_usd: open ? Math.max(round2(totalUsd - paidUsd), 0) : 0, rate_missing: !conv.hasRate(inv.currency),
            status: inv.status, overdue, updated_at: inv.updated_at, created_at: inv.created_at,
          };
        });
      return textResult({
        count: rows.length, total: count, offset, hasMore: offset + (data || []).length < (count || 0),
        rates_as_of: conv.updatedAt,
        invoices: rows,
      });
    }
  );

  // ─── EQUIPO ───
  server.registerTool(
    'bitcrm_list_team',
    {
      title: 'Listar equipo',
      description: 'Lista las personas del equipo con su rol, si están activas, las secciones bloqueadas puntualmente (blocked_pages) y las cuentas de Google conectadas en su perfil. Solo admin.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede ver el equipo.');
      const [{ data: members, error }, { data: conns }] = await Promise.all([
        supabase.from('team_members').select('*').order('full_name'),
        supabase.from('gmail_connections').select('team_member_id, email'),
      ]);
      if (error) return errorResult(error.message);
      return textResult({
        members: (members || []).map((m) => ({
          id: m.id, full_name: m.full_name, email: m.email, role: m.role, active: m.active,
          blocked_pages: m.blocked_pages || [],
          google_accounts: (conns || []).filter((c) => c.team_member_id === m.id).map((c) => c.email),
        })),
      });
    }
  );

  server.registerTool(
    'bitcrm_invite_team_member',
    {
      title: 'Invitar persona al equipo',
      description: 'Crea el acceso al CRM de una persona y le manda el correo de invitación. Roles: admin, operaciones, outbound, wifi_partner. Solo admin.',
      inputSchema: {
        full_name: z.string(),
        email: z.string().email(),
        role: z.enum(['admin', 'operaciones', 'outbound', 'wifi_partner']),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ full_name, email, role }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede invitar.');
      const { inviteTeamMember } = require('../routes/team');
      const out = await inviteTeamMember({ full_name, email, role });
      if (out.error) return errorResult(out.error);
      return textResult({ invited: true, email_sent: out.email_sent, member: { id: out.member.id, full_name: out.member.full_name, email: out.member.email, role: out.member.role } });
    }
  );

  server.registerTool(
    'bitcrm_update_team_member_access',
    {
      title: 'Cambiar rol, secciones bloqueadas o acceso de una persona',
      description: `Cambia el rol, las secciones bloqueadas puntualmente (blocked_pages) y/o quita o devuelve el acceso (active) de una persona del equipo. Secciones bloqueables: ${BLOCKABLE_PAGES.join(', ')}. blocked_pages reemplaza la lista completa. Solo admin.`,
      inputSchema: {
        team_member_id: z.string().uuid(),
        role: z.enum(['admin', 'operaciones', 'outbound', 'wifi_partner']).optional(),
        blocked_pages: z.array(z.enum(BLOCKABLE_PAGES)).optional(),
        active: z.preprocess((v) => (v === 'false' ? false : v === 'true' ? true : v), z.boolean()).optional().describe('false = quitar acceso (desactiva y bloquea el inicio de sesión, igual que «Quitar acceso» en Equipo); true = reactivar'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ team_member_id, role, blocked_pages, active }) => {
      if (teamMember.role !== 'admin') return errorResult('Solo un admin puede cambiar accesos.');
      if (active === false && team_member_id === teamMember.id) return errorResult('No puedes quitarte el acceso a ti mismo.');
      const update = {};
      if (role) update.role = role;
      if (blocked_pages) update.blocked_pages = blocked_pages;
      if (typeof active === 'boolean') update.active = active;
      if (!Object.keys(update).length) return errorResult('Nada que cambiar.');
      const { data, error } = await supabase.from('team_members').update(update).eq('id', team_member_id).select('*').single();
      if (error) return errorResult(error.message);
      if (typeof active === 'boolean' && data.auth_user_id) {
        // Mismo efecto que el botón de la app: sin acceso = inicio de sesión bloqueado; reactivar lo libera.
        const { error: banErr } = await supabase.auth.admin.updateUserById(data.auth_user_id, { ban_duration: active ? 'none' : '876000h' });
        if (banErr) return errorResult(`Se actualizó el perfil, pero no se pudo ${active ? 'desbloquear' : 'bloquear'} el inicio de sesión: ${banErr.message}`);
      }
      await logAudit('team_member', data.id, 'updated', teamMember.id, { via: 'mcp', ...update });
      return textResult({ updated: true, member: { id: data.id, full_name: data.full_name, role: data.role, active: data.active, blocked_pages: data.blocked_pages || [] } });
    }
  );

  return server;
}

module.exports = { buildServer };
