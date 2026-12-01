-- 080 · Las facturas de Bithub SRL a Tuco SAS, Caleya SAS, Inversiones Blumaro y Dominspec son de Agape
-- (Burger King Dominicana): sus 4 razones sociales suman los USD 486 al mes del trato «Agape - Burger King
-- Dominicana» (Bit Music, ganado). Se vinculan todas (las de antes y las del 079) a la empresa Agape y a ese
-- trato, y Agape queda con país República Dominicana. No toca facturas que ya tengan otro trato.
-- Idempotente.
do $$
begin
  update invoices
  set company_id = '3db99f47-4096-4bd6-9011-a9fa2e8eff37',
      deal_id = 'faf458e0-a3a6-4fa4-9684-827d5dbcef64',
      updated_at = now()
  where source_account = 'Bithub SRL'
    and lower(regexp_replace(client_name, '[^a-zA-Z]', '', 'g')) in ('tucosas', 'caleyasas', 'inversionesblumaro', 'dominspec')
    and (deal_id is null or deal_id = 'faf458e0-a3a6-4fa4-9684-827d5dbcef64');

  update companies set country = 'República Dominicana'
  where id = '3db99f47-4096-4bd6-9011-a9fa2e8eff37' and nullif(btrim(country), '') is null;
end $$;

-- Verificación: facturas de Bithub de esas 4 razones sociales, por cliente, y a qué quedaron vinculadas
select i.client_name, count(*)::int as facturas, sum(i.total) as total_usd,
       min(i.invoice_number) as desde, max(i.invoice_number) as hasta,
       (select name from companies c where c.id = i.company_id) as empresa,
       (select title from deals d where d.id = i.deal_id) as trato
from invoices i
where i.source_account = 'Bithub SRL'
  and lower(regexp_replace(i.client_name, '[^a-zA-Z]', '', 'g')) in ('tucosas', 'caleyasas', 'inversionesblumaro', 'dominspec')
group by i.client_name, i.company_id, i.deal_id
order by 1;
