// Nombres excluidos del equipo de Bit Prospect (dashboard, leaderboard, metas) — tienen
// cuenta en el CRM pero no son parte del equipo que hace prospección/agenda de reuniones.
// Un solo lugar para esta lista — antes b2b.js tenía la suya propia y quotas.js no
// filtraba nada, así que alguien excluido acá igual aparecía en el panel de metas.
const { normName } = require('./quotaProgress');
const { dateInTz } = require('./businessDate');

const BIT_PROSPECT_TEAM_EXCLUDE = ['Ana Espinel', 'Diego Molina', 'Jorge', 'Jorge Iván', 'Mario Ramos', 'Martina Villacreses'];

// Personas que volvieron al equipo: desde esta fecha (hora Panamá) sus registros NUEVOS cuentan
// como suyos; los de antes siguen sumando en «Ex miembros del equipo».
const BIT_PROSPECT_RETURNED = { 'Martina Villacreses': '2026-11-29' };
const EX_LABEL = 'Ex miembros del equipo';

const RETURNED_NORMALIZED = new Map(Object.entries(BIT_PROSPECT_RETURNED).map(([n, d]) => [normName(n), d]));
const RETURNED_FIRST = new Map(Object.entries(BIT_PROSPECT_RETURNED).map(([n, d]) => [normName(n).split(' ')[0], d]));
const ACTIVE_EXCLUDE = BIT_PROSPECT_TEAM_EXCLUDE.filter((n) => !RETURNED_NORMALIZED.has(normName(n)));

// Compara sin importar mayúsculas, tildes ni espacios de más (así «mario  ramos» también queda fuera).
const EXCLUDED_NORMALIZED = new Set([...ACTIVE_EXCLUDE.map(normName), normName(EX_LABEL)]);
const isExcludedFromBitProspect = (fullName) => EXCLUDED_NORMALIZED.has(normName(fullName));
// Para el campo libre «Ejecutivo» de cada reunión, donde a veces solo se escribe el nombre
// («Martina»): también cuenta como excluido si coincide con el primer nombre de alguien excluido.
const EXCLUDED_FIRST = new Set(ACTIVE_EXCLUDE.map((n) => normName(n).split(' ')[0]));
const isExcludedExecutive = (name) => { const n = normName(name || ''); return !!n && (EXCLUDED_NORMALIZED.has(n) || EXCLUDED_FIRST.has(n)); };

// Fecha de regreso de quien volvió, por nombre completo o primer nombre (null si no aplica).
const returnDateOf = (name) => { const n = normName(name || ''); return n ? (RETURNED_NORMALIZED.get(n) || RETURNED_FIRST.get(n) || null) : null; };

// Los registros de quien volvió, creados ANTES de su regreso, pasan a «Ex miembros del equipo».
function tagFormerRecords(records) {
  return (records || []).map((r) => {
    const person = (r.executive && r.executive.trim()) || r.team_members?.full_name || '';
    const back = returnDateOf(person);
    if (!back || !r.created_at || dateInTz(r.created_at) >= back) return r;
    return { ...r, executive: EX_LABEL };
  });
}

module.exports = { BIT_PROSPECT_TEAM_EXCLUDE, BIT_PROSPECT_RETURNED, EX_LABEL, isExcludedFromBitProspect, isExcludedExecutive, tagFormerRecords };
