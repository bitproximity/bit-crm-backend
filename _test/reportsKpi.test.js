// Reportes del pipeline: moneda sin tasa, mes en hora de Panamá y ranking de productos sin tope de 1.000 filas.
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const http = require('http'); const path = require('path');
const { createFakeDb, install } = require('./fakeSupabase');
const items = Array.from({ length: 1200 }, (_, i) => ({ id: `li${String(i).padStart(4, '0')}`, quantity: 1, unit_price: 10, currency: 'USD', product_id: 'pr1', products: { name: 'Bit WiFi' }, 'deals.status': 'ganado', deals: { status: 'ganado', companies: { country: 'Ecuador', industry: 'Retail' } } }));
const fake = createFakeDb({
  pipelines: [{ id: 'p1', name: 'Bit WiFi' }],
  exchange_rates: [{ currency: 'COP', rate_to_usd: 0.00025 }],
  deals: [
    // 31/10 a las 21:00 en Panamá = 01/11 02:00 UTC → es de OCTUBRE
    { id: 'd1', value: 1000, currency: 'USD', pipeline_id: 'p1', status: 'abierto', created_at: '2026-11-01T02:00:00Z', companies: { country: 'Ecuador' } },
    { id: 'd2', value: 4000000, currency: 'COP', pipeline_id: 'p1', status: 'abierto', created_at: '2026-10-10T15:00:00Z', companies: { country: 'Colombia' } },
    // moneda sin tasa: no puede sumar 5.000.000 «dólares»
    { id: 'd3', value: 5000000, currency: 'PYG', pipeline_id: 'p1', status: 'abierto', created_at: '2026-10-11T15:00:00Z', companies: { country: 'Paraguay' } },
  ],
  deal_line_items: items,
});
install(fake);
const express = require(path.resolve(__dirname, '../node_modules/express'));
const app = express(); app.use(express.json());
app.use('/api/insights', require('../src/routes/insights'));
app.use('/api/metrics', require('../src/routes/metrics'));
const srv = app.listen(0, async () => {
  const call = (p) => new Promise((r) => http.get({ port: srv.address().port, path: p }, (res) => { let t = ''; res.on('data', (c) => t += c); res.on('end', () => r({ status: res.statusCode, body: JSON.parse(t) })); }));
  let r = await call('/api/insights/dashboard?year=2026');
  const oct = r.body.deals_by_month.find((m) => m.month === '2026-10'), nov = r.body.deals_by_month.find((m) => m.month === '2026-11');
  ok(r.status === 200 && oct.total === 2000 && nov.total === 0, `por mes: el trato del 31/10 21:00 (Panamá) cuenta en octubre y el de COP se convierte (oct ${oct.total}, nov ${nov.total})`);
  ok(r.body.missing_rates.join() === 'PYG', 'la moneda sin tasa (PYG) se avisa y no se suma como dólares');
  r = await call('/api/metrics/products');
  ok(r.status === 200 && r.body.products[0].revenue_usd === 12000 && r.body.products[0].by_country[0].name === 'Ecuador' && r.body.products[0].by_industry[0].name === 'Retail', `productos: suma las 1.200 líneas, no solo 1.000 (USD ${r.body.products[0]?.revenue_usd})`);
  srv.close();
});
