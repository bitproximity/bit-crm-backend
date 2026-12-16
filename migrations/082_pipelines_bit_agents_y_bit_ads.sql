-- 082 · Nuevos pipelines «Bit Agents» y «Bit Ads» (16/12/2026) con las mismas etapas de siempre:
--   Prospecto → Contactado → Demo agendada → Propuesta enviada → Negociación → Ganado → Perdido.
-- Es un solo bloque y se puede correr dos veces: si el pipeline ya existe no lo duplica, solo completa
-- las etapas que le falten. Los pipelines nuevos quedan al final del selector.
do $$
declare
  nombre text;
  pid uuid;
  siguiente int;
  etapa record;
begin
  foreach nombre in array array['Bit Agents', 'Bit Ads'] loop
    select id into pid from pipelines where lower(btrim(name)) = lower(nombre) limit 1;
    if pid is null then
      select coalesce(max(position), -1) + 1 into siguiente from pipelines;
      insert into pipelines (name, position) values (nombre, siguiente) returning id into pid;
    end if;

    for etapa in
      select * from (values ('Prospecto', 1), ('Contactado', 2), ('Demo agendada', 3), ('Propuesta enviada', 4),
                            ('Negociación', 5), ('Ganado', 6), ('Perdido', 7)) as e(name, pos)
    loop
      if not exists (select 1 from pipeline_stages where pipeline_id = pid and lower(btrim(name)) = lower(etapa.name)) then
        insert into pipeline_stages (pipeline_id, name, position) values (pid, etapa.name, etapa.pos);
      end if;
    end loop;
  end loop;
end $$;

-- Verificación: deben salir 7 etapas por pipeline, en orden
select p.name as pipeline, p.position as orden_pipeline, s.position as etapa_n, s.name as etapa
from pipelines p join pipeline_stages s on s.pipeline_id = p.id
where p.name in ('Bit Agents', 'Bit Ads', 'Bit Music')
order by p.name, s.position;
