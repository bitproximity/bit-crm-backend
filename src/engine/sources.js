// Motor de Prospección — fuentes de prospectos.
//  · Apollo  : personas por cargo/país/industria/dominio (vista previa sin email; no gasta créditos al buscar).
//  · Lusha   : personas por departamento/país/empresa/dominio (cobra créditos por resultado).
//  · Places  : negocios de Google Maps por categoría + ciudad (teléfono, web, rating). Requiere GOOGLE_PLACES_API_KEY.
//  · LinkedIn: no se raspa. Las URLs de LinkedIn llegan desde Apollo/Lusha.
// Todo resultado se normaliza al mismo formato «candidato».

const { apolloErrorMessage, lushaErrorMessage } = require('../routes/prospectingNative');

class SourceError extends Error {
  constructor(message, status = 400) { super(message); this.status = status; }
}

const PAGE_SIZE = 25;
const splitList = (s) => (Array.isArray(s) ? s : String(s || '').split(',')).map((x) => String(x).trim()).filter(Boolean);
const cleanRanges = (arr) => (Array.isArray(arr) ? arr : []).map(String).filter((r) => /^\d+,\d+$/.test(r)).slice(0, 8);

function domainOf(url) {
  if (!url) return null;
  try {
    const u = new URL(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    return u.hostname.replace(/^www\./i, '').toLowerCase() || null;
  } catch { return null; }
}

// Apollo indexa la industria de la empresa en etiquetas (mayormente en inglés). q_keywords busca
// en nombre/cargo/empresa y con "restaurantes" devolvía 0; las etiquetas de organización sí filtran
// por industria. Se manda el término tal cual + su equivalente en inglés.
const INDUSTRY_EN = {
  restaurantes: ['restaurants', 'food & beverages'], restaurante: ['restaurants', 'food & beverages'],
  cafeterias: ['cafe', 'coffee'], cafeteria: ['cafe', 'coffee'], cafes: ['cafe', 'coffee'],
  retail: ['retail'], tiendas: ['retail'], comercio: ['retail'],
  hoteles: ['hospitality', 'hotels'], hotel: ['hospitality', 'hotels'], hoteleria: ['hospitality'],
  gimnasios: ['fitness', 'gyms', 'health, wellness & fitness'], gimnasio: ['fitness', 'gyms'],
  supermercados: ['supermarkets', 'grocery'], supermercado: ['supermarkets', 'grocery'],
  farmacias: ['pharmacy'], 'centros comerciales': ['shopping centers', 'shopping malls'],
  bancos: ['banking'], clinicas: ['hospital & health care'], universidades: ['higher education'],
  colegios: ['education'], inmobiliarias: ['real estate'], concesionarios: ['automotive'],
};
function industryTags(keywords) {
  const out = new Set();
  for (const raw of splitList(keywords)) {
    const k = raw.trim().toLowerCase();
    if (!k) continue;
    out.add(k);
    const norm = k.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
    (INDUSTRY_EN[norm] || []).forEach((t) => out.add(t));
  }
  return [...out].slice(0, 20);
}

// Quita los que tienen en el cargo alguna palabra excluida (veterinario, aeroportuario, practicante…).
function dropExcluded(list, exclude) {
  const n = (x) => String(x || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const ex = (exclude || []).map(n).filter(Boolean);
  if (!ex.length) return list;
  return list.filter((c) => !ex.some((w) => n(c.title).includes(w)));
}

// Saldo de créditos de Lusha (5 consultas por minuto como máximo → se cachea 60 s).
let lushaUsageCache = { at: 0, data: null };
async function lushaUsage() {
  const key = process.env.LUSHA_API_KEY;
  if (!key) return null;
  if (lushaUsageCache.data && Date.now() - lushaUsageCache.at < 60000) return lushaUsageCache.data;
  const res = await fetch('https://api.lusha.com/v3/account/usage', { headers: { api_key: key } });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) return lushaUsageCache.data;
  const price = (k) => json.pricing?.[k] || null;
  const data = {
    total: json.credits?.total ?? null, used: json.credits?.used ?? null, remaining: json.credits?.remaining ?? null,
    perResult: price('api_search') ? price('api_search').credits / (price('api_search').perQuantity || 1) : 1,
    email: price('email'), phone: price('phone'),
  };
  lushaUsageCache = { at: Date.now(), data };
  return data;
}

// ── Apollo ──────────────────────────────────────────────────────────────────
async function apollo({ titles, country, keywords, domains, sizes, exactTitles, excludeTitles, page = 1 }) {
  const key = process.env.APOLLO_API_KEY;
  if (!key) throw new SourceError('Apollo no está configurado (falta APOLLO_API_KEY en Railway).');
  const t = splitList(titles);
  const d = splitList(domains).map(domainOf).filter(Boolean);
  if (!t.length && !d.length) throw new SourceError('Indica al menos un cargo o un dominio de empresa.');
  const body = { per_page: PAGE_SIZE, page };
  if (t.length) body.person_titles = t;
  if (t.length && exactTitles) body.include_similar_titles = false;
  const ex = splitList(excludeTitles);
  if (ex.length) body.person_not_titles = ex.slice(0, 30);
  if (country) body.person_locations = [country];
  const tags = industryTags(keywords);
  if (tags.length) body.q_organization_keyword_tags = tags;
  if (d.length) body.q_organization_domains_list = d.slice(0, 50);
  const ranges = cleanRanges(sizes);
  if (ranges.length) body.organization_num_employees_ranges = ranges;

  const res = await fetch('https://api.apollo.io/api/v1/mixed_people/api_search', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'x-api-key': key },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new SourceError(apolloErrorMessage(res.status, json), res.status === 429 ? 429 : 400);

  const candidates = (json.people || []).map((p) => ({
    source: 'apollo',
    source_key: `apollo:${p.id}`,
    first_name: p.first_name || '',
    last_name: p.last_name || p.last_name_obfuscated || '',
    title: p.title || '',
    company_name: p.organization?.name || p.organization_name || '',
    company_domain: domainOf(p.organization?.website_url || p.organization?.primary_domain) || null,
    website: p.organization?.website_url || null,
    industry: p.organization?.industry || null,
    city: p.city || null,
    country: p.country || country || null,
    linkedin_url: p.linkedin_url || null,
    email: null,
    phone: null,
    has_email: p.has_email === true || /verified|likely/i.test(String(p.email_status || '')),
    has_phone: /yes|maybe/i.test(String(p.has_direct_phone || '')),
    can_reveal: true,
  }));
  const pg = json.pagination || {};
  const kept = dropExcluded(candidates, ex);
  return { candidates: kept, hidden: candidates.length - kept.length, total: pg.total_entries ?? null, hasMore: pg.total_pages != null ? page < pg.total_pages : candidates.length >= PAGE_SIZE };
}

// ── Lusha (API V3) ──────────────────────────────────────────────────────────
async function lusha({ departments, country, companies, domains, sizes, excludeTitles, size, page = 1 }) {
  const per = [10, 25, 50].includes(Number(size)) ? Number(size) : PAGE_SIZE;
  const key = process.env.LUSHA_API_KEY;
  if (!key) throw new SourceError('Lusha no está configurado (falta LUSHA_API_KEY en Railway).');
  const deps = splitList(departments);
  const d = splitList(domains).map(domainOf).filter(Boolean);
  const names = splitList(companies);
  if (!deps.length && !d.length && !names.length) throw new SourceError('Indica un departamento, una empresa o un dominio.');
  const include = {};
  if (deps.length) include.departments = deps;
  if (country) include.locations = [{ country }];
  const filters = { contacts: { include } };
  const lushaSizes = cleanRanges(sizes).map((r) => { const [min, max] = r.split(',').map(Number); return { min, max }; });
  if (names.length || d.length || lushaSizes.length) {
    filters.companies = { include: {} };
    if (names.length) filters.companies.include.names = names;
    if (d.length) filters.companies.include.domains = d;
    if (lushaSizes.length) filters.companies.include.sizes = lushaSizes;
  }
  const res = await fetch('https://api.lusha.com/v3/contacts/prospecting', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', api_key: key },
    body: JSON.stringify({ pagination: { page: page - 1, size: per }, filters, options: { includePartialProfiles: true } }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new SourceError(lushaErrorMessage(res.status, json), res.status === 429 ? 429 : 400);
  const rows = Array.isArray(json.results) ? json.results : [];
  const candidates = rows.filter((c) => c && c.id && !c.error).map((c) => ({
    source: 'lusha',
    source_key: `lusha:${c.id}`,
    first_name: c.firstName || '',
    last_name: c.lastName || '',
    title: (typeof c.jobTitle === 'string' ? c.jobTitle : c.jobTitle?.title) || '',
    company_name: c.company?.name || '',
    company_domain: domainOf(c.company?.domain) || null,
    website: c.company?.domain ? `https://${domainOf(c.company.domain)}` : null,
    industry: c.company?.industry || null,
    city: c.location?.city || null,
    country: c.location?.country || country || null,
    linkedin_url: c.socialLinks?.linkedin || null,
    email: null,
    phone: null,
    can_reveal: true,
  }));
  const total = Number.isFinite(json.pagination?.total) ? json.pagination.total : null;
  lushaUsageCache.at = 0; // la búsqueda gastó créditos: el saldo cacheado ya no vale
  const kept = dropExcluded(candidates, splitList(excludeTitles));
  const creditsCharged = Number.isFinite(json.billing?.creditsCharged) ? json.billing.creditsCharged : null;
  return { candidates: kept, hidden: candidates.length - kept.length, total, creditsCharged, hasMore: total != null ? page * per < total : rows.length >= per };
}

// ── Google Places (API New, Text Search) ────────────────────────────────────
const PLACES_FIELDS = [
  'places.id', 'places.displayName', 'places.formattedAddress', 'places.addressComponents',
  'places.nationalPhoneNumber', 'places.internationalPhoneNumber', 'places.websiteUri',
  'places.rating', 'places.userRatingCount', 'places.primaryTypeDisplayName', 'places.googleMapsUri',
  'places.businessStatus', 'nextPageToken',
].join(',');

function addressPart(components, type) {
  const c = (components || []).find((x) => (x.types || []).includes(type));
  return c ? c.longText || c.shortText || null : null;
}

async function places({ query, city, country, pageToken, minRating, minReviews }) {
  const key = process.env.GOOGLE_PLACES_API_KEY;
  if (!key) throw new SourceError('Google Maps no está configurado: falta GOOGLE_PLACES_API_KEY en Railway (Google Cloud → APIs → Places API (New) → Credenciales).');
  const q = String(query || '').trim();
  if (!q) throw new SourceError('Escribe qué tipo de negocio buscas (ej. «restaurantes»).');
  const where = [city, country].map((s) => String(s || '').trim()).filter(Boolean).join(', ');
  const body = { textQuery: where ? `${q} en ${where}` : q, languageCode: 'es', pageSize: 20 };
  if (pageToken) body.pageToken = String(pageToken);
  if (minRating) body.minRating = Math.min(5, Math.max(0, Number(minRating) || 0));

  const res = await fetch('https://places.googleapis.com/v1/places:searchText', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Goog-Api-Key': key, 'X-Goog-FieldMask': PLACES_FIELDS },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const msg = json?.error?.message || `Google respondió ${res.status}`;
    const hint = res.status === 403 ? ' — activa «Places API (New)» en tu proyecto de Google Cloud y revisa las restricciones de la clave.' : '';
    throw new SourceError(`Google Maps: ${msg}${hint}`, res.status === 429 ? 429 : 400);
  }
  let rows = (json.places || []).filter((p) => p.businessStatus !== 'CLOSED_PERMANENTLY');
  if (minReviews) rows = rows.filter((p) => (p.userRatingCount || 0) >= Number(minReviews));
  const candidates = rows.map((p) => ({
    source: 'places',
    source_key: `places:${p.id}`,
    first_name: '',
    last_name: '',
    title: '',
    company_name: p.displayName?.text || '',
    company_domain: domainOf(p.websiteUri),
    website: p.websiteUri || null,
    industry: p.primaryTypeDisplayName?.text || q,
    city: addressPart(p.addressComponents, 'locality') || addressPart(p.addressComponents, 'administrative_area_level_2') || city || null,
    country: addressPart(p.addressComponents, 'country') || country || null,
    address: p.formattedAddress || null,
    phone: p.internationalPhoneNumber || p.nationalPhoneNumber || null,
    rating: p.rating ?? null,
    reviews: p.userRatingCount ?? null,
    maps_url: p.googleMapsUri || null,
    linkedin_url: null,
    email: null,
    can_reveal: false,
  }));
  return { candidates, total: null, hasMore: !!json.nextPageToken, nextPageToken: json.nextPageToken || null };
}

// ── Revelar email/teléfono de una persona (gasta créditos) ──────────────────
// webhookUrl: si viene, Apollo busca además el teléfono móvil y lo manda después a esa URL
// (8 créditos si lo encuentra). Ver src/routes/engineHooks.js.
async function revealApollo(lead, { webhookUrl } = {}) {
  const key = process.env.APOLLO_API_KEY;
  if (!key) throw new SourceError('Falta APOLLO_API_KEY en Railway.');
  const params = new URLSearchParams({ reveal_personal_emails: 'false' });
  if (webhookUrl) { params.set('reveal_phone_number', 'true'); params.set('webhook_url', webhookUrl); }
  const id = String(lead.source_key || '').startsWith('apollo:') ? lead.source_key.slice(7) : null;
  if (id) params.set('id', id);
  else {
    if (lead.first_name) params.set('first_name', lead.first_name);
    if (lead.last_name && !lead.last_name.includes('*')) params.set('last_name', lead.last_name);
    if (lead.company_domain) params.set('domain', lead.company_domain);
    else if (lead.company_name) params.set('organization_name', lead.company_name);
  }
  const res = await fetch(`https://api.apollo.io/api/v1/people/match?${params}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-cache', 'x-api-key': key },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new SourceError(apolloErrorMessage(res.status, data));
  const p = data.person;
  if (!p) throw new SourceError('Apollo no encontró a esta persona.', 404);
  return {
    email: p.email && !/email_not_unlocked|domain\.com$/i.test(p.email) ? p.email : null,
    phone: p.phone_numbers?.[0]?.sanitized_number || null,
    phone_pending: !!webhookUrl,
    last_name: p.last_name || null,
    linkedin_url: p.linkedin_url || null,
    title: p.title || null,
  };
}

async function revealLusha(lead) {
  const key = process.env.LUSHA_API_KEY;
  if (!key) throw new SourceError('Falta LUSHA_API_KEY en Railway.');
  const contact = { firstName: lead.first_name || undefined, lastName: (lead.last_name || '').includes('*') ? undefined : lead.last_name || undefined };
  if (lead.company_domain) contact.companyDomain = lead.company_domain;
  else contact.companyName = lead.company_name || undefined;
  if (lead.linkedin_url) contact.linkedinUrl = lead.linkedin_url;
  const res = await fetch('https://api.lusha.com/v3/contacts/search-and-enrich', {
    method: 'POST', headers: { 'Content-Type': 'application/json', api_key: key },
    body: JSON.stringify({ contacts: [contact], reveal: ['emails', 'phones'] }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new SourceError(lushaErrorMessage(res.status, data));
  const r = data.results?.[0];
  if (!r || r.error) throw new SourceError(r?.error?.message || 'Lusha no encontró a esta persona.', 404);
  return {
    email: r.emails?.[0]?.email || null,
    phone: r.phones?.[0]?.number || null,
    last_name: r.lastName || null,
    linkedin_url: r.socialLinks?.linkedin || null,
    title: (typeof r.jobTitle === 'string' ? r.jobTitle : r.jobTitle?.title) || null,
  };
}

function sourcesStatus() {
  return {
    apollo: !!process.env.APOLLO_API_KEY,
    lusha: !!process.env.LUSHA_API_KEY,
    places: !!process.env.GOOGLE_PLACES_API_KEY,
    ai: !!process.env.ANTHROPIC_API_KEY,
  };
}

module.exports = {
  industryTags, dropExcluded, lushaUsage, apollo, lusha, places, revealApollo, revealLusha, sourcesStatus, domainOf, SourceError, PAGE_SIZE };
