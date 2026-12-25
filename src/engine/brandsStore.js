// Marcas del motor: las de fábrica (brands.js) + lo que el admin editó (crm_settings 'engine_brands').
const supabase = require('../config/supabase');
const { DEFAULT_BRANDS } = require('./brands');

async function loadBrands() {
  const { data } = await supabase.from('crm_settings').select('value').eq('key', 'engine_brands').maybeSingle();
  const saved = Array.isArray(data?.value?.brands) ? data.value.brands : [];
  return DEFAULT_BRANDS.map((def) => {
    const s = saved.find((b) => b && b.id === def.id) || {};
    return { ...def, ...s, sender: { ...def.sender, ...(s.sender || {}) }, cadence: Array.isArray(s.cadence) && s.cadence.length ? s.cadence : def.cadence };
  });
}

module.exports = { loadBrands };
