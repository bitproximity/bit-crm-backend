-- 079 · Carga de 10 facturas emitidas (PDF enviados el 01/12/2026). Un solo bloque; si una ya existe
-- (misma empresa emisora + número) no se vuelve a crear, así que se puede correr dos veces.
--   Bithub SRL (República Dominicana, Bit Music, USD, sin impuesto, vencen 31/12/2026):
--     noviembre 2026: 100044 Tuco SAS 216 · 100045 Caleya, SAS 27 · 100046 Inversiones Blumaro 162 · 100047 Dominspec 81
--     diciembre 2026: 100048 Tuco SAS 216 · 100049 Caleya, SAS 27 · 100050 Inversiones Blumaro 162 · 100051 Dominspec 81
--     Fecha de emisión: la del mes del servicio (02/11 y 01/12). Varios PDF traen otra fecha impresa
--     (100045, 100047 y 100051 dicen 02/09/2026; 100050 dice 02/11/2026 siendo de diciembre).
--   Bit Paraguay EAS (USD, IVA 10 % incluido, 01/12/2026, vencen 31/12/2026), vinculadas a su trato:
--     001-001-0000008 UNICENTRO SA 148,50 (Servicio de Wifi Marketing) · 001-001-0000007 CARMEL S.A 33,00 (musicalización)
-- Todas quedan «pendiente».
do $$
declare
  r record;
  new_id uuid;
begin
  for r in
    select * from (values
      ('Bithub SRL','100044','2026-11-02','2026-12-31','Tuco SAS',            null::uuid, 216.00, 0.00, 'Arrendamiento de Software Musical Bit Music — noviembre 2026', 'Bit Music', 'NCF B0100000044'),
      ('Bithub SRL','100045','2026-11-02','2026-12-31','Caleya, SAS',         null,        27.00, 0.00, 'Arrendamiento de Software Musical Bit Music — noviembre 2026', 'Bit Music', 'NCF B0100000045 (el PDF dice fecha 02/09/2026)'),
      ('Bithub SRL','100046','2026-11-02','2026-12-31','Inversiones Blumaro', null,       162.00, 0.00, 'Arrendamiento de Software Musical Bit Music — noviembre 2026', 'Bit Music', 'NCF B0100000046'),
      ('Bithub SRL','100047','2026-11-02','2026-12-31','Dominspec',           null,        81.00, 0.00, 'Arrendamiento de Software Musical Bit Music — noviembre 2026', 'Bit Music', 'NCF B0100000047 (el PDF dice fecha 02/09/2026)'),
      ('Bithub SRL','100048','2026-12-01','2026-12-31','Tuco SAS',            null,       216.00, 0.00, 'Arrendamiento de Software Musical Bit Music — diciembre 2026', 'Bit Music', 'NCF B0100000048'),
      ('Bithub SRL','100049','2026-12-01','2026-12-31','Caleya, SAS',         null,        27.00, 0.00, 'Arrendamiento de Software Musical Bit Music — diciembre 2026', 'Bit Music', 'NCF B0100000049'),
      ('Bithub SRL','100050','2026-12-01','2026-12-31','Inversiones Blumaro', null,       162.00, 0.00, 'Arrendamiento de Software Musical Bit Music — diciembre 2026', 'Bit Music', 'NCF B0100000050 (el PDF dice fecha 02/11/2026)'),
      ('Bithub SRL','100051','2026-12-01','2026-12-31','Dominspec',           null,        81.00, 0.00, 'Arrendamiento de Software Musical Bit Music — diciembre 2026', 'Bit Music', 'NCF B0100000051 (el PDF dice fecha 02/09/2026)'),
      ('Bit Paraguay EAS','001-001-0000008','2026-12-01','2026-12-31','UNICENTRO SA', 'a778d009-bb60-413d-a6f2-ab5fa93c6f77'::uuid, 135.00, 13.50, 'Servicio de Wifi Marketing', 'Bit WiFi', 'Factura electrónica · CDC 01801693802001001000000822026120111497941774 · TC 6250'),
      ('Bit Paraguay EAS','001-001-0000007','2026-12-01','2026-12-31','CARMEL S.A',   '58bdbf20-5d46-42f1-8646-0417719d218e'::uuid,  30.00,  3.00, 'Servicios de musicalización de espacios comerciales', 'Bit Music', 'Factura electrónica · CDC 01801693802001001000000722026120111737050526 · TC 6280')
    ) as t(acct, num, issued, due, client, deal_id, net, tax, descr, product, note)
  loop
    if exists (select 1 from invoices i where i.source_account = r.acct and btrim(i.invoice_number) = r.num) then
      continue;
    end if;
    insert into invoices (invoice_number, source_account, external_source, external_id, client_name, deal_id, company_id,
                          currency, subtotal, tax, total, paid_amount, status, issue_date, due_date, notes)
    values (r.num, r.acct, 'manual', 'pdf:' || r.acct || ':' || r.num, r.client,
            (select d.id from deals d where d.id = r.deal_id),
            coalesce((select d.company_id from deals d where d.id = r.deal_id),
                     (select c.id from companies c where lower(btrim(c.name)) = lower(btrim(r.client)) order by c.created_at limit 1)),
            'USD', r.net, r.tax, r.net + r.tax, 0, 'pendiente', r.issued::date, r.due::date,
            'Cargada desde PDF el 01/12/2026 · ' || r.note)
    returning id into new_id;
    insert into invoice_line_items (invoice_id, product_id, description, quantity, unit_price)
    values (new_id, (select p.id from products p where p.name = r.product limit 1), r.descr, 1, r.net);
  end loop;
end $$;

-- Verificación: deben salir las 10, con su total, trato y empresa
select i.source_account, i.invoice_number, i.issue_date, i.client_name, i.total, i.status,
       (select name from companies c where c.id = i.company_id) as empresa,
       (select title from deals d where d.id = i.deal_id) as trato
from invoices i
where (i.source_account = 'Bithub SRL' and i.invoice_number between '100044' and '100051')
   or (i.source_account = 'Bit Paraguay EAS' and i.invoice_number in ('001-001-0000007', '001-001-0000008'))
order by i.source_account, i.invoice_number;
