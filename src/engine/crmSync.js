// Motor de Prospección ⇄ Bit CRM
//  · pushToCrm: crea o reutiliza empresa, contacto (por email, LinkedIn o nombre+empresa) y trato.
//    Lo usa el botón «Pasar al CRM» y la detección de respuestas (quien responde entra solo al CRM).
//  · syncFromCrm: lo que pasa con el trato en el CRM vuelve al lead (ganado → ganado,
//    perdido → descartado, reabierto → reunión). Corre cada 10 min y al abrir un lead.
//  · matchCrmContacts: en la búsqueda, marca a las PERSONAS que ya son contacto del CRM
//    (no solo la empresa).

const supabase = require('../config/supabase');
const { loadCompanyMap, normalizeCompanyName, cleanName } = require('../utils/mergeRecords');
const { logAudit } = require('../utils/audit');

const must = ({ data, error }) => { if (error) throw error; return data; };
const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().trim();
const ACTIVE = ['nuevo', 'en_secuencia'];
const INTERVAL_MS = 10 * 60 * 1000;

function brandShort(brand) { return norm(brand.name).replace(/^bit\s*/, ''); }

// Embudo de la marca: el configurado, o el que se llama como la marca (Bit Music → «Music»).
async function pipelineFor(brand, pipelineId) {
  const { data: pipes } = await supabase.from('pipelines').select('id, name, pipeline_stages(id, name, position)');
  const list = pipes || [];
  const p = list.find((x) => x.id === (pipelineId || brand.pipelineId)) || list.find((x) => norm(x.name).includes(brandShort(brand)));
  if (!p) return null;
  return { ...p, stages: (p.pipeline_stages || []).sort((a, b) => a.position - b.position) };
}

function pickStage(pipeline, { stageId, hint }) {
  const st = pipeline.stages;
  if (stageId) { const s = st.find((x) => x.id === stageId); if (s) return s; }
  if (hint === 'respondio') {
    const s = st.find((x) => /respond|contestad|interesad|contactad|calificad|reuni/.test(norm(x.name)));
    if (s) return s;
  }
  return st[0] || null;
}

// Identificador estable del perfil (las URLs vienen con/sin www, https o barra final).
const slugOf = (u) => (String(u || '').toLowerCase().match(/linkedin\.com\/in\/([a-z0-9\-_%.]+)/) || [])[1] || null;

const realLast = (l) => (l.last_name && !String(l.last_name).includes('*') ? l.last_name : null);

async function findContact(lead, companyId) {
  if (lead.email) {
    const r = must(await supabase.from('contacts').select('id').ilike('email', lead.email).limit(1));
    if (r.length) return r[0].id;
  }
  const slug = slugOf(lead.linkedin_url);
  if (slug) {
    const r = must(await supabase.from('contacts').select('id, linkedin_url').ilike('linkedin_url', `%/in/${slug}%`).limit(5));
    const hit = r.find((c) => slugOf(c.linkedin_url) === slug);
    if (hit) return hit.id;
  }
  if (companyId && lead.first_name) {
    const r = must(await supabase.from('contacts').select('id, last_name').ilike('first_name', lead.first_name).eq('company_id', companyId).limit(5));
    const last = realLast(lead);
    const hit = r.find((c) => !last || !c.last_name || norm(c.last_name) === norm(last)) || null;
    if (hit) return hit.id;
  }
  return null;
}

async function pushToCrm({ lead, brand, teamMemberId, pipelineId, stageId, stageHint, createDeal = true, value, currency }) {
  const out = { companyId: lead.crm_company_id, contactId: lead.crm_contact_id, dealId: lead.crm_deal_id, created: [] };

  if (!out.companyId && lead.company_name) {
    const map = await loadCompanyMap();
    out.companyId = map.get(normalizeCompanyName(lead.company_name)) || null;
    if (!out.companyId) {
      const co = must(await supabase.from('companies').insert({ name: cleanName(lead.company_name), country: lead.country || null, industry: lead.industry || null, phone: lead.first_name ? null : lead.phone || null, owner_id: teamMemberId }).select('id').single());
      out.companyId = co.id; out.created.push('empresa');
      await logAudit('company', co.id, 'created', teamMemberId, { via: 'motor_prospeccion' });
    }
  }
  if (!out.contactId && lead.first_name) {
    out.contactId = await findContact(lead, out.companyId);
    if (!out.contactId) {
      const c = must(await supabase.from('contacts').insert({
        first_name: cleanName(lead.first_name), last_name: realLast(lead) ? cleanName(realLast(lead)) : null,
        email: lead.email || null, phone: lead.phone || null, position: lead.title || null, country: lead.country || null,
        linkedin_url: lead.linkedin_url || null, company_id: out.companyId, owner_id: teamMemberId, enrichment_source: lead.source,
      }).select('id').single());
      out.contactId = c.id; out.created.push('contacto');
      await logAudit('contact', c.id, 'created', teamMemberId, { via: 'motor_prospeccion' });
    }
  }
  if (!out.dealId && createDeal) {
    const p = await pipelineFor(brand, pipelineId);
    if (p) {
      const stage = pickStage(p, { stageId: stageId || brand.stageId, hint: stageHint });
      if (stage) {
        const d = must(await supabase.from('deals').insert({
          title: `${lead.company_name || [lead.first_name, lead.last_name].filter(Boolean).join(' ')} | ${brand.name}`.slice(0, 200),
          value: Number(value) || 0, currency: currency || 'USD', status: 'abierto',
          pipeline_id: p.id, stage_id: stage.id, contact_id: out.contactId || null, company_id: out.companyId || null, owner_id: teamMemberId,
        }).select('id').single());
        out.dealId = d.id; out.created.push('trato'); out.stage = stage.name; out.pipeline = p.name;
        await logAudit('deal', d.id, 'created', teamMemberId, { via: 'motor_prospeccion', brand: brand.id });
      }
    } else {
      out.noPipeline = true;
    }
  }
  const patch = { crm_company_id: out.companyId, crm_contact_id: out.contactId, crm_deal_id: out.dealId, updated_at: new Date().toISOString() };
  if (out.dealId && ACTIVE.includes(lead.status)) patch.status = 'reunion';
  out.lead = must(await supabase.from('engine_leads').update(patch).eq('id', lead.id).select('*').single());
  await supabase.from('engine_touches').insert({ lead_id: lead.id, channel: 'nota', kind: 'note', body: `Pasado al CRM (${out.created.join(', ') || 'ya existía'}${out.stage ? ` · etapa «${out.stage}»` : ''})`, team_member_id: teamMemberId });
  return out;
}

// Estado del trato del CRM → estado del lead
function statusFromDeal(deal, leadStatus) {
  if (deal.status === 'ganado') return 'ganado';
  if (deal.status === 'perdido') return 'descartado';
  if (['ganado', 'descartado', 'nuevo', 'en_secuencia'].includes(leadStatus)) return 'reunion'; // trato abierto (o reabierto)
  return leadStatus; // respondio / reunion se respetan mientras el trato siga abierto
}

async function syncFromCrm({ leadIds } = {}) {
  let q = supabase.from('engine_leads').select('id, status, crm_deal_id, next_touch_at').not('crm_deal_id', 'is', null).limit(5000);
  if (leadIds) q = q.in('id', leadIds);
  const leads = must(await q);
  if (!leads.length) return { checked: 0, changed: 0 };
  const deals = must(await supabase.from('deals').select('id, status, stage_id, pipeline_id').in('id', [...new Set(leads.map((l) => l.crm_deal_id))]));
  const byId = new Map(deals.map((d) => [d.id, d]));
  let changed = 0;
  const now = new Date().toISOString();
  for (const l of leads) {
    const d = byId.get(l.crm_deal_id);
    if (!d) {
      // El trato se borró en el CRM: el lead se suelta del trato y queda como estaba.
      await supabase.from('engine_leads').update({ crm_deal_id: null, updated_at: now }).eq('id', l.id);
      await supabase.from('engine_touches').insert({ lead_id: l.id, channel: 'nota', kind: 'note', body: 'El trato se eliminó en el CRM' });
      changed++;
      continue;
    }
    const next = statusFromDeal(d, l.status);
    if (next !== l.status) {
      await supabase.from('engine_leads').update({ status: next, next_touch_at: ACTIVE.includes(next) ? l.next_touch_at : null, updated_at: now }).eq('id', l.id);
      const label = d.status === 'ganado' ? 'ganado' : d.status === 'perdido' ? 'perdido' : 'reabierto';
      await supabase.from('engine_touches').insert({ lead_id: l.id, channel: 'nota', kind: 'note', body: `CRM: trato ${label} → lead «${next}»` });
      changed++;
    }
  }
  return { checked: leads.length, changed };
}

// Trato del CRM en vivo para la ficha del lead
async function dealInfo(dealId) {
  if (!dealId) return null;
  const { data } = await supabase.from('deals').select('id, status, value, currency, pipeline_id, stage_id, pipelines(name), pipeline_stages(name)').eq('id', dealId).maybeSingle();
  if (!data) return null;
  return { id: data.id, status: data.status, value: data.value, currency: data.currency, pipeline: data.pipelines?.name || null, stage: data.pipeline_stages?.name || null };
}

// Personas de la búsqueda que ya son contacto del CRM (LinkedIn, o nombre + inicial del apellido en la misma empresa)
async function matchCrmContacts(candidates) {
  const people = candidates.filter((c) => c.first_name);
  if (!people.length) return;
  const slugs = [...new Set(people.map((c) => slugOf(c.linkedin_url)).filter(Boolean))].slice(0, 60);
  const companyIds = [...new Set(people.map((c) => c.crm_company_id).filter(Boolean))];
  const [byUrl, byCompany] = await Promise.all([
    slugs.length ? supabase.from('contacts').select('id, linkedin_url').or(slugs.map((sl) => `linkedin_url.ilike.%/in/${sl}%`).join(',')).limit(500) : { data: [] },
    companyIds.length ? supabase.from('contacts').select('id, first_name, last_name, company_id').in('company_id', companyIds.slice(0, 200)).limit(5000) : { data: [] },
  ]);
  const urlMap = new Map((byUrl.data || []).filter((c) => slugOf(c.linkedin_url)).map((c) => [slugOf(c.linkedin_url), c.id]));
  for (const c of people) {
    let id = slugOf(c.linkedin_url) ? urlMap.get(slugOf(c.linkedin_url)) || null : null;
    if (!id && c.crm_company_id) {
      const ln = norm(c.last_name);
      const hit = (byCompany.data || []).find((x) => x.company_id === c.crm_company_id && norm(x.first_name).split(' ')[0] === norm(c.first_name).split(' ')[0]
        && (!ln || !x.last_name || norm(x.last_name)[0] === ln[0]));
      id = hit?.id || null;
    }
    c.crm_contact_id = id || null;
  }
}

function startEngineCrmSyncScheduler() {
  const run = () => syncFromCrm().then((r) => { if (r.changed) console.log(`[engine-crm] ${r.changed} leads actualizados desde el CRM`); }).catch((e) => console.error('[engine-crm] falló:', e.message));
  setTimeout(run, 150_000);
  setInterval(run, INTERVAL_MS);
  console.log('[engine-crm] activo — sincroniza tratos del CRM con el motor cada 10 min');
}

module.exports = { pushToCrm, syncFromCrm, dealInfo, matchCrmContacts, statusFromDeal, pipelineFor, startEngineCrmSyncScheduler };
