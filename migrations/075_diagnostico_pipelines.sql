-- 075 · DIAGNÓSTICO (solo lectura, no cambia nada) para reorganizar los pipelines:
-- un pipeline por línea (Bit Proximity, Bit Music, Bit WiFi, Bit Signage, Neomedia) y el país como campo.
-- Devuelve UNA tabla. Descárgala como CSV (botón «Download CSV» del editor SQL) y envíamela.
--
-- Secciones:
--   1_tratos     → tratos por pipeline × producto elegido × estado (cantidad y valor en USD)
--   2_faltantes  → por pipeline: tratos sin producto, sin empresa, sin país, sin industria
--   3_productos  → cada producto del catálogo y cuántos tratos lo usan (para decidir a qué línea va)
with rates as (
  select currency, rate_to_usd from exchange_rates
),
d as (
  select d.id, d.status, coalesce(nullif(btrim(d.product_line), ''), 'SIN PRODUCTO') as producto,
         p.name as pipeline, coalesce(p.is_hidden, false) as oculto,
         d.company_id, nullif(btrim(c.country), '') as pais, nullif(btrim(c.industry), '') as industria,
         case when d.currency = 'USD' or d.currency is null then coalesce(d.value, 0)
              else coalesce(d.value, 0) * r.rate_to_usd end as usd,
         (d.currency is not null and d.currency <> 'USD' and r.rate_to_usd is null) as sin_tasa
  from deals d
  join pipelines p on p.id = d.pipeline_id
  left join companies c on c.id = d.company_id
  left join rates r on r.currency = d.currency
)
select '1_tratos' as seccion, pipeline, producto, status as detalle,
       count(*)::int as tratos, round(sum(coalesce(usd, 0)))::bigint as valor_usd
from d group by pipeline, producto, status

union all
select '2_faltantes', pipeline, 'abiertos sin producto', 'abierto',
       count(*) filter (where status = 'abierto' and producto = 'SIN PRODUCTO')::int, null from d group by pipeline
union all
select '2_faltantes', pipeline, 'todos sin producto', 'todos',
       count(*) filter (where producto = 'SIN PRODUCTO')::int, null from d group by pipeline
union all
select '2_faltantes', pipeline, 'sin empresa', 'todos', count(*) filter (where company_id is null)::int, null from d group by pipeline
union all
select '2_faltantes', pipeline, 'empresa sin país', 'todos', count(*) filter (where company_id is not null and pais is null)::int, null from d group by pipeline
union all
select '2_faltantes', pipeline, 'empresa sin industria', 'todos', count(*) filter (where company_id is not null and industria is null)::int, null from d group by pipeline
union all
select '2_faltantes', pipeline, 'moneda sin tasa', 'todos', count(*) filter (where sin_tasa)::int, null from d group by pipeline
union all
select '2_faltantes', pipeline, 'pipeline oculto', 'todos', count(*)::int, null from d where oculto group by pipeline

union all
select '3_productos', null, pr.name, coalesce(pr.type, '') || ' · ' || coalesce(pr.billing_frequency, ''),
       (select count(*) from deals x where btrim(x.product_line) = pr.name)::int, null
from products pr

order by 1, 2 nulls first, 3, 4;
