-- 085 — Índices para acelerar Facturación y listados (idempotente: se puede correr más de una vez).
-- Facturación recorre todas las facturas filtrando/ordenando por fecha de emisión, vencimiento y cuenta de origen,
-- y no había índices para eso (/api/invoices tardaba ~3 s y /api/invoices/summary ~2 s).
create extension if not exists pg_trgm;

create index if not exists idx_invoices_issue_date on invoices (issue_date desc, id);
create index if not exists idx_invoices_source_account on invoices (source_account);
create index if not exists idx_invoices_due_open on invoices (due_date) where status in ('pendiente', 'parcial');
create index if not exists idx_invoices_client_name_trgm on invoices using gin (client_name gin_trgm_ops);
create index if not exists idx_invoices_number_trgm on invoices using gin (invoice_number gin_trgm_ops);

-- Verificación: debe listar los 5 índices nuevos.
select indexname from pg_indexes where tablename = 'invoices' and indexname in (
  'idx_invoices_issue_date','idx_invoices_source_account','idx_invoices_due_open','idx_invoices_client_name_trgm','idx_invoices_number_trgm');
