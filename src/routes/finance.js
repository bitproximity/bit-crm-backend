const express = require('express');
const supabase = require('../config/supabase');
const { fetchAll } = require('../utils/fetchAll');
const { memo } = require('../utils/memo');
const { requireAuth, requireRole } = require('../middleware/auth');
const { requirePage } = require('../middleware/pagePermissions');
const { todayInTz, dateInTz } = require('../utils/businessDate');
const { computeFinance } = require('../utils/financeMetrics');
const { buildReconciliation, applyAutoLinks, loadData } = require('../utils/invoiceLinker');

const router = express.Router();
router.use(requireAuth);
// Son cifras de facturación y cobranza: las ve quien puede ver Facturación (admin, salvo que se la bloqueen).
router.use(requirePage('facturacion'));

// POST /api/finance/weekly-digest/send — me envía ahora el resumen semanal (el automático sale los lunes 8:00)
router.post('/weekly-digest/send', async (req, res) => {
  try {
    const { loadWeeklyDigest, sendDigestTo } = require('../utils/weeklyDigest');
    if (!req.teamMember.email) return res.status(400).json({ error: 'Tu usuario no tiene correo.' });
    const digest = await loadWeeklyDigest();
    const r = await sendDigestTo(req.teamMember, digest);
    if (!r.ok) return res.status(502).json({ error: `No se pudo enviar el correo: ${r.error}` });
    res.json({ sent: true, to: req.teamMember.email, week: digest.week });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// GET /api/finance — métricas del CEO, todo en USD (ventas, facturado, cobranza, líderes, velocidad, conciliación).
// GET /api/finance?line=Bit WiFi — métricas del CEO, todo en USD. Con `line` (una de las cinco líneas) se filtra
// todo: tratos por su pipeline y facturas por su trato o, sin trato, por el producto de su detalle.
router.get('/', async (req, res) => {
  try {
    const { LINES, lineOfDeal, lineOfInvoice } = require('../utils/businessLines');
    const line = LINES.find((l) => l.toLowerCase() === String(req.query.line || '').trim().toLowerCase()) || null;
    const base = await memo('finance:data', 20000, async () => {
      const today = todayInTz();
      const oneYearAgo = dateInTz(new Date(Date.now() - 400 * 86400000));
      const [inv, pay, dls, rates, data, lines, prods] = await Promise.all([
        fetchAll(supabase.from('invoices').select('id, invoice_number, client_name, company_id, deal_id, total, paid_amount, currency, status, issue_date, due_date, source_account, companies(name)')),
        fetchAll(supabase.from('invoice_payments').select('invoice_id, amount, paid_at').gte('paid_at', `${oneYearAgo}T00:00:00Z`)),
        fetchAll(supabase.from('deals').select('id, title, value, currency, status, company_id, created_at, closed_at, product_line, pipelines(name), companies(country)')),
        supabase.from('exchange_rates').select('*'),
        loadData(),
        fetchAll(supabase.from('invoice_line_items').select('id, invoice_id, description, quantity, unit_price')),
        supabase.from('products').select('id, name'),
      ]);
      const failed = [inv, pay, dls, lines].find((r) => r.error);
      if (failed) throw new Error(failed.error.message);
      const reconciliation = buildReconciliation({ ...data, year: today.slice(0, 4) });
      // Línea de cada factura (una vez por carga)
      const { productFromText } = require('../utils/revenueBreakdown');
      const catalog = (prods.data || []).map((p) => ({ name: p.name, key: String(p.name || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase() })).filter((p) => p.key.length >= 4);
      const dealsById = new Map((dls.data || []).map((d) => [d.id, d]));
      const linesByInvoice = new Map();
      for (const l of lines.data || []) { if (!linesByInvoice.has(l.invoice_id)) linesByInvoice.set(l.invoice_id, []); linesByInvoice.get(l.invoice_id).push(l); }
      const invoices = (inv.data || []).map((i) => ({ ...i, line: lineOfInvoice(i, { dealsById, linesByInvoice, productFromText, catalog }) }));
      return { today, invoices, payments: pay.data || [], deals: dls.data || [], rates: rates.data || [], reconciliation };
    });
    const pick = (arr, fn) => (line ? arr.filter(fn) : arr);
    const invoices = pick(base.invoices, (i) => i.line === line);
    const ids = new Set(invoices.map((i) => i.id));
    const body = computeFinance({
      invoices,
      payments: pick(base.payments, (p) => ids.has(p.invoice_id)),
      deals: pick(base.deals.filter((d) => d.status === 'ganado'), (d) => lineOfDeal(d) === line),
      rates: base.rates, today: base.today,
      reconciliation: line ? null : base.reconciliation,
    });
    const unassigned = base.invoices.filter((i) => i.line === 'Sin línea' && String(i.issue_date || '').startsWith(base.today.slice(0, 4)));
    res.json({ ...body, filter: { line, lines: LINES, invoices_without_line_ytd: unassigned.length } });
  } catch (err) {
    res.status(500).json({ error: `No se pudieron calcular las métricas financieras: ${err.message}` });
  }
});

// GET /api/finance/reconciliation?year= — facturas sin trato (con sugerencia) y tratos ganados sin facturar.
router.get('/reconciliation', async (req, res) => {
  try {
    const year = /^\d{4}$/.test(String(req.query.year || '')) ? req.query.year : todayInTz().slice(0, 4);
    const data = await loadData();
    res.json(buildReconciliation({ ...data, year }));
  } catch (err) {
    res.status(500).json({ error: `No se pudo calcular la conciliación: ${err.message}` });
  }
});

// POST /api/finance/auto-link  { dry_run? } — vincula las facturas cuyo trato es casi seguro (confianza alta).
router.post('/auto-link', requireRole('admin'), async (req, res) => {
  try {
    res.json(await applyAutoLinks({ dryRun: !!req.body?.dry_run, actorId: req.teamMember.id }));
  } catch (err) {
    res.status(500).json({ error: `No se pudieron vincular las facturas: ${err.message}` });
  }
});

module.exports = router;
