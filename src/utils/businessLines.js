// Líneas de negocio (una por pipeline desde la reorganización del 30/11/2026; Bit Agents y Bit Ads se sumaron el 16/12): Bit Proximity, Bit Music,
// Bit WiFi, Bit Signage y Neomedia. El país es un dato de la empresa, no del pipeline.
// Mismo mapa de productos que los scripts 076/077 — si se cambia uno, cambiar el otro.
const LINES = ['Bit Proximity', 'Bit Music', 'Bit WiFi', 'Bit Signage', 'Neomedia', 'Bit Agents', 'Bit Ads'];
const PRODUCT_LINE = {
  'Bit WiFi': ['bit wifi', 'venta de routers'],
  'Bit Music': ['bit music', 'tivi- music', 'tivi music', 'tivi-music', 'venta de equipos android'],
  'Bit Signage': ['bit signage', 'bit signage (digital signage)', 'venta de pantallas'],
  'Neomedia': ['neomedia', 'cartelería digital (neomedia)'],
  'Bit Proximity': ['email marketing', 'whatsapp marketing', 'whatsapp', 'loyalty', 'página web', 'pagina web', 'ecommerce', 'sms',
    'notificaciones push', 'portal de smart links', 'qr codes', 'reservas', 'setup fee', 'comisiones (servicios profesionales)'],
};
const BY_PRODUCT = new Map(Object.entries(PRODUCT_LINE).flatMap(([line, ps]) => ps.map((p) => [p, line])));
const PIPELINE_LINE = { 'wifi marketing': 'Bit WiFi' };

// Línea de un trato: la de su pipeline si es una de las cinco; si no (pipeline viejo), la de su producto.
function lineOfDeal(deal) {
  const pipe = String(deal?.pipelines?.name || deal?.pipeline_name || '').trim();
  const asLine = LINES.find((l) => l.toLowerCase() === pipe.toLowerCase()) || PIPELINE_LINE[pipe.toLowerCase()];
  if (asLine) return asLine;
  const byProduct = BY_PRODUCT.get(String(deal?.product_line || '').trim().toLowerCase());
  return byProduct || 'Sin línea';
}

// Producto de una factura (nombres de revenueBreakdown.productFromText) → línea. Bit Prospect y equipos
// genéricos no son una de las cinco líneas.
const INVOICE_PRODUCT_LINE = {
  'bit wifi': 'Bit WiFi', 'bit music': 'Bit Music', 'bit signage': 'Bit Signage',
  'cartelería digital (neomedia)': 'Neomedia', 'neomedia': 'Neomedia',
  'whatsapp marketing': 'Bit Proximity', 'whatsapp': 'Bit Proximity', 'email marketing': 'Bit Proximity',
  'comisiones y servicios profesionales': 'Bit Proximity', 'bit prospect': 'Bit Prospect', 'bit agents': 'Bit Agents',
};
const lineOfInvoiceProduct = (name) => INVOICE_PRODUCT_LINE[String(name || '').trim().toLowerCase()] || BY_PRODUCT.get(String(name || '').trim().toLowerCase()) || null;

// Línea de una factura: la del trato al que está vinculada; si no tiene trato, la del producto con más peso
// en sus líneas de detalle. Si no se puede saber, «Sin línea».
function lineOfInvoice(invoice, { dealsById, linesByInvoice, productFromText, catalog }) {
  const deal = invoice.deal_id && dealsById?.get(invoice.deal_id);
  if (deal) { const l = lineOfDeal(deal); if (l !== 'Sin línea') return l; }
  const weights = new Map();
  for (const li of linesByInvoice?.get(invoice.id) || []) {
    const prod = productFromText ? productFromText(li.description || '', catalog || []) : null;
    const line = lineOfInvoiceProduct(prod);
    if (!line) continue;
    weights.set(line, (weights.get(line) || 0) + Math.abs(Number(li.quantity || 1) * Number(li.unit_price || 0)) + 0.001);
  }
  const best = [...weights.entries()].sort((a, b) => b[1] - a[1])[0];
  return best ? best[0] : 'Sin línea';
}

module.exports = { LINES, PRODUCT_LINE, lineOfDeal, lineOfInvoice, lineOfInvoiceProduct };
