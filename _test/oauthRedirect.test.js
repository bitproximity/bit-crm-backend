// Login OAuth del conector MCP: solo se devuelve el código a Claude, ChatGPT, Grok o localhost.
const ok = (c, m) => { console.log((c ? 'PASS ' : 'FAIL ') + m); if (!c) process.exitCode = 1; };
const { isAllowedRedirect, escapeHtml } = require('../src/utils/oauthRedirect');
ok(isAllowedRedirect('https://claude.ai/api/mcp/auth_callback'), 'Claude permitido');
ok(isAllowedRedirect('https://chatgpt.com/connector_platform_oauth_redirect'), 'ChatGPT permitido');
ok(isAllowedRedirect('https://grok.com/oauth/callback'), 'Grok permitido');
ok(isAllowedRedirect('http://localhost:6274/oauth/callback') && isAllowedRedirect('http://127.0.0.1:3000/cb'), 'localhost permitido (Claude Code / inspector)');
ok(!isAllowedRedirect('https://evil.com/cb'), 'dominio ajeno bloqueado');
ok(!isAllowedRedirect('https://claude.ai.evil.com/cb') && !isAllowedRedirect('https://evilclaude.ai/cb'), 'dominios que solo se parecen, bloqueados');
ok(!isAllowedRedirect('http://chatgpt.com/cb'), 'http (sin cifrar) bloqueado fuera de localhost');
ok(!isAllowedRedirect('javascript:alert(1)') && !isAllowedRedirect('') && !isAllowedRedirect(null), 'esquemas peligrosos y vacío bloqueados');
process.env.OAUTH_REDIRECT_ALLOWED_HOSTS = 'miapp.com';
ok(isAllowedRedirect('https://app.miapp.com/cb'), 'se puede ampliar por variable de entorno');
ok(escapeHtml('"><script>x</script>') === '&quot;&gt;&lt;script&gt;x&lt;/script&gt;', 'escapa HTML');
