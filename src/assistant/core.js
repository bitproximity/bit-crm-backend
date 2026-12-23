// Asistente de Bit CRM: Claude con las mismas herramientas del conector MCP, pero dentro del CRM.
//  · Consultar: se ejecuta al instante.
//  · Crear/cambiar algo: NO se ejecuta; queda «pendiente» con un token firmado y la persona lo confirma en pantalla.
//  · Solo se exponen herramientas de una lista permitida (nada de borrar, fusionar, invitar ni cambiar accesos).
const crypto = require('crypto');

// Roles: el socio externo (wifi_partner) tiene datos acotados por pipeline; el MCP no los acota, así que queda fuera.
const ASSISTANT_ROLES = ['admin', 'operaciones', 'outbound'];

const READ_TOOLS = [
  'bitcrm_list_deals', 'bitcrm_get_deal', 'bitcrm_list_contacts', 'bitcrm_list_companies', 'bitcrm_find_duplicate_companies',
  'bitcrm_list_tasks', 'bitcrm_list_projects', 'bitcrm_get_metrics_summary', 'bitcrm_list_pipelines',
  'bitcrm_list_invoices', 'bitcrm_get_revenue_breakdown', 'bitcrm_list_team',
];
const WRITE_TOOLS = {
  bitcrm_create_deal: 'Crear un trato',
  bitcrm_update_deal_stage: 'Mover un trato de etapa',
  bitcrm_create_contact: 'Crear un contacto',
  bitcrm_create_task: 'Crear una tarea',
  bitcrm_update_task: 'Actualizar una tarea',
};
const ALLOWED = new Set([...READ_TOOLS, ...Object.keys(WRITE_TOOLS)]);
const isWriteTool = (name) => Object.prototype.hasOwnProperty.call(WRITE_TOOLS, name);

const MAX_RESULT_CHARS = 12000;
const MAX_STEPS = 6;
const PENDING_TTL_MS = 15 * 60 * 1000;

const SECRET = process.env.ASSISTANT_SIGNING_SECRET || process.env.SUPABASE_SERVICE_ROLE_KEY || crypto.randomBytes(32).toString('hex');
const b64 = (s) => Buffer.from(s).toString('base64url');
const sign = (payload) => crypto.createHmac('sha256', SECRET).update(payload).digest('base64url');

// Token firmado de una acción pendiente: ata herramienta + argumentos + persona + vencimiento.
function signPending({ memberId, tool, args }, now = Date.now()) {
  const payload = b64(JSON.stringify({ m: memberId, t: tool, a: args, e: now + PENDING_TTL_MS, n: crypto.randomBytes(6).toString('hex') }));
  return `${payload}.${sign(payload)}`;
}
function verifyPending(token, memberId, now = Date.now()) {
  const [payload, sig] = String(token || '').split('.');
  if (!payload || !sig) return { error: 'Acción inválida.' };
  const good = Buffer.from(sign(payload)); const given = Buffer.from(sig);
  if (good.length !== given.length || !crypto.timingSafeEqual(good, given)) return { error: 'Acción inválida.' };
  let d; try { d = JSON.parse(Buffer.from(payload, 'base64url').toString()); } catch { return { error: 'Acción inválida.' }; }
  if (d.m !== memberId) return { error: 'Esa acción la propuso otra persona.' };
  if (now > d.e) return { error: 'La confirmación venció (15 min). Pídeselo de nuevo al asistente.' };
  if (!isWriteTool(d.t)) return { error: 'Acción no permitida.' };
  return { tool: d.t, args: d.a, nonce: d.n };
}

// Herramientas del MCP → formato de la API de Anthropic, solo las permitidas
function toAnthropicTools(mcpTools) {
  return (mcpTools || []).filter((t) => ALLOWED.has(t.name)).map((t) => ({
    name: t.name,
    description: (t.description || t.title || '').slice(0, 1000),
    input_schema: t.inputSchema || { type: 'object', properties: {} },
  }));
}

function systemPrompt(member, now = new Date()) {
  return [
    'Eres Bit, el asistente de Bit CRM, el CRM de Bit Proximity (Bit Proximity, Bit Music, Bit WiFi, Bit Signage, Neomedia, Bit Agents, Bit Ads). Ayudas al equipo a consultar información, sugerir qué hacer y preparar acciones dentro del CRM.',
    `Hablas con ${member.full_name || member.email} (rol: ${member.role}). Hoy es ${now.toISOString().slice(0, 10)}. Responde siempre en español, directo y breve: primero la respuesta, luego el detalle. Usa listas o tablas solo si ayudan a comparar.`,
    'Reglas:',
    '- Para cualquier dato del CRM usa las herramientas; no inventes cifras, nombres ni estados. Si no hay datos, dilo.',
    '- Muestra los montos en USD (las herramientas ya traen el valor en USD cuando existe).',
    '- Para crear o cambiar algo (trato, contacto, tarea, etapa) llama a la herramienta que corresponde. NO se ejecuta al instante: la persona verá una tarjeta y debe pulsar «Confirmar». Nunca digas que ya lo hiciste; di que lo dejaste listo para confirmar.',
    '- Si falta un dato necesario para una acción (por ejemplo a qué trato se refiere), pregúntalo en vez de adivinar. Si hay varias coincidencias, muestra las opciones.',
    '- No puedes borrar, fusionar, invitar personas ni cambiar accesos; si te lo piden, explica que eso se hace desde el CRM.',
    '- Puedes sugerir próximos pasos, priorizar tratos y tareas, y aprovechar las métricas, pero separa claramente lo que es dato de lo que es tu recomendación.',
  ].join('\n');
}

const clip = (text) => (text.length > MAX_RESULT_CHARS ? `${text.slice(0, MAX_RESULT_CHARS)}\n…(resultado recortado; pide un filtro más específico)` : text);
const resultText = (r) => clip((r?.content || []).map((c) => c.text || '').join('\n') || JSON.stringify(r?.structuredContent || {}));

// Ciclo de conversación. Dependencias inyectadas para poder probarlo sin red:
//   callModel({ system, messages, tools }) → respuesta de la API de Anthropic
//   callTool(name, args) → resultado MCP
async function runChat({ member, messages, tools, callModel, callTool }) {
  const convo = messages.map((m) => ({ role: m.role, content: String(m.content) }));
  const pending = [];
  let usage = { input_tokens: 0, output_tokens: 0 };
  for (let step = 0; step < MAX_STEPS; step += 1) {
    const res = await callModel({ system: systemPrompt(member), messages: convo, tools });
    usage = { input_tokens: usage.input_tokens + (res.usage?.input_tokens || 0), output_tokens: usage.output_tokens + (res.usage?.output_tokens || 0) };
    const blocks = res.content || [];
    const uses = blocks.filter((b) => b.type === 'tool_use');
    if (res.stop_reason !== 'tool_use' || !uses.length) {
      return { reply: blocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n').trim(), pending, usage };
    }
    convo.push({ role: 'assistant', content: blocks });
    const results = [];
    for (const u of uses) {
      if (!ALLOWED.has(u.name)) { results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: 'Herramienta no disponible.' }); continue; }
      if (isWriteTool(u.name)) {
        pending.push({ token: signPending({ memberId: member.id, tool: u.name, args: u.input || {} }), tool: u.name, label: WRITE_TOOLS[u.name], args: u.input || {} });
        results.push({ type: 'tool_result', tool_use_id: u.id, content: 'Acción preparada. Queda pendiente de que la persona la confirme en pantalla; todavía NO se ha ejecutado.' });
        continue;
      }
      try {
        const r = await callTool(u.name, u.input || {});
        results.push({ type: 'tool_result', tool_use_id: u.id, is_error: !!r?.isError, content: resultText(r) });
      } catch (err) {
        results.push({ type: 'tool_result', tool_use_id: u.id, is_error: true, content: `Error: ${err.message}` });
      }
    }
    convo.push({ role: 'user', content: results });
  }
  return { reply: 'Esta consulta me tomó demasiados pasos. ¿Puedes hacerla más específica?', pending, usage };
}

module.exports = { ASSISTANT_ROLES, READ_TOOLS, WRITE_TOOLS, ALLOWED, isWriteTool, signPending, verifyPending, toAnthropicTools, systemPrompt, runChat, MAX_STEPS };
