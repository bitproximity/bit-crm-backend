-- 078 · Dos correcciones (30/11). Es un solo bloque: o se aplica todo o nada. Se puede correr dos veces.
--
-- 1) Facturas de la cuenta 1 de Alegra rotuladas «BitProximity LLC»: son de Mario Ramos como persona natural
--    en Colombia → «Mario Colombia» (el mismo nombre que ya tienen las «B2…» de esa cuenta). Stripe sigue
--    siendo BitProximity LLC y no se toca. Lo cobrado de esas facturas pasa de «Internacional» a Colombia.
-- 2) Etapas del pipeline Bit WiFi en el mismo orden que los demás:
--    Prospecto → Contactado → Demo agendada → Propuesta enviada → Negociación → Ganado → Perdido.
--    Solo cambia el orden de las columnas; los tratos se quedan en su etapa.
do $$
begin
  update invoices
  set source_account = 'Mario Colombia',
      notes = replace(notes, 'Importado de Alegra (BitProximity LLC)', 'Importado de Alegra (Mario Colombia)')
  where external_source = 'alegra:1' and source_account = 'BitProximity LLC';

  -- La base no admite dos etapas con la misma posición ni por un instante: primero se corren
  -- todas a posiciones temporales (1000+) y después se ponen en su lugar.
  update pipeline_stages s set position = s.position + 1000
  from pipelines p where p.id = s.pipeline_id and p.name = 'Bit WiFi';

  update pipeline_stages s
  set position = o.pos
  from pipelines p,
       (values ('prospecto', 1), ('contactado', 2), ('demo agendada', 3), ('propuesta enviada', 4),
               ('negociación', 5), ('ganado', 6), ('perdido', 7)) as o(name, pos)
  where p.id = s.pipeline_id and p.name = 'Bit WiFi' and lower(btrim(s.name)) = o.name;
end $$;

-- Verificación
select 'facturas' as que, source_account as detalle, count(*)::text as valor
from invoices where external_source in ('alegra:1', 'stripe') or source_account in ('BitProximity LLC', 'Mario Colombia')
group by source_account
union all
select 'etapas Bit WiFi', s.name, s.position::text
from pipeline_stages s join pipelines p on p.id = s.pipeline_id where p.name = 'Bit WiFi'
order by 1, 3;
