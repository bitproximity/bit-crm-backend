// Cuenta de Google principal: la marcada como principal; si no hay, la primera conectada.
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const { primaryFirst } = require('../src/utils/googleConnections');
const rows = [{ id: 1, email: 'mario@bitmusicapp.com' }, { id: 2, email: 'mario@bitwifiapp.com' }, { id: 3, email: 'mario@bitproximity.com' }];
ok(primaryFirst(rows)[0].email === 'mario@bitmusicapp.com', 'sin marcar ninguna (o sin la columna todavía): la primera conectada, como antes');
const marked = rows.map((r) => ({ ...r, is_primary: r.email === 'mario@bitproximity.com' }));
ok(primaryFirst(marked).map((r) => r.email).join() === 'mario@bitproximity.com,mario@bitmusicapp.com,mario@bitwifiapp.com', 'la marcada como principal va primero y el resto mantiene su orden');
ok(primaryFirst(null).length === 0, 'sin cuentas no truena');
{
  const { startOfMonthInTz } = require('../src/utils/businessDate');
  ok(startOfMonthInTz('America/Panama', new Date('2026-12-01T03:50:00Z')) === '2026-11-01T05:00:00.000Z', '30/11 22:50 en Panamá (ya 1/12 en UTC): «este mes» sigue siendo noviembre');
  ok(startOfMonthInTz('America/Panama', new Date('2026-12-01T06:00:00Z')) === '2026-12-01T05:00:00.000Z', 'desde la medianoche de Panamá ya es diciembre');
}
