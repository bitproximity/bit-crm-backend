// Motor de Prospección: tope mensual de Google Maps (no salir del cupo gratis).
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const { createFakeDb, install } = require('./fakeSupabase');
install(createFakeDb({ crm_settings: [] }));
process.env.PLACES_MONTHLY_CAP = '2';
const t = require('../src/routes/engine')._test;
(async () => {
  await t.reservePlacesCall();
  await t.reservePlacesCall();
  let err = null;
  try { await t.reservePlacesCall(); } catch (e) { err = e; }
  ok(err && err.status === 429 && /tope gratis/.test(err.message), 'Google Maps se corta al llegar al tope mensual');
  const u = await t.placesUsage();
  ok(u.used === 2 && u.cap === 2, 'contador mensual de Google Maps');
  delete process.env.PLACES_MONTHLY_CAP;
  ok((await t.placesUsage()).cap === 900, 'tope por defecto: 900 (cupo gratis de Google: 1.000)');
})();
