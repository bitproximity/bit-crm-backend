-- 083 · Motor de Prospección (prospeccion.bitproximity.com)
-- Correr UNA vez en el SQL Editor del Supabase del CRM («CRM Bit»). Es idempotente.
--
-- engine_leads   : cada prospecto que entra al motor (de Apollo, Lusha, Google Maps o a mano),
--                  con su marca objetivo, estado, paso de secuencia y vínculo al CRM.
-- engine_touches : cada toque (email enviado, WhatsApp, LinkedIn, llamada, nota) y cada borrador
--                  generado con IA. Es el historial que evita contactar dos veces a la misma gente.
-- La configuración de marcas y cadencias vive en crm_settings (clave 'engine_brands').

create table if not exists engine_leads (
  id              uuid primary key default gen_random_uuid(),
  brand           text not null,                         -- bitmusic | bitwifi | bitagents | bitsignage | bitproximity
  source          text not null,                         -- apollo | lusha | places | manual | crm
  source_key      text,                                  -- id externo (apollo:xxx, lusha:xxx, places:xxx)
  first_name      text,
  last_name       text,
  title           text,
  email           text,
  phone           text,
  linkedin_url    text,
  company_name    text,
  company_domain  text,
  website         text,
  industry        text,
  city            text,
  country         text,
  address         text,
  rating          numeric,
  reviews         integer,
  maps_url        text,
  notes           text,
  status          text not null default 'nuevo',         -- nuevo | en_secuencia | respondio | reunion | descartado | ganado
  step            integer not null default 0,            -- próximo paso de la cadencia (0 = primer toque)
  next_touch_at   timestamptz default now(),
  last_touch_at   timestamptz,
  score           integer,                               -- 0-100, encaje con la marca
  owner_id        uuid references team_members(id) on delete set null,
  crm_contact_id  uuid,
  crm_company_id  uuid,
  crm_deal_id     uuid,
  raw             jsonb,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now()
);

create unique index if not exists engine_leads_brand_source_key_uq on engine_leads (brand, source_key) where source_key is not null;
create index if not exists engine_leads_brand_status_idx on engine_leads (brand, status);
create index if not exists engine_leads_next_touch_idx on engine_leads (next_touch_at) where status in ('nuevo', 'en_secuencia');
create index if not exists engine_leads_email_idx on engine_leads (lower(email));
create index if not exists engine_leads_company_idx on engine_leads (lower(company_name));

create table if not exists engine_touches (
  id          uuid primary key default gen_random_uuid(),
  lead_id     uuid not null references engine_leads(id) on delete cascade,
  channel     text not null,                             -- email | whatsapp | linkedin | llamada | nota
  kind        text not null default 'sent',              -- sent | draft | reply | note
  step        integer,
  subject     text,
  body        text,
  meta        jsonb,
  team_member_id uuid references team_members(id) on delete set null,
  created_at  timestamptz not null default now()
);
create index if not exists engine_touches_lead_idx on engine_touches (lead_id, created_at desc);
create index if not exists engine_touches_created_idx on engine_touches (created_at desc);

-- El backend usa service_role (salta RLS); esto bloquea cualquier otro acceso directo.
alter table engine_leads enable row level security;
alter table engine_touches enable row level security;
