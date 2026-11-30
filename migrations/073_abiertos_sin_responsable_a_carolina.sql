-- 073 · Tratos ABIERTOS sin responsable → Carolina Sánchez (29/11).
-- Al eliminar a Ana Espinel su nombre se borró de sus tratos y ya no se puede saber cuáles eran suyos,
-- así que se asignan a Carolina todos los abiertos sin responsable (incluye algunos que no eran de Ana).
-- Ganados y perdidos no se tocan.

-- 1) Cuántos son (antes de cambiar nada)
select count(*) as tratos_abiertos_sin_responsable from deals where status = 'abierto' and owner_id is null;

-- 2) Asignar a Carolina (solo si su perfil existe y está activo)
update deals d
set owner_id = tm.id, updated_at = now()
from team_members tm
where tm.id = 'd75d4c68-9140-4a05-baff-9094efeb6eed' and tm.active
  and d.status = 'abierto' and d.owner_id is null;

-- 3) Verificación: debe salir 0
select count(*) as quedan_sin_responsable from deals where status = 'abierto' and owner_id is null;
