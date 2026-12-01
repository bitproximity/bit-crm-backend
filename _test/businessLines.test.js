// Líneas de negocio y cubo línea × país × mes.
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const http = require('http'); const path = require('path');
const { lineOfDeal } = require('../src/utils/businessLines');
ok(lineOfDeal({ pipelines: { name: 'Bit Music' }, product_line: 'Email Marketing' }) === 'Bit Music', 'manda el pipeline cuando es una de las cinco líneas');
ok(lineOfDeal({ pipelines: { name: 'WiFi Marketing' } }) === 'Bit WiFi', 'WiFi Marketing (viejo) cuenta como Bit WiFi');
ok(lineOfDeal({ pipelines: { name: 'Bit Colombia' }, product_line: 'Email Marketing' }) === 'Bit Proximity' && lineOfDeal({ pipelines: { name: 'Bit Colombia' }, product_line: 'Venta de pantallas' }) === 'Bit Signage', 'pipeline viejo por país: la línea sale del producto (equipos a su línea)');
ok(lineOfDeal({ pipelines: { name: 'Bit Colombia' } }) === 'Sin línea' && lineOfDeal({ pipelines: { name: 'Bit LLC' }, product_line: 'Servicio de prospección' }) === 'Sin línea', 'sin producto o Bit Prospect: «Sin línea» (no se adivina)');
{
  const { lineOfInvoice } = require('../src/utils/businessLines');
  const { productFromText } = require('../src/utils/revenueBreakdown');
  const dealsById = new Map([['d1', { pipelines: { name: 'Neomedia' } }]]);
  const linesByInvoice = new Map([['i2', [{ description: 'Licencia WiFi Marketing mensual', quantity: 1, unit_price: 100 }, { description: 'Campaña Email', quantity: 1, unit_price: 20 }]], ['i3', [{ description: 'Servicio de fotografías', quantity: 1, unit_price: 500 }]]]);
  const ctx = { dealsById, linesByInvoice, productFromText, catalog: [] };
  ok(lineOfInvoice({ id: 'i1', deal_id: 'd1' }, ctx) === 'Neomedia', 'factura con trato: la línea del trato');
  ok(lineOfInvoice({ id: 'i2' }, ctx) === 'Bit WiFi', 'sin trato: la línea del producto con más peso en el detalle');
  ok(lineOfInvoice({ id: 'i3' }, ctx) === 'Sin línea' && lineOfInvoice({ id: 'i4' }, ctx) === 'Sin línea', 'si no se puede saber: «Sin línea»');
}
const { createFakeDb, install } = require('./fakeSupabase');
install(createFakeDb({
  exchange_rates: [{ currency: 'COP', rate_to_usd: 0.00025 }],
  deals: [
    { id: 'a', value: 100, currency: 'USD', status: 'abierto', created_at: '2026-03-01T15:00:00Z', companies: { country: 'Ecuador' }, pipelines: { name: 'Bit WiFi' } },
    { id: 'b', value: 4000000, currency: 'COP', status: 'ganado', closed_at: '2026-11-01T02:00:00Z', companies: { country: null }, pipelines: { name: 'Bit Proximity' } },
    { id: 'c', value: 50, currency: 'USD', status: 'ganado', closed_at: '2025-12-15T15:00:00Z', companies: { country: 'Ecuador' }, pipelines: { name: 'Bit WiFi' } },
  ],
}));
const express = require(path.resolve(__dirname, '../node_modules/express'));
const app = express(); app.use('/api/insights', require('../src/routes/insights'));
const srv = app.listen(0, () => http.get({ port: srv.address().port, path: '/api/insights/lines?year=2026' }, (res) => {
  let t = ''; res.on('data', (c) => t += c); res.on('end', () => {
    const b = JSON.parse(t);
    const won = b.rows.find((r) => r.status === 'ganado');
    ok(b.rows.length === 2 && won.line === 'Bit Proximity' && won.country === 'Sin especificar' && won.month === '2026-10' && won.usd === 1000, 'ganado: mes de cierre en hora Panamá (31/10 21:00 → octubre), COP en USD, sin país = «Sin especificar»');
    ok(b.rows.some((r) => r.status === 'abierto' && r.line === 'Bit WiFi' && r.country === 'Ecuador' && r.usd === 100) && !b.rows.some((r) => r.month === '2025-12'), 'abiertos siempre; ganados de otro año no');
    srv.close();
  });
}));
