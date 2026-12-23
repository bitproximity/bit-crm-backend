-- 083 · Vincula a su empresa las facturas que no tienen (company_id nulo) por NOMBRE del cliente.
--       Regla conservadora: solo si el nombre normalizado (sin tildes, mayúsculas, puntuación ni sufijos
--       legales como SAS / S.A. / CIA LTDA / LLC / INC / SRL / S.A. DE C.V.) coincide con UNA sola empresa.
--       Si hay 0 o 2+ coincidencias no se toca (queda en la lista de «sin coincidencia» de abajo).
--       No cambia tratos. Idempotente: se puede correr de nuevo sin riesgo.
--       Efecto: el ingreso se atribuye al país de la empresa en Métricas (hoy cae al país de quien facturó).
create or replace function pg_temp.nname(t text) returns text language sql immutable as $$
  select trim(regexp_replace(
    regexp_replace(
      regexp_replace(
        translate(lower(coalesce(t, '')), 'áàäâãéèëêíìïîóòöôõúùüûñç', 'aaaaaeeeeiiiiooooouuuunc'),
        '[^a-z0-9 ]', ' ', 'g'),
      '\m(sas|s a s|sa de cv|s a de c v|s a|sa|cia ltda|cia|ltda|llc|inc|srl|sac|s a c|eas|corp|ca|c a|rca|r c a|ph|propiedad horizontal)\M', ' ', 'g'),
    '\s+', ' ', 'g'))
$$;

do $$
declare n_before int; n_after int;
begin
  select count(*) into n_before from invoices where company_id is null;

  with cand as (
    select i.id as invoice_id, c.id as company_id,
           count(*) over (partition by i.id) as matches
    from invoices i
    join companies c on pg_temp.nname(c.name) = pg_temp.nname(i.client_name) and pg_temp.nname(c.name) <> ''
    where i.company_id is null and coalesce(i.client_name, '') <> ''
  )
  update invoices i set company_id = cand.company_id, updated_at = now()
  from cand
  where cand.invoice_id = i.id and cand.matches = 1;

  select count(*) into n_after from invoices where company_id is null;
  raise notice 'Facturas sin empresa: % → % (vinculadas: %)', n_before, n_after, n_before - n_after;
end $$;

-- Verificación 1: lo que sigue sin empresa, agrupado por nombre de cliente (revisar a mano o crear la empresa)
select client_name, count(*) as facturas, round(sum(total))::int as total_moneda_original, min(currency) as moneda
from invoices where company_id is null
group by client_name order by facturas desc, client_name;

-- Verificación 2: total de facturas con y sin empresa
select count(*) filter (where company_id is not null) as con_empresa,
       count(*) filter (where company_id is null) as sin_empresa
from invoices;
