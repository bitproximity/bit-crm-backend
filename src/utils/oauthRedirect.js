// Seguridad del login OAuth del conector MCP.
// Sin esta lista, cualquiera podía armar un enlace /oauth/authorize con su propio redirect_uri y,
// si la persona pegaba su API key en esa pantalla, el código de acceso terminaba en manos ajenas.
// Solo se aceptan los dominios de los asistentes de IA que se conectan al CRM y localhost (desarrollo).
const DEFAULT_HOSTS = ['claude.ai', 'claude.com', 'anthropic.com', 'chatgpt.com', 'openai.com', 'grok.com', 'x.ai'];

function allowedHosts() {
  const extra = (process.env.OAUTH_REDIRECT_ALLOWED_HOSTS || '').split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);
  return [...DEFAULT_HOSTS, ...extra];
}

function isAllowedRedirect(uri) {
  let u;
  try { u = new URL(String(uri || '')); } catch { return false; }
  const host = u.hostname.toLowerCase();
  if (u.protocol === 'http:') return host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
  if (u.protocol !== 'https:') return false;
  return allowedHosts().some((h) => host === h || host.endsWith('.' + h));
}

function escapeHtml(v) {
  return String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

module.exports = { isAllowedRedirect, escapeHtml };
