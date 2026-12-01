// Cuenta de Google «principal» de una persona: la que marcó como principal (is_primary) o, si no
// marcó ninguna, la primera que conectó. Es la que sincroniza Google Calendar.
// Se lee con select('*') y se ordena acá para no romper si la columna is_primary aún no existe.
function primaryFirst(conns) {
  const list = Array.isArray(conns) ? conns : conns ? [conns] : [];
  return [...list].sort((a, b) => (b.is_primary === true) - (a.is_primary === true) || Number(a.id) - Number(b.id) || 0);
}
module.exports = { primaryFirst };
