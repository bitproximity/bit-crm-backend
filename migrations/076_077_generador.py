COUNTRY_PIPES = [('Bit Colombia','Colombia'),('Bit México','México'),('Bit Ecuador','Ecuador'),('Bit RD','República Dominicana'),('Bit Panamá','Panamá'),('Bit Paraguay','Paraguay'),('Bit Perú','Perú')]
ALL_COUNTRY_PIPES = [p for p,_ in COUNTRY_PIPES] + ['Bit LLC']
PROD = {
 'Bit WiFi':['bit wifi','venta de routers'],
 'Bit Music':['bit music','tivi- music','tivi music','tivi-music','venta de equipos android'],
 'Bit Signage':['bit signage','bit signage (digital signage)','venta de pantallas'],
 'Neomedia':['neomedia','cartelería digital (neomedia)'],
 'Bit Proximity':['email marketing','whatsapp marketing','whatsapp','loyalty','página web','pagina web','ecommerce','sms','notificaciones push','portal de smart links','qr codes','reservas','setup fee','comisiones (servicios profesionales)'],
}
PIPE = [('Bit WiFi','Bit WiFi','false'),('WiFi Marketing','Bit WiFi','false'),('Bit Music','Bit Music','false'),('Neomedia','Neomedia','false'),('Bit Signage','Bit Signage','false'),('Bit Proximity','Bit Proximity','false')] + [(p,'Bit Proximity','true') for p in ALL_COUNTRY_PIPES]
ACCT = [('Diana Sánchez','Ecuador'),('Mario Ramos','Ecuador'),('Mario Colombia','Colombia'),('Bit Colombia SAS','Colombia'),('Bit Paraguay EAS','Paraguay'),('Bithub SRL','República Dominicana'),('Bit México','México')]
PHONE = [('593','Ecuador'),('57','Colombia'),('507','Panamá'),('52','México'),('595','Paraguay'),('51','Perú'),('58','Venezuela'),('1809','República Dominicana'),('1829','República Dominicana'),('1849','República Dominicana'),('54','Argentina'),('56','Chile'),('506','Costa Rica'),('502','Guatemala'),('503','El Salvador'),('504','Honduras'),('591','Bolivia'),('598','Uruguay'),('34','España')]
q = lambda s: "'" + s.replace("'", "''") + "'"
vals = lambda rows: ',\n    '.join('(' + ', '.join(r) + ')' for r in rows)

CTE = f"""map_prod(prod, line) as (values
    {vals([(q(p), q(l)) for l, ps in PROD.items() for p in ps])}
  ),
  map_pipe(pipe, line, review) as (values
    {vals([(q(a), q(b), c) for a,b,c in PIPE])}
  ),
  plan as (
    select d.id as deal_id, d.stage_id, d.status, p.name as from_pipeline, d.company_id,
           nullif(btrim(d.product_line), '') as producto,
           coalesce(mp.line, case when nullif(btrim(d.product_line), '') is null then pp.line end) as to_line,
           (mp.line is null and nullif(btrim(d.product_line), '') is null and coalesce(pp.review, false)) as needs_review,
           case when d.currency = 'USD' or d.currency is null then coalesce(d.value, 0)
                else coalesce(d.value, 0) * (select rate_to_usd from exchange_rates r where r.currency = d.currency) end as usd
    from deals d
    join pipelines p on p.id = d.pipeline_id
    left join map_prod mp on mp.prod = lower(btrim(d.product_line))
    left join map_pipe pp on pp.pipe = p.name
  ),
  country_pipe(pipe, country) as (values
    {vals([(q(a), q(b)) for a,b in COUNTRY_PIPES])}
  ),
  acct_country(acct, country) as (values
    {vals([(q(a), q(b)) for a,b in ACCT])}
  ),
  phone_prefix(prefix, country) as (values
    {vals([(q(a), q(b)) for a,b in PHONE])}
  ),
  no_country as (select id from companies where nullif(btrim(country), '') is null),
  phones as (
    select c.id as company_id, regexp_replace(c.phone, '\\D', '', 'g') as digits, c.phone as raw from companies c join no_country n on n.id = c.id where c.phone ~ '^\\s*(\\+|00)'
    union all
    select k.company_id, regexp_replace(k.phone, '\\D', '', 'g'), k.phone from contacts k join no_country n on n.id = k.company_id where k.phone ~ '^\\s*(\\+|00)'
  ),
  cands as (
    select d.company_id, 1 as prio, 'pipeline de país' as fuente, cp.country
    from deals d join no_country n on n.id = d.company_id join pipelines p on p.id = d.pipeline_id join country_pipe cp on cp.pipe = p.name
    union all
    select i.company_id, 2, 'empresa que facturó', ac.country
    from invoices i join no_country n on n.id = i.company_id join acct_country ac on ac.acct = i.source_account
    union all
    select ph.company_id, 3, 'prefijo del teléfono', (
      select pp.country from phone_prefix pp
      where regexp_replace(ph.digits, '^00', '') like pp.prefix || '%' order by length(pp.prefix) desc limit 1)
    from phones ph
  ),
  by_prio as (
    select company_id, prio, min(fuente) as fuente, min(country) as country, count(distinct country) as n
    from cands where country is not null group by company_id, prio
  ),
  country_plan as (
    -- la fuente más confiable disponible; si esa fuente da dos países distintos, no se adivina
    select * from (select distinct on (company_id) * from by_prio order by company_id, prio) t where n = 1
  )"""

PREVIEW = f"""-- 076 · VISTA PREVIA (solo lectura) de la reorganización de pipelines. No cambia nada.
-- Pipelines por línea: Bit Proximity, Bit Music, Bit WiFi, Bit Signage, Neomedia. El país pasa a la empresa.
-- Bit Prospect (módulo de reuniones) no se toca.
-- Secciones:
--   1_mover     → de qué pipeline a cuál pasan los tratos (cantidad, abiertos, USD) y si quedan «a revisar»
--   2_se_queda  → tratos que NO se mueven (producto que no está en el mapa) — para decidir a mano
--   3_pais      → empresas sin país a las que se les completaría, por fuente y país
--   4_ocultar   → pipelines que quedarían vacíos y se ocultan
with {CTE}
select '1_mover' as seccion, from_pipeline as origen, to_line as destino,
       case when needs_review then 'a revisar (sin producto)' else coalesce(producto, '(por el pipeline)') end as detalle,
       count(*)::int as cantidad, count(*) filter (where status = 'abierto')::int as abiertos, round(sum(coalesce(usd, 0)))::bigint as usd
from plan where to_line is not null and to_line <> from_pipeline
group by 2, 3, 4
union all
select '2_se_queda', from_pipeline, from_pipeline, coalesce(producto, '(sin producto)'), count(*)::int, count(*) filter (where status = 'abierto')::int, round(sum(coalesce(usd, 0)))::bigint
from plan where to_line is null group by 2, 3, 4
union all
select '3_pais', fuente, country, null, count(*)::int, null, null from country_plan group by 2, 3
union all
select '4_ocultar', p.name, null, 'queda vacío', 0, null, null
from pipelines p
where p.name in ({', '.join(q(x) for x in ['WiFi Marketing'] + ALL_COUNTRY_PIPES)})
  and not exists (select 1 from plan where plan.from_pipeline = p.name and (plan.to_line is null or plan.to_line = p.name))
order by 1, 2, 3, 4;
"""

APPLY = f"""-- 077 · APLICAR la reorganización de pipelines (corre 076 antes y revisa la vista previa).
-- Es UN solo bloque (do $$ … $$): si algo falla, no cambia nada. Se puede volver a correr sin duplicar.
-- Qué hace:
--   1) Crea el pipeline «Bit Proximity» con las mismas etapas que «Bit Colombia».
--   2) Mueve cada trato al pipeline de su línea, a la etapa con el mismo nombre (si no hay, la primera).
--      Los de pipelines por país sin producto van a Bit Proximity y quedan «a revisar».
--   3) Completa el país de las empresas sin país: pipeline de país > empresa que facturó > prefijo del
--      teléfono. Si una fuente da dos países distintos, no se adivina.
--   4) Oculta WiFi Marketing y los pipelines por país que quedan vacíos (no se borran).
--   Todo queda registrado en la tabla pipeline_reorg_log (sirve para deshacer).
-- Bit Prospect (módulo de reuniones) no se toca.
create table if not exists pipeline_reorg_log (
  id bigserial primary key,
  run_at timestamptz not null default now(),
  kind text not null,               -- 'trato' | 'pais' | 'pipeline'
  deal_id text, company_id text,
  from_pipeline text, to_pipeline text,
  from_stage_id text, to_stage_id text,
  needs_review boolean default false,
  detail text,
  old_value text, new_value text
);

do $$
begin
  -- 1) Pipeline Bit Proximity
  insert into pipelines (name, position)
  select 'Bit Proximity', coalesce((select max(position) from pipelines), 0) + 1
  where not exists (select 1 from pipelines where name = 'Bit Proximity');

  insert into pipeline_stages (pipeline_id, name, position, color)
  select bp.id, s.name, s.position, s.color
  from pipelines bp
  join pipelines model on model.name = 'Bit Colombia'
  join pipeline_stages s on s.pipeline_id = model.id
  where bp.name = 'Bit Proximity'
    and not exists (select 1 from pipeline_stages x where x.pipeline_id = bp.id);

  -- 2) y 3) Calcular el plan una vez (antes de mover nada) y guardarlo
  drop table if exists _plan;
  create temp table _plan as
  with {CTE}
  select plan.*, tp.id as to_pipeline_id,
         coalesce(
           (select s.id from pipeline_stages s join pipeline_stages cur on cur.id = plan.stage_id
             where s.pipeline_id = tp.id and lower(btrim(s.name)) = lower(btrim(cur.name)) limit 1),
           (select s.id from pipeline_stages s where s.pipeline_id = tp.id order by s.position nulls last limit 1)
         ) as to_stage_id
  from plan join pipelines tp on tp.name = plan.to_line
  where plan.to_line is not null and plan.to_line <> plan.from_pipeline;

  drop table if exists _country;
  create temp table _country as
  with {CTE}
  select * from country_plan;

  insert into pipeline_reorg_log (kind, deal_id, company_id, from_pipeline, to_pipeline, from_stage_id, to_stage_id, needs_review, detail)
  select 'trato', deal_id::text, company_id::text, from_pipeline, to_line, stage_id::text, to_stage_id::text, needs_review, coalesce(producto, '(sin producto)')
  from _plan;

  update deals d
  set pipeline_id = p.to_pipeline_id, stage_id = p.to_stage_id, updated_at = now()
  from _plan p
  where d.id = p.deal_id and p.to_stage_id is not null;

  insert into pipeline_reorg_log (kind, company_id, detail, old_value, new_value)
  select 'pais', c.company_id::text, c.fuente, null, c.country from _country c;

  update companies co set country = c.country
  from _country c
  where co.id = c.company_id and nullif(btrim(co.country), '') is null;

  -- 4) Ocultar los pipelines que quedaron vacíos
  insert into pipeline_reorg_log (kind, from_pipeline, detail)
  select 'pipeline', p.name, 'ocultado (vacío)'
  from pipelines p
  where p.name in ({', '.join(q(x) for x in ['WiFi Marketing'] + ALL_COUNTRY_PIPES)})
    and not p.is_hidden
    and not exists (select 1 from deals d where d.pipeline_id = p.id);

  update pipelines p set is_hidden = true
  where p.name in ({', '.join(q(x) for x in ['WiFi Marketing'] + ALL_COUNTRY_PIPES)})
    and not exists (select 1 from deals d where d.pipeline_id = p.id);

  drop table if exists _plan;
  drop table if exists _country;
end $$;

-- Verificación: tratos por pipeline después del cambio, y lo registrado en esta corrida.
select 'tratos_por_pipeline' as que, p.name as pipeline, case when p.is_hidden then 'oculto' else 'visible' end as estado, count(d.id)::int as cantidad
from pipelines p left join deals d on d.pipeline_id = p.id group by p.name, p.is_hidden
union all
select 'registro', kind, coalesce(detail, ''), count(*)::int
from pipeline_reorg_log where run_at > now() - interval '10 minutes' and kind <> 'trato' group by kind, detail
union all
select 'registro', 'trato', case when needs_review then 'a revisar' else 'movido' end, count(*)::int
from pipeline_reorg_log where run_at > now() - interval '10 minutes' and kind = 'trato' group by needs_review
order by 1 desc, 2, 3;
"""
open('/home/claude/bit-crm-backend/migrations/076_vista_previa_reorganizacion.sql','w').write(PREVIEW)
open('/home/claude/bit-crm-backend/migrations/077_aplicar_reorganizacion.sql','w').write(APPLY)
