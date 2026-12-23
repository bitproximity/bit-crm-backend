// Asistente de Bit CRM (chat con Claude dentro del CRM). Ver src/assistant/core.js.
const express = require('express');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { requireAuth } = require('../middleware/auth');
const { buildServer } = require('../mcp/server');
const { assistantLimiter } = require('../middleware/rateLimits');
const core = require('../assistant/core');

const router = express.Router();
router.use(requireAuth);
router.use((req, res, next) => {
  if (!core.ASSISTANT_ROLES.includes(req.teamMember?.role)) return res.status(403).json({ error: 'El asistente no está disponible para tu rol.' });
  next();
});

const MODEL = process.env.ASSISTANT_MODEL || 'claude-sonnet-5-5';
const usedNonces = new Map(); // nonce → vence (evita doble clic en «Confirmar»)

// Cliente MCP en memoria atado a la persona: las herramientas respetan sus mismas reglas por rol.
async function openTools(member) {
  const server = buildServer(member);
  const [clientT, serverT] = InMemoryTransport.createLinkedPair();
  await server.connect(serverT);
  const client = new Client({ name: 'bit-crm-assistant', version: '1.0.0' });
  await client.connect(clientT);
  return { client, close: async () => { try { await client.close(); } catch { /* nada */ } } };
}

async function callAnthropic({ system, messages, tools }) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: MODEL, max_tokens: 1500, system, messages, tools }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error?.message || `Anthropic ${res.status}`);
    return data;
  } finally { clearTimeout(timer); }
}

// POST /api/assistant/chat { messages: [{ role, content }] } → { reply, pending: [{ token, tool, label, args }] }
router.post('/chat', assistantLimiter, async (req, res) => {
  if (!process.env.ANTHROPIC_API_KEY) return res.status(503).json({ error: 'El asistente no está configurado (falta ANTHROPIC_API_KEY).' });
  const raw = Array.isArray(req.body?.messages) ? req.body.messages : [];
  const messages = raw.slice(-20).filter((m) => (m?.role === 'user' || m?.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
    .map((m) => ({ role: m.role, content: m.content.slice(0, 4000) }));
  if (!messages.length || messages[messages.length - 1].role !== 'user') return res.status(400).json({ error: 'Escribe un mensaje.' });
  while (messages[0].role !== 'user') messages.shift();

  let tools;
  try {
    tools = await openTools(req.teamMember);
    const { tools: mcpTools } = await tools.client.listTools();
    const out = await core.runChat({
      member: req.teamMember, messages, tools: core.toAnthropicTools(mcpTools),
      callModel: callAnthropic,
      callTool: (name, args) => tools.client.callTool({ name, arguments: args }),
    });
    res.json(out);
  } catch (err) {
    console.error('[assistant/chat]', err.message);
    res.status(502).json({ error: 'No pude responder ahora. Intenta de nuevo en un momento.' });
  } finally { if (tools) await tools.close(); }
});

// POST /api/assistant/confirm { token } → ejecuta la acción que la persona aprobó
router.post('/confirm', async (req, res) => {
  const v = core.verifyPending(req.body?.token, req.teamMember.id);
  if (v.error) return res.status(400).json({ error: v.error });
  const now = Date.now();
  for (const [k, e] of usedNonces) if (e < now) usedNonces.delete(k);
  if (usedNonces.has(v.nonce)) return res.status(409).json({ error: 'Esta acción ya se confirmó.' });
  usedNonces.set(v.nonce, now + 20 * 60 * 1000);
  let tools;
  try {
    tools = await openTools(req.teamMember);
    const r = await tools.client.callTool({ name: v.tool, arguments: v.args });
    const text = (r.content || []).map((c) => c.text || '').join('\n');
    if (r.isError) { usedNonces.delete(v.nonce); return res.status(400).json({ error: text.replace(/^Error:\s*/, '') || 'No se pudo ejecutar.' }); }
    res.json({ ok: true, tool: v.tool, result: r.structuredContent || null, text });
  } catch (err) {
    usedNonces.delete(v.nonce);
    console.error('[assistant/confirm]', err.message);
    res.status(502).json({ error: 'No pude ejecutar la acción. Intenta de nuevo.' });
  } finally { if (tools) await tools.close(); }
});

module.exports = router;
