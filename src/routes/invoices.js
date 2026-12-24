const express = require('express');
const supabase = require('../config/supabase');
const { fetchAll, selectIn } = require('../utils/fetchAll');
const { requireAuth } = require('../middleware/auth');
const { requirePage } = require('../middleware/pagePermissions');
const { todayInTz } = require('../utils/businessDate');
const { logAudit } = require('../utils/audit');
const { buildConverter, round2 } = require('../utils/currency');
const { escapeLike } = require('../utils/escape');
const { buildReminder } = require('../utils/overdueReminder');
const { withDefaultDueDate } = require('../utils/invoiceTerms');
const { memo } = require('../utils/memo');

// Tasas de cambio: casi nunca cambian en el día; se recuerdan 5 min (toda escritura vacía la caché igualmente).
const loadRates = () => memo('invoices:rates', 5 * 60 * 1000, async () => (await supabase.from('exchange_rates').select('*')).data || []);

const router = express.Router();
router.use(requireAuth);
// 'facturacion' no está en la lista de ningún rol -> sigue siendo solo admin, pero ahora
// además respeta team_members.blocked_pages (un admin puede tener Facturación bloqueada).
router.use(requirePage('facturacion'));

const dayNum = (str) => { const [y, m, d] = String(str).slice(0, 10).split('-').map(Number); return Date.UTC(y, m - 1, d) / 86400000; };

function withOverdueFlag(inv) {
  const today = todayInTz();
  const overdue = !!(inv.status !== 'pagada' && inv.status !== 'cancelada' && inv.due_date && inv.due_date < today);
  return { ...inv, overdue, days_late: overdue ? Math.round(dayNum(today) - dayNum(inv.due_date)) : 0 };
}

// Cada factura sale también en USD (a la tasa del día): total, cobrado y por cobrar. La moneda original sigue
// viniendo en `currency`; si una moneda no tiene tasa, `rate_missing` lo dice en vez de sumarla 1 a 1 con dólares.
function withUsd(inv, conv) {
  const total = round2(conv.toUsd(inv.total, inv.currency));
  const paid = round2(conv.toUsd(inv.paid_amount, inv.currency));
  const open = inv.status !== 'pagada' && inv.status !== 'cancelada';
  return { ...inv, total_usd: total, paid_usd: paid, pending_usd: open ? Math.max(round2(total - paid), 0) : 0, rate_missing: !conv.hasRate(inv.currency) };
}

// GET /api/invoices?deal_id=&company_id=&status=
router.get('/', async (req, res) => {
  const { deal_id, company_id, status, offset, year, month, source_account, q } = req.query;

  let query = supabase
    .from('invoices')
    .select('*, deals(title), companies(name), contacts(first_name,last_name)')
    .order('issue_date', { ascending: false })
    .order('id', { ascending: true }); // desempate estable — sin esto, .range() puede repetir u omitir filas cuando muchas comparten la misma fecha

  if (deal_id) query = query.eq('deal_id', deal_id);
  if (company_id) query = query.eq('company_id', company_id);
  if (status === 'vencida') query = query.in('status', ['pendiente', 'parcial']).lt('due_date', todayInTz());
  else if (status) query = query.eq('status', status);
  if (source_account) query = query.eq('source_account', source_account);
  // Búsqueda libre por razón social o número de factura — para revisar/confirmar rápido
  // sin tener que acordarse del número exacto.
  if (q && escapeLike(q)) query = query.or(`client_name.ilike.%${escapeLike(q)}%,invoice_number.ilike.%${escapeLike(q)}%`);
  // month (YYYY-MM) es más específico que year (YYYY) — si vienen los dos, gana month.
  if (month) {
    const [y, m] = month.split('-').map(Number);
    const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    query = query.gte('issue_date', `${month}-01`).lt('issue_date', nextMonth);
  } else if (year) {
    query = query.gte('issue_date', `${year}-01-01`).lt('issue_date', `${Number(year) + 1}-01-01`);
  }
  // Supabase limita a 1000 filas por defecto sin avisar — con muchas fuentes sincronizadas
  // (Stripe/Alegra/Facturero Móvil) ya se superó ese número, así que se pagina con offset.
  const start = Number(offset) || 0;
  query = query.range(start, start + 999);

  // Lista de 1000 facturas con 3 relaciones: tardaba ~3 s. Se recuerda 15 s por consulta (cualquier escritura la vacía).
  // Un error NO se guarda: se lanza para que la siguiente petición reintente.
  const body = await memo(`invoices:list:${req.originalUrl}`, 15000, async () => {
    const [{ data, error }, rates] = await Promise.all([query, loadRates()]);
    if (error) { const e = new Error(error.message); e.status = 500; throw e; }
    const conv = buildConverter(rates);
    return data.map((inv) => withUsd(withOverdueFlag(inv), conv));
  });
  res.json(body);
});

// GET /api/invoices/summary — totales para las tarjetas de resumen
async function buildSummary({ year, month, source_account }) {
  let invoicesQuery = supabase.from('invoices').select('total, paid_amount, status, due_date, issue_date, currency, source_account, client_name');
  if (source_account) invoicesQuery = invoicesQuery.eq('source_account', source_account);
  if (month) {
    const [y, m] = month.split('-').map(Number);
    const nextMonth = m === 12 ? `${y + 1}-01-01` : `${y}-${String(m + 1).padStart(2, '0')}-01`;
    invoicesQuery = invoicesQuery.gte('issue_date', `${month}-01`).lt('issue_date', nextMonth);
  } else if (year) {
    invoicesQuery = invoicesQuery.gte('issue_date', `${year}-01-01`).lt('issue_date', `${Number(year) + 1}-01-01`);
  }

  const [{ data, error }, rates] = await Promise.all([fetchAll(invoicesQuery), loadRates()]);
  if (error) { const e = new Error(error.message); e.status = 500; throw e; }

  // Todo se convierte a USD antes de sumar — antes se sumaban montos de monedas distintas
  // (USD + COP) directo, lo que daba un total sin sentido real.
  const conv = buildConverter(rates);
  const toUsd = conv.toUsd;

  const today = todayInTz();
  const summary = { total_facturado: 0, total_cobrado: 0, total_pendiente: 0, total_vencido: 0, count: 0, count_overdue: 0 };

  // Por empresa/cuenta que facturó (BitProximity LLC, BIT Colombia SAS, Diana Sanchez, etc.)
  const byAccount = {};
  // Por mes de emisión (YYYY-MM), últimos 12 meses con datos
  const byMonth = {};
  // Antigüedad de cartera pendiente — cuántos días vencida, agrupado en tramos clásicos
  const aging = { al_dia: 0, '1_30': 0, '31_60': 0, '61_90': 0, mas_90: 0 };

  data.forEach((inv) => {
    // Una factura anulada que nunca tuvo cobros no es dinero facturado.
    if (inv.status === 'cancelada' && Number(inv.paid_amount || 0) === 0) return;
    summary.count += 1;
    const totalUsd = toUsd(inv.total, inv.currency);
    const paidUsd = toUsd(inv.paid_amount, inv.currency);
    const pendingUsd = totalUsd - paidUsd;
    const isOpen = inv.status !== 'pagada' && inv.status !== 'cancelada';

    summary.total_facturado += totalUsd;
    summary.total_cobrado += paidUsd;

    const accountKey = inv.source_account || 'Manual / sin origen';
    if (!byAccount[accountKey]) byAccount[accountKey] = { facturado: 0, cobrado: 0, pendiente: 0 };
    byAccount[accountKey].facturado += totalUsd;
    byAccount[accountKey].cobrado += paidUsd;

    if (inv.issue_date) {
      const month = inv.issue_date.slice(0, 7);
      if (!byMonth[month]) byMonth[month] = { facturado: 0, cobrado: 0 };
      byMonth[month].facturado += totalUsd;
      byMonth[month].cobrado += paidUsd;
    }

    if (isOpen) {
      summary.total_pendiente += pendingUsd;
      byAccount[accountKey].pendiente += pendingUsd;
      if (inv.due_date && inv.due_date < today) {
        summary.total_vencido += pendingUsd;
        summary.count_overdue += 1;
        const daysLate = Math.floor((new Date(today) - new Date(inv.due_date)) / 86400000);
        if (daysLate <= 30) aging['1_30'] += pendingUsd;
        else if (daysLate <= 60) aging['31_60'] += pendingUsd;
        else if (daysLate <= 90) aging['61_90'] += pendingUsd;
        else aging.mas_90 += pendingUsd;
      } else {
        aging.al_dia += pendingUsd;
      }
    }
  });

  const round = (n) => Math.round(n * 100) / 100;
  ['total_facturado', 'total_cobrado', 'total_pendiente', 'total_vencido'].forEach((k) => { summary[k] = round(summary[k]); });
  Object.keys(aging).forEach((k) => { aging[k] = round(aging[k]); });

  summary.by_account = Object.entries(byAccount)
    .map(([name, v]) => ({ name, facturado: round(v.facturado), cobrado: round(v.cobrado), pendiente: round(v.pendiente) }))
    .sort((a, b) => b.facturado - a.facturado);

  summary.by_month = Object.entries(byMonth)
    .map(([month, v]) => ({ month, facturado: round(v.facturado), cobrado: round(v.cobrado) }))
    .sort((a, b) => a.month.localeCompare(b.month))
    .slice(-12);

  summary.aging = aging;
  summary.collection_rate_pct = summary.total_facturado > 0 ? Math.round((summary.total_cobrado / summary.total_facturado) * 100) : null;
  summary.missing_rates = [...conv.missing];   // monedas con facturas pero sin tasa de cambio (no se suman)
  summary.rates_updated_at = conv.updatedAt;

  return summary;
}

// Las tarjetas de Facturación recorren todas las facturas (~2 s): se recuerda 15 s por filtro; toda escritura la vacía.
router.get('/summary', async (req, res) => {
  const { year, month, source_account } = req.query;
  res.json(await memo(`invoices:summary:${year || ''}:${month || ''}:${source_account || ''}`, 15000, () => buildSummary({ year, month, source_account })));
});

// GET /api/invoices/:id — factura completa con líneas y pagos
// GET /api/invoices/:id/reminder?lang=es|en — borrador del recordatorio de pago (para, asunto, texto)
router.get('/:id/reminder', async (req, res) => {
  try {
    res.json(await buildReminder(req.params.id, req.query.lang));
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.get('/:id', async (req, res) => {
  const { id } = req.params;
  const [{ data: invoice, error }, { data: lineItems }, { data: payments }] = await Promise.all([
    supabase.from('invoices').select('*, deals(title), companies(*), contacts(*)').eq('id', id).single(),
    supabase.from('invoice_line_items').select('*, products(name)').eq('invoice_id', id).order('created_at'),
    supabase.from('invoice_payments').select('*, team_members(full_name)').eq('invoice_id', id).order('paid_at', { ascending: false }),
  ]);

  if (error) return res.status(404).json({ error: 'Factura no encontrada' });
  res.json({ ...withOverdueFlag(invoice), line_items: lineItems, payments });
});

// POST /api/invoices  { deal_id?, company_id?, contact_id?, currency, due_date?, notes?, line_items: [{product_id?, description, quantity, unit_price}], tax? }
// Si un campo nuevo (ej. external_source/external_id de una migración que Mario todavía no
// corrió) no existe en la tabla, antes esto tumbaba la creación ENTERA de la factura. Mismo
// blindaje que ya tienen deals.js y b2b.js: se detecta, se saca ese campo puntual, se reintenta.
async function insertInvoiceTolerant(payload) {
  let body = { ...payload };
  const skipped = [];
  for (let attempt = 0; attempt < 5; attempt++) {
    const result = await supabase.from('invoices').insert(body).select().single();
    if (!result.error) return { ...result, skipped };
    const match = /column "?(\w+)"? of relation "invoices" does not exist|Could not find the '(\w+)' column/.exec(result.error.message || '');
    const col = match?.[1] || match?.[2];
    if (!col || !(col in body)) return result;
    skipped.push(col);
    delete body[col];
  }
  return { error: { message: 'No se pudo guardar la factura después de varios intentos.' } };
}

router.post('/', async (req, res) => {
  const { line_items = [], tax = 0, ...invoiceFields } = req.body;

  const subtotal = line_items.reduce((sum, li) => sum + Number(li.quantity || 1) * Number(li.unit_price || 0), 0);
  const total = subtotal + Number(tax || 0);

  const { data: invoice, error } = await insertInvoiceTolerant(withDefaultDueDate({ ...invoiceFields, subtotal, tax, total, created_by: req.teamMember.id }));

  if (error) return res.status(400).json({ error: error.message });

  if (line_items.length > 0) {
    const rows = line_items.map((li) => ({
      invoice_id: invoice.id,
      product_id: li.product_id || null,
      description: li.description || null,
      quantity: Number(li.quantity || 1),
      unit_price: Number(li.unit_price || 0),
    }));
    const { error: liError } = await supabase.from('invoice_line_items').insert(rows);
    if (liError) return res.status(400).json({ error: liError.message });
  }

  await logAudit('invoice', invoice.id, 'created', req.teamMember.id);
  res.status(201).json(invoice);
});

// PATCH /api/invoices/:id — editar campos generales (no líneas ni pagos)
// Cuando una factura se marca pagada (o cambia lo cobrado) desde la pantalla, ese cobro queda registrado como un PAGO con su
// fecha. Antes solo cambiaba el monto, así que no había forma de saber CUÁNDO se cobró: los «cobros del mes» salían en cero y no
// se podían calcular los días promedio de cobro. Si se vuelve a «pendiente», se retiran los pagos que se crearon así.
const MARKED_PAID_METHOD = 'Marcada como pagada';

// El estado de cobro sale de los montos: «pagada» si lo cobrado cubre el total, «parcial» si hay algo,
// «pendiente» si nada. Antes se podía guardar «pendiente» con la factura ya cobrada (BP0006): la factura
// salía pendiente en Facturación pero sumaba como cobrada en los reportes.
function statusFromAmounts(paid, total, current) {
  if (current === 'cancelada') return 'cancelada';
  const p = Number(paid || 0), t = Number(total || 0);
  if (t > 0 && p >= t - 0.005) return 'pagada';
  if (p > 0.005) return 'parcial';
  return 'pendiente';
}

router.patch('/:id', async (req, res) => {
  const { id } = req.params;
  const body = { ...(req.body || {}) };
  const hasPaid = Object.prototype.hasOwnProperty.call(body, 'paid_amount');
  if ((body.status && body.status !== 'cancelada') || hasPaid) {
    const { data: cur } = await supabase.from('invoices').select('total, paid_amount, status').eq('id', id).single();
    if (cur) {
      if (!hasPaid && body.status === 'pagada' && Number(cur.paid_amount || 0) < Number(cur.total || 0) - 0.005) {
        body.paid_amount = Number(cur.total || 0); // marcarla «pagada» a mano registra el cobro completo
      } else if (!hasPaid && body.status === 'pendiente' && Number(cur.paid_amount || 0) > 0) {
        // volver a «pendiente» retira solo los cobros marcados a mano; los pagos reales se quedan
        const { data: pays } = await supabase.from('invoice_payments').select('amount, method').eq('invoice_id', id);
        const manual = (pays || []).filter((x) => x.method === MARKED_PAID_METHOD).reduce((a, x) => a + Number(x.amount || 0), 0);
        body.paid_amount = Math.max(0, round2(Number(cur.paid_amount || 0) - manual));
      }
      body.status = statusFromAmounts(body.paid_amount ?? cur.paid_amount, cur.total, body.status || cur.status);
    }
  }
  req.body = body;
  const touchesPaid = Object.prototype.hasOwnProperty.call(req.body || {}, 'paid_amount');
  const before = touchesPaid ? (await supabase.from('invoices').select('id, paid_amount').eq('id', id).single()).data : null;

  const { data, error } = await supabase
    .from('invoices')
    .update({ ...req.body, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  if (before && data) {
    const was = Number(before.paid_amount || 0); const now = Number(data.paid_amount || 0);
    if (now > was + 0.005) {
      await supabase.from('invoice_payments').insert({ invoice_id: id, amount: round2(now - was), method: MARKED_PAID_METHOD, notes: 'Cobro registrado al marcar la factura como pagada', paid_at: new Date().toISOString(), recorded_by: req.teamMember.id });
    } else if (now < was - 0.005) {
      await supabase.from('invoice_payments').delete().eq('invoice_id', id).eq('method', MARKED_PAID_METHOD);
    }
  }
  await logAudit('invoice', id, 'updated', req.teamMember.id, { fields: Object.keys(req.body) });
  res.json(data);
});

router.delete('/:id', async (req, res) => {
  const { id } = req.params;
  const { error } = await supabase.from('invoices').delete().eq('id', id);
  if (error) return res.status(400).json({ error: error.message });
  await logAudit('invoice', id, 'deleted', req.teamMember.id);
  res.status(204).send();
});

async function recomputeInvoiceTotals(invoiceId) {
  const [{ data: invoice }, { data: lineItems }] = await Promise.all([
    supabase.from('invoices').select('tax, paid_amount').eq('id', invoiceId).single(),
    supabase.from('invoice_line_items').select('quantity, unit_price').eq('invoice_id', invoiceId),
  ]);
  const subtotal = (lineItems || []).reduce((sum, li) => sum + Number(li.quantity) * Number(li.unit_price), 0);
  const total = subtotal + Number(invoice?.tax || 0);
  const newStatus = Number(invoice?.paid_amount || 0) >= total && total > 0 ? 'pagada' : Number(invoice?.paid_amount || 0) > 0 ? 'parcial' : undefined;
  const update = { subtotal, total, updated_at: new Date().toISOString() };
  if (newStatus) update.status = newStatus;
  await supabase.from('invoices').update(update).eq('id', invoiceId);
}

// POST /api/invoices/:id/line-items  { product_id?, description, quantity, unit_price }
router.post('/:id/line-items', async (req, res) => {
  const { id } = req.params;
  const { data, error } = await supabase
    .from('invoice_line_items')
    .insert({ invoice_id: id, ...req.body })
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  await recomputeInvoiceTotals(id);
  res.status(201).json(data);
});

// PATCH /api/invoices/:id/line-items/:itemId  { description?, quantity?, unit_price?, product_id? }
router.patch('/:id/line-items/:itemId', async (req, res) => {
  const { id, itemId } = req.params;
  const { data, error } = await supabase
    .from('invoice_line_items')
    .update(req.body)
    .eq('id', itemId)
    .select()
    .single();
  if (error) return res.status(400).json({ error: error.message });
  await recomputeInvoiceTotals(id);
  res.json(data);
});

// DELETE /api/invoices/:id/line-items/:itemId
router.delete('/:id/line-items/:itemId', async (req, res) => {
  const { id, itemId } = req.params;
  const { error } = await supabase.from('invoice_line_items').delete().eq('id', itemId);
  if (error) return res.status(400).json({ error: error.message });
  await recomputeInvoiceTotals(id);
  res.status(204).send();
});

// POST /api/invoices/:id/payments  { amount, method?, notes?, paid_at? }
// Registra un pago (parcial o total) y recalcula el estado de la factura.
router.post('/:id/payments', async (req, res) => {
  const { id } = req.params;
  const { amount, method, notes, paid_at } = req.body;
  if (!amount || Number(amount) <= 0) return res.status(400).json({ error: 'El monto debe ser mayor a 0' });

  const { data: invoice } = await supabase.from('invoices').select('*').eq('id', id).single();
  if (!invoice) return res.status(404).json({ error: 'Factura no encontrada' });

  const { data: payment, error } = await supabase
    .from('invoice_payments')
    .insert({ invoice_id: id, amount: Number(amount), method: method || null, notes: notes || null, paid_at: paid_at || new Date().toISOString(), recorded_by: req.teamMember.id })
    .select()
    .single();

  if (error) return res.status(400).json({ error: error.message });

  const newPaidAmount = Number(invoice.paid_amount || 0) + Number(amount);
  const newStatus = newPaidAmount >= Number(invoice.total) ? 'pagada' : 'parcial';

  const { data: updatedInvoice } = await supabase
    .from('invoices')
    .update({ paid_amount: newPaidAmount, status: newStatus, updated_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single();

  await logAudit('invoice', id, 'updated', req.teamMember.id, { fields: ['payment'] });
  res.status(201).json({ payment, invoice: updatedInvoice });
});

router.delete('/:id/payments/:paymentId', async (req, res) => {
  const { id, paymentId } = req.params;
  const { data: payment } = await supabase.from('invoice_payments').select('*').eq('id', paymentId).single();
  if (!payment) return res.status(404).json({ error: 'Pago no encontrado' });

  const { error } = await supabase.from('invoice_payments').delete().eq('id', paymentId);
  if (error) return res.status(400).json({ error: error.message });

  const { data: invoice } = await supabase.from('invoices').select('*').eq('id', id).single();
  const newPaidAmount = Math.max(0, Number(invoice.paid_amount || 0) - Number(payment.amount));
  const newStatus = newPaidAmount >= Number(invoice.total) ? 'pagada' : newPaidAmount > 0 ? 'parcial' : 'pendiente';

  await supabase.from('invoices').update({ paid_amount: newPaidAmount, status: newStatus, updated_at: new Date().toISOString() }).eq('id', id);
  res.status(204).send();
});

module.exports = router;
