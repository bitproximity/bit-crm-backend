-- 073 · Bit Prospect: las reuniones/registros de Ana Espinel pasan a Carolina Sánchez (29/11).
-- Solo toca Bit Prospect (tabla b2b_records). Los tratos de los pipelines NO se tocan.
-- Se reconocen por el campo «Ejecutivo» (Ana, Ana Espinel, Ana Gabriela…), que se conservó al
-- eliminarla. Los registros que no tenían «Ejecutivo» y solo estaban a su nombre como creadora
-- ya no se pueden identificar (salen como «Sin asignar»): el paso 1 los cuenta.

-- 1) Qué se va a mover
select
  count(*) filter (where lower(btrim(executive)) ~ '^ana( |$)') as de_ana_a_carolina,
  count(*) filter (where (executive is null or btrim(executive) = '') and created_by is null) as sin_asignar_no_identificables
from b2b_records;

-- 2) Pasar a Carolina
update b2b_records
set executive = 'Carolina Sánchez',
    created_by = coalesce(created_by, 'd75d4c68-9140-4a05-baff-9094efeb6eed'),
    updated_at = now()
where lower(btrim(executive)) ~ '^ana( |$)'
  and exists (select 1 from team_members where id = 'd75d4c68-9140-4a05-baff-9094efeb6eed' and active);

-- 3) Verificación: debe salir 0
select count(*) as quedan_de_ana from b2b_records where lower(btrim(executive)) ~ '^ana( |$)';
