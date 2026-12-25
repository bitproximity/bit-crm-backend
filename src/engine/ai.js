// Motor de Prospección — redacción de mensajes en frío con Claude Haiku.
// Reglas de estilo que Mario ya validó en Prospección B2B:
//  · Hablar de CÓMO se resuelve el dolor (mecanismo), no solo nombrar el problema.
//  · Nada de plantillas tipo mad-libs; nada de «directo al grano».
//  · Cierre con pedido concreto y amable («¿tienes 10 minutos esta semana?»), no binario agresivo.
//  · Solo cifras/casos que la marca publica (brand.proof). Nunca inventar resultados.
// Si la IA falla (sin clave, red, límite), se devuelve una plantilla determinística: el motor nunca se bloquea.

const MODEL = process.env.ENGINE_AI_MODEL || 'claude-haiku-4-5-20251001';

const CHANNEL_RULES = {
  email: 'Email en frío. Asunto de 3 a 7 palabras, sin mayúsculas sostenidas ni emojis, que despierte curiosidad sobre el negocio del prospecto. Cuerpo de 60 a 120 palabras en 3-4 párrafos cortos. Firma con nombre, cargo y empresa del remitente.',
  whatsapp: 'Mensaje de WhatsApp en frío. Máximo 55 palabras, tono humano y cercano, 1 emoji como máximo, sin enlaces salvo que sea el último mensaje. Sin asunto. Firma solo con el nombre y la marca.',
  linkedin: 'Nota de conexión o mensaje de LinkedIn. Máximo 280 caracteres. Personal, sin vender abiertamente, menciona algo de su rol o empresa. Sin asunto.',
  llamada: 'Guion corto de llamada en frío: apertura de 1 frase, 1 pregunta de dolor, 1 frase de cómo lo resolvemos y el pedido de reunión. Máximo 90 palabras. Sin asunto.',
};

function leadSummary(lead) {
  const name = [lead.first_name, lead.last_name && !String(lead.last_name).includes('*') ? lead.last_name : ''].filter(Boolean).join(' ');
  return [
    name && `Nombre: ${name}`,
    lead.title && `Cargo: ${lead.title}`,
    lead.company_name && `Empresa: ${lead.company_name}`,
    lead.industry && `Industria/tipo de negocio: ${lead.industry}`,
    (lead.city || lead.country) && `Ubicación: ${[lead.city, lead.country].filter(Boolean).join(', ')}`,
    lead.rating && `Google: ${lead.rating}★ (${lead.reviews || 0} reseñas)`,
    lead.website && `Web: ${lead.website}`,
    lead.notes && `Notas del vendedor: ${String(lead.notes).slice(0, 400)}`,
  ].filter(Boolean).join('\n');
}

function buildPrompt({ brand, lead, channel, step, goal, language, tone, previous, instructions }) {
  const lang = language === 'en' ? 'inglés' : language === 'pt' ? 'portugués' : 'español latinoamericano neutro (tutear)';
  return `Eres el mejor SDR B2B de Latinoamérica. Tu único objetivo es conseguir una reunión de 10-15 minutos.

MARCA QUE VENDES: ${brand.name} (${brand.url})
Qué es: ${brand.pitch}
Cómo resuelve (usa 1 o 2, los que más encajen con este prospecto):
${(brand.mechanism || []).map((m) => `- ${m}`).join('\n')}
Pruebas que puedes citar (SOLO estas, nunca inventes cifras ni clientes):
${(brand.proof || []).map((m) => `- ${m}`).join('\n')}
Dolores típicos:
${(brand.pains || []).map((m) => `- ${m}`).join('\n')}
Pedido de cierre sugerido: ${brand.cta || '¿Tienes 10 minutos esta semana?'}
Remitente: ${brand.sender?.name || 'Mario Ramos'}, ${brand.sender?.title || 'CEO'} de ${brand.sender?.company || brand.name}

PROSPECTO:
${leadSummary(lead)}

CANAL Y PASO: ${channel}, paso ${step + 1} de la secuencia. Objetivo de este paso: ${goal}
${CHANNEL_RULES[channel] || CHANNEL_RULES.email}
Tono: ${tone || 'consultivo, seguro y cálido'}. Idioma: ${lang}.
${previous && previous.length ? `\nMENSAJES YA ENVIADOS A ESTE PROSPECTO (no repitas ganchos, frases ni pruebas):\n${previous.map((p, i) => `#${i + 1} [${p.channel}] ${p.subject ? p.subject + ' — ' : ''}${String(p.body || '').slice(0, 300)}`).join('\n')}` : ''}
${instructions ? `\nINSTRUCCIONES EXTRA DEL VENDEDOR: ${String(instructions).slice(0, 500)}` : ''}

REGLAS:
- Abre con algo específico de su negocio o industria, no con «Espero que estés bien» ni presentándote.
- Explica el MECANISMO (cómo funciona), no solo el beneficio.
- Prohibido: «directo al grano», «solución integral», «sinergia», «revolucionario», signos de exclamación múltiples.
- Si no tienes el nombre de la persona, saluda de forma neutra («Hola, equipo de {empresa}»).
- No inventes datos del prospecto que no estén arriba.

Responde SOLO con JSON válido, sin texto extra: {"subject": "...", "body": "..."} (subject vacío si el canal no es email).`;
}

function firstName(lead) {
  return lead.first_name ? String(lead.first_name).split(' ')[0] : null;
}

// Plantilla de respaldo, por si la IA no está disponible.
function fallbackMessage({ brand, lead, channel, step }) {
  const hi = firstName(lead) ? `Hola ${firstName(lead)}` : `Hola, equipo de ${lead.company_name || 'tu empresa'}`;
  const mech = (brand.mechanism || [])[step % Math.max(1, (brand.mechanism || []).length)] || brand.pitch;
  const proof = (brand.proof || [])[0] || '';
  const sign = `${brand.sender?.name || 'Mario Ramos'}\n${brand.sender?.title || 'CEO'} · ${brand.sender?.company || brand.name}`;
  const cta = brand.cta || '¿Tienes 10 minutos esta semana?';
  if (channel === 'whatsapp') {
    return { subject: '', body: `${hi}, soy ${brand.sender?.name?.split(' ')[0] || 'Mario'} de ${brand.name}. ${mech}. ${cta}` };
  }
  if (channel === 'linkedin') {
    return { subject: '', body: `${hi}, vi tu trabajo en ${lead.company_name || 'tu empresa'}. Trabajo con marcas de ${lead.industry || 'tu sector'} en ${brand.name}; me encantaría conectar.`.slice(0, 280) };
  }
  if (channel === 'llamada') {
    return { subject: '', body: `${hi}, te habla ${brand.sender?.name || 'Mario'} de ${brand.name}. ${(brand.pains || [])[0] || ''}? ${mech}. ${cta}` };
  }
  return {
    subject: `${lead.company_name || 'Tu negocio'} y ${brand.name}`,
    body: `${hi},\n\n${brand.pitch}\n\nEn concreto: ${mech}.${proof ? `\n\n${proof}.` : ''}\n\n${cta}\n\n${sign}`,
  };
}

function parseJson(text) {
  const m = String(text || '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]);
    if (typeof j.body !== 'string' || !j.body.trim()) return null;
    return { subject: typeof j.subject === 'string' ? j.subject.trim() : '', body: j.body.trim() };
  } catch { return null; }
}

const LINKEDIN_MAX = 280;

// Recorta en el último final de frase que quepa (nunca a media palabra).
function trimToLimit(text, max = LINKEDIN_MAX) {
  const t = String(text || '').trim();
  if (t.length <= max) return t;
  const cut = t.slice(0, max);
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('? '), cut.lastIndexOf('! '), cut.lastIndexOf('.\n'), cut.lastIndexOf('?\n'));
  if (end > max * 0.5) return cut.slice(0, end + 1).trim();
  const sp = cut.lastIndexOf(' ');
  return `${cut.slice(0, sp > 0 ? sp : max - 1).replace(/[,;:\s]+$/, '')}…`;
}

async function callClaude(messages) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 45000);
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    signal: ctrl.signal,
    headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01' },
    body: JSON.stringify({ model: MODEL, max_tokens: 900, temperature: 0.8, messages }),
  }).finally(() => clearTimeout(timer));
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || `Anthropic ${res.status}`);
  return (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function generateMessage(opts) {
  const { channel } = opts;
  if (!process.env.ANTHROPIC_API_KEY) return { ...fallbackMessage(opts), ai: false, reason: 'Falta ANTHROPIC_API_KEY' };
  try {
    const prompt = buildPrompt(opts);
    const text = await callClaude([{ role: 'user', content: prompt }]);
    const parsed = parseJson(text);
    if (!parsed) throw new Error('Respuesta de IA sin JSON válido');
    if (channel !== 'email') parsed.subject = '';
    if (channel === 'linkedin' && parsed.body.length > LINKEDIN_MAX) {
      // LinkedIn corta las notas de conexión en 300: se pide una versión corta y, si igual se pasa, se recorta en una frase completa.
      try {
        const again = parseJson(await callClaude([
          { role: 'user', content: prompt },
          { role: 'assistant', content: JSON.stringify(parsed) },
          { role: 'user', content: `Tiene ${parsed.body.length} caracteres. Reescríbelo en MENOS de ${LINKEDIN_MAX - 20} caracteres, mismo tono y mismo pedido. Solo JSON.` },
        ]));
        if (again?.body) parsed.body = again.body;
      } catch { /* se recorta abajo */ }
      parsed.body = trimToLimit(parsed.body);
    }
    return { ...parsed, ai: true, model: MODEL };
  } catch (err) {
    console.error('[engine/ai]', err.message);
    return { ...fallbackMessage(opts), ai: false, reason: err.name === 'AbortError' ? 'La IA tardó demasiado' : err.message };
  }
}

module.exports = { generateMessage, buildPrompt, fallbackMessage, parseJson, trimToLimit, LINKEDIN_MAX, MODEL };
