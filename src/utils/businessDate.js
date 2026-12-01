// «Hoy» y «este mes» en la zona horaria del NEGOCIO, no la del servidor.
// Railway corre en UTC: entre las 7 p. m. y la medianoche en Panamá (UTC-5) el servidor ya vive en el día
// siguiente, así que `new Date().toISOString().slice(0, 10)` guardaba la fecha de mañana (facturas, proyectos,
// reuniones realizadas), marcaba como vencida una factura que vence hoy, y movía al mes siguiente lo que pasaba
// el último día del mes por la noche. Panamá, Colombia, Ecuador y Perú comparten UTC-5 todo el año;
// se puede cambiar con la variable BUSINESS_TZ en Railway.
const BUSINESS_TZ = process.env.BUSINESS_TZ || 'America/Panama';

const formatterFor = (tz) => new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }); // → AAAA-MM-DD

// Fecha calendario (AAAA-MM-DD) de un instante, vista desde la zona del negocio.
function dateInTz(value = new Date(), tz = BUSINESS_TZ) {
  return formatterFor(tz).format(value instanceof Date ? value : new Date(value));
}
const todayInTz = (tz = BUSINESS_TZ) => dateInTz(new Date(), tz);
const monthInTz = (tz = BUSINESS_TZ) => todayInTz(tz).slice(0, 7);


// Minutos que la zona del negocio está adelantada (+) o atrasada (−) respecto de UTC en ese instante.
function tzOffsetMinutes(date, tz = BUSINESS_TZ) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
    .formatToParts(date).filter((p) => p.type !== 'literal').map((p) => [p.type, Number(p.value)]));
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour % 24, parts.minute, parts.second);
  return Math.round((asUtc - date.getTime()) / 60000);
}

// Instante (ISO, UTC) en que empezó el mes en curso en la zona del negocio: 1.º a las 00:00 en Panamá
// = 05:00 UTC. Antes se usaba el mes del servidor (UTC) y, el último día del mes después de las 19:00,
// «ganados este mes» ya contaba desde el mes siguiente (salía 0).
function startOfMonthInTz(tz = BUSINESS_TZ, now = new Date()) {
  const guess = new Date(`${dateInTz(now, tz).slice(0, 7)}-01T00:00:00Z`);
  return new Date(guess.getTime() - tzOffsetMinutes(guess, tz) * 60000).toISOString();
}

module.exports = { BUSINESS_TZ, dateInTz, todayInTz, monthInTz, startOfMonthInTz };
