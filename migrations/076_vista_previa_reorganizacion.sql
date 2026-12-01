-- 076 · VISTA PREVIA (solo lectura) de la reorganización de pipelines. No cambia nada.
-- Pipelines por línea: Bit Proximity, Bit Music, Bit WiFi, Bit Signage, Neomedia. El país pasa a la empresa.
-- Bit Prospect (módulo de reuniones) no se toca.
-- Secciones:
--   1_mover     → de qué pipeline a cuál pasan los tratos (cantidad, abiertos, USD) y si quedan «a revisar»
--   2_se_queda  → tratos que NO se mueven (producto que no está en el mapa) — para decidir a mano
--   3_pais      → empresas sin país a las que se les completaría, por fuente y país
--   4_ocultar   → pipelines que quedarían vacíos y se ocultan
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
where p.name in ('WiFi Marketing', 'Bit Colombia', 'Bit México', 'Bit Ecuador', 'Bit RD', 'Bit Panamá', 'Bit Paraguay', 'Bit Perú', 'Bit LLC')
  and not exists (select 1 from plan where plan.from_pipeline = p.name and (plan.to_line is null or plan.to_line = p.name))
order by 1, 2, 3, 4;
