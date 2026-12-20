// Lo COBRADO (facturas, no tratos) por producto y por país, en USD.
// Producto: del detalle de cada factura (línea → producto del catálogo o palabra clave). El cobro de
// la factura se reparte entre sus líneas según el peso de cada una.
// País: el de la empresa vinculada; si la factura no está vinculada, el de la empresa que facturó.
const ACCOUNT_COUNTRY = {
  'Diana Sánchez': 'Ecuador',
  'Mario Ramos': 'Ecuador',
  'Mario Colombia': 'Colombia',
  'Bit Colombia SAS': 'Colombia',
  'Bit Paraguay EAS': 'Paraguay',
  'Bithub SRL': 'República Dominicana',
  'Bit México': 'México',
  'BitProximity LLC': 'Internacional (Stripe / LLC)',
};

const norm = (s) => String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

// Un mismo producto aparece con varios nombres (catálogo, Alegra, Stripe): se agrupan.
function canonicalProduct(name) {
  const t = norm(name);
  if (/prospec|reuniones|citas|appointment/.test(t)) return 'Bit Prospect';
  if (/neomedia|cartel/.test(t)) return 'Cartelería Digital (Neomedia)';
  if (/wi-?fi|portal cautivo|hotspot/.test(t)) return 'Bit WiFi';
  if (/music|musica|radio/.test(t)) return 'Bit Music';
  if (/signage/.test(t)) return 'Bit Signage';
  return name;
}

function productFromText(text, catalogNames) {
  const t = norm(text);
  if (!t) return null;
  const hit = catalogNames.find((n) => n.key && t.includes(n.key));
  if (hit) return canonicalProduct(hit.name);
  if (/reembolsos? de gastos?/.test(t)) return 'Reembolsos de gastos';
  if (/whatsapp/.test(t)) return 'WhatsApp Marketing';
  if (/licencia light|\bnac\b|pbx cloud|mensajes ca\b/.test(t)) return 'WhatsApp';
  if (/e-?mail|mailing/.test(t)) return 'Email Marketing';
  if (/wi-?fi|wi fi|hotspot|internet/.test(t)) return 'Bit WiFi';
  if (/music|musica|radio|audio/.test(t)) return 'Bit Music';
  if (/signage|cartel|pantalla|screen/.test(t)) return 'Bit Signage';
  if (/prospec|reunion|citas|appointment|lead/.test(t)) return 'Bit Prospect';
  if (/router|equipo|access point|hardware|antena|grandstream|\bgwn\s?\d|adaptador|\bpoe\b|^envio\b/.test(t)) return 'Equipos (hardware)';
  if (/meetings? hunters?/.test(t)) return 'Bit Prospect';
  if (/modelo ia|bot pre|conversaciones ia|agente/.test(t)) return 'Bit Agents';
  if (/comision|servicios? profesional|consultor|asesor|fotograf/.test(t)) return 'Comisiones y servicios profesionales';
  return null;
}

function buildRevenueBreakdown({ invoices, lines, products, companiesById, converter }) {
  const catalogNames = (products || [])
    .map((p) => ({ name: p.name, key: norm(p.name) }))
    .filter((p) => p.key.length >= 4)
    .sort((a, b) => b.key.length - a.key.length);
  const productById = new Map((products || []).map((p) => [p.id, p.name]));
  const linesByInvoice = new Map();
  for (const l of lines || []) {
    if (!linesByInvoice.has(l.invoice_id)) linesByInvoice.set(l.invoice_id, []);
    linesByInvoice.get(l.invoice_id).push(l);
  }

  const byProduct = new Map();
  const byCountry = new Map();
  const byCountryProduct = new Map();
  let total = 0, withDetail = 0;
  const unclassified = new Map(); // descripciones que no se pudieron clasificar (para ir mejorando)
  const add = (map, key, usd) => map.set(key, (map.get(key) || 0) + usd);

  for (const inv of invoices || []) {
    if (inv.status === 'cancelada') continue;
    const paid = converter.toUsd(Number(inv.paid_amount || 0), inv.currency);
    if (!(paid > 0)) continue;
    total += paid;
    const company = inv.company_id ? companiesById.get(inv.company_id) : null;
    const country = (company?.country || '').trim() || ACCOUNT_COUNTRY[inv.source_account] || `Sin país (${inv.source_account || 'sin empresa'})`;
    add(byCountry, country, paid);

    const ls = linesByInvoice.get(inv.id) || [];
    const amounts = ls.map((l) => Math.max(Number(l.quantity || 1) * Number(l.unit_price || 0), 0));
    const sum = amounts.reduce((a, b) => a + b, 0);
    if (!ls.length) { add(byProduct, 'Sin detalle de productos', paid); add(byCountryProduct, `${country}|Sin detalle de productos`, paid); continue; }
    withDetail += paid;
    ls.forEach((l, i) => {
      const share = sum > 0 ? amounts[i] / sum : 1 / ls.length;
      const usd = paid * share;
      const fromCatalog = l.product_id && productById.get(l.product_id);
      const product = (fromCatalog && canonicalProduct(fromCatalog)) || productFromText(l.description, catalogNames) || 'Otros servicios';
      if (product === 'Otros servicios') {
        const k = String(l.description || '(sin descripción)').trim().slice(0, 60);
        unclassified.set(k, (unclassified.get(k) || 0) + usd);
      }
      add(byProduct, product, usd);
      add(byCountryProduct, `${country}|${product}`, usd);
    });
  }

  const r2 = (n) => Math.round(n);
  const toRows = (map) => [...map.entries()].map(([name, usd]) => ({ name, usd: r2(usd), pct: total ? Math.round((usd / total) * 1000) / 10 : 0 })).sort((a, b) => b.usd - a.usd);
  const topByCountry = {};
  for (const [key, usd] of byCountryProduct) {
    const [country, product] = key.split('|');
    (topByCountry[country] ||= []).push({ product, usd: r2(usd) });
  }
  return {
    total_usd: r2(total),
    detail_coverage_pct: total ? Math.round((withDetail / total) * 1000) / 10 : 0,
    by_product: toRows(byProduct),
    unclassified_top: [...unclassified.entries()].sort((a, b) => b[1] - a[1]).slice(0, 15).map(([description, usd]) => ({ description, usd: r2(usd) })),
    by_country: toRows(byCountry).map((c) => ({ ...c, top_products: (topByCountry[c.name] || []).sort((a, b) => b.usd - a.usd).slice(0, 3) })),
  };
}

// Carga los datos y arma el desglose (lo usan la pantalla de Métricas y el conector de Claude)
async function loadRevenueBreakdown() {
  const supabase = require('../config/supabase');
  const { fetchAll } = require('./fetchAll');
  const { buildConverter } = require('./currency');
  const [inv, lines, prods, comps, rates] = await Promise.all([
    fetchAll(supabase.from('invoices').select('id, status, paid_amount, currency, company_id, source_account').gt('paid_amount', 0)),
    fetchAll(supabase.from('invoice_line_items').select('invoice_id, product_id, description, quantity, unit_price')),
    supabase.from('products').select('id, name'),
    fetchAll(supabase.from('companies').select('id, country').not('country', 'is', null)),
    supabase.from('exchange_rates').select('*'),
  ]);
  const err = inv.error || lines.error || prods.error || comps.error || rates.error;
  if (err) throw new Error(err.message);
  const companiesById = new Map((comps.data || []).map((c) => [c.id, c]));
  return buildRevenueBreakdown({ invoices: inv.data, lines: lines.data, products: prods.data, companiesById, converter: buildConverter(rates.data) });
}

module.exports = { loadRevenueBreakdown, buildRevenueBreakdown, productFromText, ACCOUNT_COUNTRY };
