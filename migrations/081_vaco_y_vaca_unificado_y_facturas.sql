-- 081 · (1) Unifica los tratos de Bit WiFi ganados de la empresa «Vaco y Vaca» en uno solo:
--          «Vaco y Vaca - Bit WiFi», USD 161 (lo que factura hoy al mes, 140 + IVA).
--          Se conserva d33d9304 (el de María Victoria Beltran) y se le pasan actividades, tareas, notas,
--          archivos, facturas, respuestas, etc. de los otros dos (9efe6b8e «Vaco y Vaca» 49 y
--          648115da «Vaco y Vaca El Recreo» 49), que luego se borran. Fecha de cierre: la más antigua.
--          No se tocan «Vaco y Vaca Bomboli» (otra empresa) ni el trato perdido.
--      (2) Vincula facturas a su trato y empresa:
--          ANTOISAFOOD CIA. LTDA.             → Vaco y Vaca - Bit WiFi
--          SOCIEDAD DE TURISMO SODETUR SAS    → Bit WiFi - Pizza Hut (Pizza Hut Ecuador)
--          Kentucky Foods Group Ltd. (Stripe) → KFC República Dominicana (Bit Music)
--          Solo las que no tienen trato o ya tienen ese. Un solo bloque; idempotente.
do $$
declare
  keep uuid := 'd33d9304-01e4-407c-99fe-f7dcab111980';
  dups uuid[] := array['9efe6b8e-5fd1-42f7-893a-ca376fe5a1c2', '648115da-1b78-4d0b-bbcc-ba5d9d17625e']::uuid[];
  r record;
  first_close timestamptz;
begin
  if exists (select 1 from deals where id = any(dups)) then
    select min(closed_at) into first_close from deals where id = keep or id = any(dups);
    -- Todo lo que apunta a los duplicados pasa al que se conserva (cualquier tabla con FK a deals)
    for r in
      select c.conrelid::regclass as tbl, a.attname as col
      from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
      where c.contype = 'f' and c.confrelid = 'public.deals'::regclass and array_length(c.conkey, 1) = 1
    loop
      begin
        execute format('update %s set %I = $1 where %I = any($2)', r.tbl, r.col, r.col) using keep, dups;
      exception when unique_violation then
        -- ya existe el mismo registro en el trato que se conserva: se deja el del duplicado (se va con él)
        raise notice 'sin mover (ya existía en el principal): %.%', r.tbl, r.col;
      end;
    end loop;
    -- campos personalizados del trato (no tienen FK): los que el principal no tenga
    update custom_field_values v set entity_id = keep
    where v.entity_id = any(dups)
      and not exists (select 1 from custom_field_values x where x.entity_id = keep and x.field_id = v.field_id);
    delete from custom_field_values where entity_id = any(dups);
    delete from deals where id = any(dups);
    update deals set title = 'Vaco y Vaca - Bit WiFi', value = 161, currency = 'USD',
                     closed_at = coalesce(first_close, closed_at), updated_at = now()
    where id = keep;
  else
    update deals set title = 'Vaco y Vaca - Bit WiFi', value = 161, currency = 'USD', updated_at = now() where id = keep;
  end if;

  update invoices i set deal_id = keep, company_id = (select company_id from deals where id = keep), updated_at = now()
  where i.client_name ilike 'ANTOISAFOOD%' and (i.deal_id is null or i.deal_id = keep);

  update invoices i set deal_id = '762dacd8-4774-4f7a-aca7-304be26a7eb5',
         company_id = (select company_id from deals where id = '762dacd8-4774-4f7a-aca7-304be26a7eb5'), updated_at = now()
  where i.client_name ilike '%SODETUR%' and (i.deal_id is null or i.deal_id = '762dacd8-4774-4f7a-aca7-304be26a7eb5');

  update invoices i set deal_id = '45687238-be52-497f-bd78-5d45391ecd66',
         company_id = (select company_id from deals where id = '45687238-be52-497f-bd78-5d45391ecd66'), updated_at = now()
  where i.client_name ilike 'Kentucky Foods%' and (i.deal_id is null or i.deal_id = '45687238-be52-497f-bd78-5d45391ecd66');
end $$;

-- Verificación
select 'trato' as que, d.title as detalle, d.value::text as valor, (select count(*) from deals x where x.id in ('9efe6b8e-5fd1-42f7-893a-ca376fe5a1c2', '648115da-1b78-4d0b-bbcc-ba5d9d17625e'))::text as duplicados_que_quedan
from deals d where d.id = 'd33d9304-01e4-407c-99fe-f7dcab111980'
union all
select 'facturas', i.client_name, count(*)::text || ' facturas · USD ' || round(sum(i.total))::text,
       coalesce((select title from deals d where d.id = i.deal_id), 'SIN TRATO')
from invoices i
where i.client_name ilike 'ANTOISAFOOD%' or i.client_name ilike '%SODETUR%' or i.client_name ilike 'Kentucky Foods%'
group by i.client_name, i.deal_id
order by 1 desc, 2;
