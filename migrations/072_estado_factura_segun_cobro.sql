-- 072 · Facturas: el estado de cobro debe coincidir con lo cobrado.
-- Corrige las facturas no anuladas cuyo estado contradice sus montos (al 29/11 solo BP0006 de
-- Unicentro, Bit Paraguay: «pendiente» con USD 75 de 75 cobrados — en reportes ya contaba como cobrada).
-- Primero muestra cuáles cambian; luego las corrige. Idempotente.
select invoice_number, source_account, client_name, total, paid_amount, status as estado_actual,
       case when total > 0 and paid_amount >= total - 0.005 then 'pagada'
            when paid_amount > 0.005 then 'parcial' else 'pendiente' end as estado_correcto
from invoices
where status <> 'cancelada'
  and status <> case when total > 0 and paid_amount >= total - 0.005 then 'pagada'
                     when paid_amount > 0.005 then 'parcial' else 'pendiente' end;

update invoices
set status = case when total > 0 and paid_amount >= total - 0.005 then 'pagada'
                  when paid_amount > 0.005 then 'parcial' else 'pendiente' end,
    updated_at = now()
where status <> 'cancelada'
  and status <> case when total > 0 and paid_amount >= total - 0.005 then 'pagada'
                     when paid_amount > 0.005 then 'parcial' else 'pendiente' end;
