-- 077 · APLICAR la reorganización de pipelines (corre 076 antes y revisa la vista previa).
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
  with map_prod(prod, line) as (values
    ('bit wifi', 'Bit WiFi'),
    ('venta de routers', 'Bit WiFi'),
    ('bit music', 'Bit Music'),
    ('tivi- music', 'Bit Music'),
    ('tivi music', 'Bit Music'),
    ('tivi-music', 'Bit Music'),
    ('venta de equipos android', 'Bit Music'),
    ('bit signage', 'Bit Signage'),
    ('bit signage (digital signage)', 'Bit Signage'),
    ('venta de pantallas', 'Bit Signage'),
    ('neomedia', 'Neomedia'),
    ('cartelería digital (neomedia)', 'Neomedia'),
    ('email marketing', 'Bit Proximity'),
    ('whatsapp marketing', 'Bit Proximity'),
    ('whatsapp', 'Bit Proximity'),
    ('loyalty', 'Bit Proximity'),
    ('página web', 'Bit Proximity'),
    ('pagina web', 'Bit Proximity'),
    ('ecommerce', 'Bit Proximity'),
    ('sms', 'Bit Proximity'),
    ('notificaciones push', 'Bit Proximity'),
    ('portal de smart links', 'Bit Proximity'),
    ('qr codes', 'Bit Proximity'),
    ('reservas', 'Bit Proximity'),
    ('setup fee', 'Bit Proximity'),
    ('comisiones (servicios profesionales)', 'Bit Proximity')
  ),
  map_pipe(pipe, line, review) as (values
    ('Bit WiFi', 'Bit WiFi', false),
    ('WiFi Marketing', 'Bit WiFi', false),
    ('Bit Music', 'Bit Music', false),
    ('Neomedia', 'Neomedia', false),
    ('Bit Signage', 'Bit Signage', false),
    ('Bit Proximity', 'Bit Proximity', false),
    ('Bit Colombia', 'Bit Proximity', true),
    ('Bit México', 'Bit Proximity', true),
    ('Bit Ecuador', 'Bit Proximity', true),
    ('Bit RD', 'Bit Proximity', true),
    ('Bit Panamá', 'Bit Proximity', true),
    ('Bit Paraguay', 'Bit Proximity', true),
    ('Bit Perú', 'Bit Proximity', true),
    ('Bit LLC', 'Bit Proximity', true)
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
    ('Bit Colombia', 'Colombia'),
    ('Bit México', 'México'),
    ('Bit Ecuador', 'Ecuador'),
    ('Bit RD', 'República Dominicana'),
    ('Bit Panamá', 'Panamá'),
    ('Bit Paraguay', 'Paraguay'),
    ('Bit Perú', 'Perú')
  ),
  acct_country(acct, country) as (values
    ('Diana Sánchez', 'Ecuador'),
    ('Mario Ramos', 'Ecuador'),
    ('Mario Colombia', 'Colombia'),
    ('Bit Colombia SAS', 'Colombia'),
    ('Bit Paraguay EAS', 'Paraguay'),
    ('Bithub SRL', 'República Dominicana'),
    ('Bit México', 'México')
  ),
  phone_prefix(prefix, country) as (values
    ('593', 'Ecuador'),
    ('57', 'Colombia'),
    ('507', 'Panamá'),
    ('52', 'México'),
    ('595', 'Paraguay'),
    ('51', 'Perú'),
    ('58', 'Venezuela'),
    ('1809', 'República Dominicana'),
    ('1829', 'República Dominicana'),
    ('1849', 'República Dominicana'),
    ('54', 'Argentina'),
    ('56', 'Chile'),
    ('506', 'Costa Rica'),
    ('502', 'Guatemala'),
    ('503', 'El Salvador'),
    ('504', 'Honduras'),
    ('591', 'Bolivia'),
    ('598', 'Uruguay'),
    ('34', 'España')
  ),
  no_country as (select id from companies where nullif(btrim(country), '') is null),
  phones as (
    select c.id as company_id, regexp_replace(c.phone, '\D', '', 'g') as digits, c.phone as raw from companies c join no_country n on n.id = c.id where c.phone ~ '^\s*(\+|00)'
    union all
    select k.company_id, regexp_replace(k.phone, '\D', '', 'g'), k.phone from contacts k join no_country n on n.id = k.company_id where k.phone ~ '^\s*(\+|00)'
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
  )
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
  with map_prod(prod, line) as (values
    ('bit wifi', 'Bit WiFi'),
    ('venta de routers', 'Bit WiFi'),
    ('bit music', 'Bit Music'),
    ('tivi- music', 'Bit Music'),
    ('tivi music', 'Bit Music'),
    ('tivi-music', 'Bit Music'),
    ('venta de equipos android', 'Bit Music'),
    ('bit signage', 'Bit Signage'),
    ('bit signage (digital signage)', 'Bit Signage'),
    ('venta de pantallas', 'Bit Signage'),
    ('neomedia', 'Neomedia'),
    ('cartelería digital (neomedia)', 'Neomedia'),
    ('email marketing', 'Bit Proximity'),
    ('whatsapp marketing', 'Bit Proximity'),
    ('whatsapp', 'Bit Proximity'),
    ('loyalty', 'Bit Proximity'),
    ('página web', 'Bit Proximity'),
    ('pagina web', 'Bit Proximity'),
    ('ecommerce', 'Bit Proximity'),
    ('sms', 'Bit Proximity'),
    ('notificaciones push', 'Bit Proximity'),
    ('portal de smart links', 'Bit Proximity'),
    ('qr codes', 'Bit Proximity'),
    ('reservas', 'Bit Proximity'),
    ('setup fee', 'Bit Proximity'),
    ('comisiones (servicios profesionales)', 'Bit Proximity')
  ),
  map_pipe(pipe, line, review) as (values
    ('Bit WiFi', 'Bit WiFi', false),
    ('WiFi Marketing', 'Bit WiFi', false),
    ('Bit Music', 'Bit Music', false),
    ('Neomedia', 'Neomedia', false),
    ('Bit Signage', 'Bit Signage', false),
    ('Bit Proximity', 'Bit Proximity', false),
    ('Bit Colombia', 'Bit Proximity', true),
    ('Bit México', 'Bit Proximity', true),
    ('Bit Ecuador', 'Bit Proximity', true),
    ('Bit RD', 'Bit Proximity', true),
    ('Bit Panamá', 'Bit Proximity', true),
    ('Bit Paraguay', 'Bit Proximity', true),
    ('Bit Perú', 'Bit Proximity', true),
    ('Bit LLC', 'Bit Proximity', true)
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
    ('Bit Colombia', 'Colombia'),
    ('Bit México', 'México'),
    ('Bit Ecuador', 'Ecuador'),
    ('Bit RD', 'República Dominicana'),
    ('Bit Panamá', 'Panamá'),
    ('Bit Paraguay', 'Paraguay'),
    ('Bit Perú', 'Perú')
  ),
  acct_country(acct, country) as (values
    ('Diana Sánchez', 'Ecuador'),
    ('Mario Ramos', 'Ecuador'),
    ('Mario Colombia', 'Colombia'),
    ('Bit Colombia SAS', 'Colombia'),
    ('Bit Paraguay EAS', 'Paraguay'),
    ('Bithub SRL', 'República Dominicana'),
    ('Bit México', 'México')
  ),
  phone_prefix(prefix, country) as (values
    ('593', 'Ecuador'),
    ('57', 'Colombia'),
    ('507', 'Panamá'),
    ('52', 'México'),
    ('595', 'Paraguay'),
    ('51', 'Perú'),
    ('58', 'Venezuela'),
    ('1809', 'República Dominicana'),
    ('1829', 'República Dominicana'),
    ('1849', 'República Dominicana'),
    ('54', 'Argentina'),
    ('56', 'Chile'),
    ('506', 'Costa Rica'),
    ('502', 'Guatemala'),
    ('503', 'El Salvador'),
    ('504', 'Honduras'),
    ('591', 'Bolivia'),
    ('598', 'Uruguay'),
    ('34', 'España')
  ),
  no_country as (select id from companies where nullif(btrim(country), '') is null),
  phones as (
    select c.id as company_id, regexp_replace(c.phone, '\D', '', 'g') as digits, c.phone as raw from companies c join no_country n on n.id = c.id where c.phone ~ '^\s*(\+|00)'
    union all
    select k.company_id, regexp_replace(k.phone, '\D', '', 'g'), k.phone from contacts k join no_country n on n.id = k.company_id where k.phone ~ '^\s*(\+|00)'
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
  )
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
  where p.name in ('WiFi Marketing', 'Bit Colombia', 'Bit México', 'Bit Ecuador', 'Bit RD', 'Bit Panamá', 'Bit Paraguay', 'Bit Perú', 'Bit LLC')
    and not p.is_hidden
    and not exists (select 1 from deals d where d.pipeline_id = p.id);

  update pipelines p set is_hidden = true
  where p.name in ('WiFi Marketing', 'Bit Colombia', 'Bit México', 'Bit Ecuador', 'Bit RD', 'Bit Panamá', 'Bit Paraguay', 'Bit Perú', 'Bit LLC')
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
