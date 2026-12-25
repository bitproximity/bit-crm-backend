// Motor de Prospección — puntaje de encaje 0-100 con motivos visibles en la UI.
// Antes casi todo salía 25 (en la búsqueda no hay email/teléfono/industria). Ahora pesa lo que sí
// se sabe al buscar: qué tan bien calza el cargo con lo buscado, la seniority, la industria (la
// búsqueda ya filtró por ella), las señales de contacto que da la fuente y si la empresa ya está
// en el CRM (otro la está trabajando: baja prioridad para prospectar en frío).

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const words = (s) => norm(s).split(/[^a-z0-9]+/).filter(Boolean);

const ROLE = new Set(['gerente', 'manager', 'director', 'directora', 'head', 'jefe', 'jefa', 'lider', 'coordinador', 'coordinadora', 'vp', 'vice', 'president', 'presidente', 'chief', 'ceo', 'coo', 'cmo', 'cto', 'cio', 'owner', 'dueno', 'founder', 'fundador', 'socio', 'partner', 'general', 'gerencia', 'responsable', 'encargado', 'senior', 'sr', 'regional', 'nacional', 'country']);
const STOP = new Set(['de', 'del', 'la', 'el', 'y', 'e', 'en', 'of', 'and', 'the', 'para', 'a', 'los', 'las', '&']);
// Equivalencias ES↔EN para que «Gerente de Marketing» calce con «Marketing Manager».
const SYN = {
  marketing: ['marketing', 'mercadeo', 'mercadotecnia', 'brand', 'marca', 'marcas'],
  mercadeo: ['marketing', 'mercadeo'],
  operaciones: ['operaciones', 'operations', 'ops', 'operacion'],
  operations: ['operaciones', 'operations'],
  experiencia: ['experiencia', 'experience', 'cx', 'cliente', 'customer'],
  ti: ['ti', 'it', 'tecnologia', 'technology', 'sistemas', 'systems', 'informatica'],
  it: ['ti', 'it', 'tecnologia', 'technology', 'sistemas'],
  tecnologia: ['ti', 'it', 'tecnologia', 'technology', 'sistemas'],
  sistemas: ['ti', 'it', 'tecnologia', 'sistemas'],
  comercial: ['comercial', 'commercial', 'ventas', 'sales', 'business'],
  ventas: ['comercial', 'ventas', 'sales'],
  sales: ['comercial', 'ventas', 'sales'],
  digital: ['digital', 'ecommerce', 'online'],
  compras: ['compras', 'procurement', 'purchasing'],
  administracion: ['administracion', 'administrativo', 'admin', 'finance', 'finanzas'],
  mantenimiento: ['mantenimiento', 'maintenance', 'facilities'],
  innovacion: ['innovacion', 'innovation', 'transformacion'],
  servicio: ['servicio', 'service'],
};
const expand = (w) => SYN[w] || [w];
const topical = (t) => words(t).filter((w) => !ROLE.has(w) && !STOP.has(w) && w.length > 1);

function titleFit(title, targets) {
  const tw = new Set(words(title));
  if (!tw.size) return { pts: 0, why: null };
  let best = 0;
  for (const target of targets) {
    const topics = topical(target);
    if (!topics.length) continue;
    const hit = topics.filter((w) => expand(w).some((x) => tw.has(x))).length;
    best = Math.max(best, hit / topics.length);
  }
  if (best >= 0.99) return { pts: 35, why: 'cargo exacto' };
  if (best >= 0.5) return { pts: 22, why: 'cargo parecido' };
  if ([...tw].some((w) => ROLE.has(w))) return { pts: 8, why: 'decisor de otra área' };
  return { pts: 0, why: 'cargo no relacionado' };
}

function seniority(title) {
  const t = norm(title);
  // «Asistente del CEO», «Executive Support to CEO»: menciona al jefe, no lo es.
  if (/\b(asistente|assistant|asist|secretari[oa]|support to|soporte (a|al|de)|apoyo (a|al)|executive support|ejecutiva de apoyo|practicante|intern|pasante|trainee)\b/.test(t)) return { pts: 0, why: 'apoyo, no decide' };
  if (/\b(ceo|coo|cmo|cto|cio|chief|presidente|president|owner|dueno|duena|founder|fundador|socio|gerente general|general manager|country manager|vp|vice ?president)\b/.test(t)) return { pts: 15, why: 'alta dirección' };
  if (/\b(director|directora|gerente|manager|head)\b/.test(t)) return { pts: 12, why: 'gerencia' };
  if (/\b(jefe|jefa|lider|coordinador|coordinadora|supervisor|supervisora|encargado|responsable)\b/.test(t)) return { pts: 6, why: 'mando medio' };
  return { pts: 0, why: null };
}

function industryFit(lead, brand, ctx) {
  const hay = norm(`${lead.industry || ''} ${lead.company_name || ''}`);
  const terms = [...(brand.industries || []), ...String(ctx.keywords || '').split(',')].map(norm).filter(Boolean);
  const stem = (w) => (w.length > 5 ? w.slice(0, -2) : w);
  if (hay && terms.some((i) => i.split(/\s+/).some((w) => w.length > 3 && hay.includes(stem(w))))) return { pts: 20, why: 'industria objetivo' };
  if (String(ctx.keywords || '').trim()) return { pts: 14, why: 'filtrado por industria' };
  return { pts: 0, why: null };
}

function reach(lead) {
  let pts = 0;
  const why = [];
  if (lead.email) { pts += 10; why.push('email'); } else if (lead.has_email) { pts += 6; why.push('email disponible'); }
  if (lead.phone) { pts += 7; why.push('teléfono'); } else if (lead.has_phone) { pts += 3; why.push('teléfono posible'); }
  if (lead.linkedin_url) { pts += 5; why.push('LinkedIn'); }
  return { pts: Math.min(20, pts), why: why.length ? why.join(' + ') : null };
}

// ctx: { titles, keywords } de la búsqueda; crm: la empresa ya está en el CRM
function scoreDetail(lead, brand, ctx = {}) {
  const targets = [...String(ctx.titles || '').split(','), ...(brand.titles || [])].map((s) => s.trim()).filter(Boolean);
  const reasons = [];
  let s = 0;
  const isPerson = !!lead.first_name;
  if (isPerson) {
    const t = titleFit(lead.title, targets); s += t.pts; if (t.why) reasons.push(`${t.why} +${t.pts}`);
    const sen = seniority(lead.title); s += sen.pts; if (sen.why) reasons.push(`${sen.why} +${sen.pts}`);
  } else {
    // Negocio de Google Maps: no hay cargo; el teléfono directo y la reputación pesan más.
    s += 20; reasons.push('negocio directo +20');
    if (Number(lead.rating) >= 4) { s += 8; reasons.push('buena reputación +8'); }
    if (Number(lead.reviews) >= 200) { s += 7; reasons.push('mucho tráfico +7'); }
  }
  const ind = industryFit(lead, brand, ctx); s += ind.pts; if (ind.why) reasons.push(`${ind.why} +${ind.pts}`);
  const r = reach(lead); s += r.pts; if (r.why) reasons.push(`${r.why} +${r.pts}`);
  if (lead.crm_contact_id) { s -= 25; reasons.push('contacto ya en el CRM −25'); }
  else if (lead.crm_company_id || ctx.inCrm) { s -= 15; reasons.push('empresa ya en el CRM −15'); }
  return { score: Math.max(0, Math.min(100, Math.round(s))), reasons };
}

const scoreLead = (lead, brand, ctx) => scoreDetail(lead, brand, ctx).score;

module.exports = { scoreLead, scoreDetail, titleFit, norm };
