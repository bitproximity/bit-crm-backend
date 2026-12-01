-- 074 · Cuenta de Google principal elegible (la que sincroniza Google Calendar).
-- Antes la principal era siempre la primera que se conectó. Ahora se puede elegir en Mi perfil
-- («Hacer principal»). Deja mario@bitproximity.com como principal de Mario Ramos. Idempotente.
alter table gmail_connections add column if not exists is_primary boolean not null default false;

update gmail_connections gc
set is_primary = (lower(gc.email) = 'mario@bitproximity.com')
from team_members tm
where tm.id = gc.team_member_id and tm.email = 'mario@bitproximity.com';

-- Verificación: debe salir mario@bitproximity.com con es_principal = true
select gc.email, gc.is_primary as es_principal
from gmail_connections gc join team_members tm on tm.id = gc.team_member_id
where tm.email = 'mario@bitproximity.com' order by gc.is_primary desc;
