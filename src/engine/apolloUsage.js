// Contador mensual de lo que el motor revela con Apollo (Apollo no expone el saldo por API).
// Apollo cobra 1 crédito por email/datos encontrados y 8 por teléfono móvil.
const supabase = require('../config/supabase');

const KEY = 'engine_apollo_usage';
const month = () => new Date().toISOString().slice(0, 7);

async function get() {
  const { data } = await supabase.from('crm_settings').select('value').eq('key', KEY).maybeSingle();
  const v = data?.value || {};
  const same = v.month === month();
  const emails = same ? Number(v.emails) || 0 : 0;
  const phones = same ? Number(v.phones) || 0 : 0;
  const lookups = same ? Number(v.lookups) || 0 : 0;
  return { month: month(), emails, phones, lookups, credits: emails + phones * 8, perEmail: 1, perPhone: 8 };
}

async function add({ emails = 0, phones = 0, lookups = 0 }) {
  if (!emails && !phones && !lookups) return get();
  const u = await get();
  const value = { month: u.month, emails: u.emails + emails, phones: u.phones + phones, lookups: u.lookups + lookups };
  await supabase.from('crm_settings').upsert({ key: KEY, value, updated_at: new Date().toISOString() }, { onConflict: 'key' });
  return { ...value, credits: value.emails + value.phones * 8, perEmail: 1, perPhone: 8 };
}

module.exports = { get, add };
