// Líneas de negocio (una por pipeline desde la reorganización del 30/11/2026): Bit Proximity, Bit Music,
// Bit WiFi, Bit Signage y Neomedia. El país es un dato de la empresa, no del pipeline.
// Mismo mapa de productos que los scripts 076/077 — si se cambia uno, cambiar el otro.
const LINES = ['Bit Proximity', 'Bit Music', 'Bit WiFi', 'Bit Signage', 'Neomedia'];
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

module.exports = { LINES, PRODUCT_LINE, lineOfDeal };
