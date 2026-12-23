// Asistente de Bit CRM: herramientas permitidas, acciones pendientes firmadas y ciclo de conversación.
process.env.SUPABASE_URL = process.env.SUPABASE_URL || 'http://localhost:54321';
process.env.SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY || 'test-key';
process.env.ASSISTANT_SIGNING_SECRET = 'secreto-de-prueba';
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const core = require('../src/assistant/core');

(async () => {
  // Roles
  ok(['admin', 'operaciones', 'outbound'].every((r) => core.ASSISTANT_ROLES.includes(r)) && !core.ASSISTANT_ROLES.includes('wifi_partner'), 'el socio externo (wifi_partner) no usa el asistente');

  // Lista permitida: nada destructivo ni de accesos
  const peligrosas = ['bitcrm_delete_deal', 'bitcrm_bulk_delete_deals_except', 'bitcrm_delete_form_response_deal', 'bitcrm_merge_companies', 'bitcrm_invite_team_member', 'bitcrm_update_team_member_access', 'bitcrm_delete_pipeline_stage', 'bitcrm_reorder_pipelines', 'bitcrm_create_pipeline_stage', 'bitcrm_rename_pipeline_stage'];
  ok(peligrosas.every((t) => !core.ALLOWED.has(t)), 'borrar, fusionar, invitar y cambiar accesos/etapas NO están al alcance del asistente');

  // Las herramientas permitidas existen de verdad en el servidor MCP (si se renombra una, esto avisa)
  const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
  const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
  const { buildServer } = require('../src/mcp/server');
  const member = { id: 'm1', role: 'admin', full_name: 'Mario', email: 'm@x.com' };
  const server = buildServer(member);
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  const client = new Client({ name: 't', version: '1' }); await client.connect(ct);
  const { tools: mcpTools } = await client.listTools();
  const names = new Set(mcpTools.map((t) => t.name));
  ok([...core.ALLOWED].every((n) => names.has(n)), 'todas las herramientas permitidas existen en el MCP');
  const at = core.toAnthropicTools(mcpTools);
  ok(at.length === core.ALLOWED.size && at.every((t) => t.input_schema && t.input_schema.type === 'object'), 'se convierten al formato de Anthropic (solo las permitidas)');
  await client.close();

  // Acciones pendientes firmadas
  const tok = core.signPending({ memberId: 'm1', tool: 'bitcrm_create_task', args: { title: 'Llamar a X' } });
  const v = core.verifyPending(tok, 'm1');
  ok(v.tool === 'bitcrm_create_task' && v.args.title === 'Llamar a X', 'token válido devuelve herramienta y argumentos');
  ok(core.verifyPending(tok, 'm2').error, 'otra persona no puede confirmar la acción');
  const [p, s] = tok.split('.');
  const alterado = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(p, 'base64url')), a: { title: 'Otra cosa' } })).toString('base64url');
  ok(core.verifyPending(`${alterado}.${s}`, 'm1').error, 'un token alterado se rechaza');
  ok(core.verifyPending(tok, 'm1', Date.now() + 16 * 60 * 1000).error, 'vence a los 15 minutos');
  const borrar = core.signPending({ memberId: 'm1', tool: 'bitcrm_delete_deal', args: {} });
  ok(core.verifyPending(borrar, 'm1').error, 'aunque esté firmado, una herramienta de borrar no se ejecuta');

  // Ciclo: consulta se ejecuta, escritura queda pendiente
  const llamadas = [];
  let paso = 0;
  const callModel = async ({ messages }) => {
    paso += 1;
    if (paso === 1) return { stop_reason: 'tool_use', usage: { input_tokens: 10, output_tokens: 5 }, content: [{ type: 'tool_use', id: 'a', name: 'bitcrm_list_tasks', input: { only_mine: true } }, { type: 'tool_use', id: 'b', name: 'bitcrm_create_task', input: { title: 'Llamar a Pizza Hut', priority: 'alta' } }] };
    const ultimo = messages[messages.length - 1].content;
    const pendienteMsg = ultimo.find((r) => r.tool_use_id === 'b').content;
    return { stop_reason: 'end_turn', usage: { input_tokens: 20, output_tokens: 8 }, content: [{ type: 'text', text: `Listo para confirmar. (${/NO se ha ejecutado/.test(pendienteMsg)})` }] };
  };
  const callTool = async (name, args) => { llamadas.push(name); return { content: [{ type: 'text', text: '{"tasks":[]}' }] }; };
  const out = await core.runChat({ member, messages: [{ role: 'user', content: 'Crea una tarea para llamar a Pizza Hut y dime mis tareas' }], tools: [], callModel, callTool });
  ok(llamadas.length === 1 && llamadas[0] === 'bitcrm_list_tasks', 'la consulta se ejecuta y la escritura NO');
  ok(out.pending.length === 1 && out.pending[0].tool === 'bitcrm_create_task' && out.pending[0].label === 'Crear una tarea' && out.pending[0].args.priority === 'alta', 'la escritura queda pendiente con su etiqueta y datos');
  ok(/true/.test(out.reply) && out.usage.input_tokens === 30, 'el modelo supo que quedó pendiente; se suman los tokens');

  // Una herramienta fuera de la lista se rechaza
  let paso2 = 0;
  const out2 = await core.runChat({ member, messages: [{ role: 'user', content: 'borra todo' }], tools: [], callTool,
    callModel: async () => { paso2 += 1; return paso2 === 1 ? { stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'z', name: 'bitcrm_delete_deal', input: {} }] } : { stop_reason: 'end_turn', content: [{ type: 'text', text: 'No puedo borrar.' }] }; } });
  ok(!llamadas.includes('bitcrm_delete_deal') && out2.pending.length === 0, 'si el modelo pide borrar, no se ejecuta ni queda pendiente');

  // Tope de pasos
  const loop = await core.runChat({ member, messages: [{ role: 'user', content: 'x' }], tools: [], callTool,
    callModel: async () => ({ stop_reason: 'tool_use', content: [{ type: 'tool_use', id: 'q', name: 'bitcrm_list_pipelines', input: {} }] }) });
  ok(/demasiados pasos/.test(loop.reply), 'tope de pasos para no gastar de más');

  ok(/Eres Bit/.test(core.systemPrompt(member)) && /Mario/.test(core.systemPrompt(member)) && /USD/.test(core.systemPrompt(member)), 'el prompt incluye la persona y la regla de USD');
})().catch((e) => { console.log('FAIL excepción: ' + e.message); process.exitCode = 1; });
