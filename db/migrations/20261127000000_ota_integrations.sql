-- =====================================================================
-- GrowthOps OTA integration schema (Postgres / Supabase)            DRAFT
-- =====================================================================
-- STATUS: written WITHOUT access to the existing GrowthOps schema.
-- Before applying:
--   1. Replace `public.organizations`, `public.properties` and
--      `public.organization_members (organization_id, user_id, role)` with the
--      real table / column names.
--   2. If GrowthOps already has guests / conversations / messages /
--      reservations tables, add the `integration_id` + `external_*` columns
--      and unique indexes below to THOSE tables instead of creating the
--      `ota_*` copies (do not run two inboxes).
--   3. Review RLS policies against the existing strategy.
--
-- Guarantees enforced here (mirrored by InMemoryOtaRepository + tests):
--   * tenant isolation: every row carries organization_id, and composite FKs
--     (x_id, organization_id) make it impossible to attach a row to another
--     tenant's integration/property
--   * idempotency: UNIQUE (integration_id, external_*_id)
--   * one active GrowthOps tenant per provider property:
--     UNIQUE (provider, environment, external_property_id) WHERE status <> 'DISCONNECTED'
--   * secrets: ota_integration_credentials has RLS on and NO policies, so only
--     the service role can read it; values are AES-256-GCM ciphertext.
-- =====================================================================

begin;

-- ---------- helpers ---------------------------------------------------
create or replace function public.ota_is_org_member(org uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.organization_members m
                 where m.organization_id = org and m.user_id = auth.uid());
$$;

create or replace function public.ota_is_org_admin(org uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.organization_members m
                 where m.organization_id = org and m.user_id = auth.uid()
                   and m.role in ('owner', 'admin'));
$$;

-- Composite-key targets so child rows can be pinned to the same tenant.
create unique index if not exists properties_id_org_uq on public.properties (id, organization_id);

-- ---------- integrations ---------------------------------------------
create table if not exists public.ota_integrations (
  id                      uuid primary key default gen_random_uuid(),
  organization_id         uuid not null references public.organizations(id) on delete cascade,
  property_id             uuid not null,
  provider                text not null check (provider in ('BOOKING_COM', 'CHANNEX')),
  environment             text not null check (environment in ('TEST', 'PRODUCTION', 'MOCK')),
  external_property_id    text not null check (external_property_id ~ '^([0-9]{1,12}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$'),
  external_property_name  text,
  status                  text not null default 'PENDING' check (status in ('PENDING','CONNECTED','DISCONNECTED','ERROR')),
  capabilities            text[] not null default '{}',
  connection_types        text[] not null default '{}',
  credential_ref          text,              -- e.g. 'platform:BOOKING_COM:TEST'; never the secret itself
  last_successful_sync_at timestamptz,
  last_health_check_at    timestamptz,
  last_error              jsonb,             -- {category, message, at, providerRequestId} – sanitized only
  created_at              timestamptz not null default now(),
  updated_at              timestamptz not null default now(),
  foreign key (property_id, organization_id) references public.properties (id, organization_id) on delete cascade,
  unique (id, organization_id),
  unique (property_id, provider, environment)
);
create unique index if not exists ota_integrations_one_tenant_per_external_property
  on public.ota_integrations (provider, environment, external_property_id)
  where status <> 'DISCONNECTED';

-- ---------- credentials (service role only) ----------------------------
create table if not exists public.ota_integration_credentials (
  integration_id   uuid primary key,
  organization_id  uuid not null,
  ciphertext       text not null,          -- 'v1:<iv>:<tag>:<ct>' from encryptSecret(), AAD = integration_id
  key_version      int  not null default 1,
  created_at       timestamptz not null default now(),
  rotated_at       timestamptz,
  foreign key (integration_id, organization_id) references public.ota_integrations (id, organization_id) on delete cascade
);

-- ---------- guests ------------------------------------------------------
create table if not exists public.ota_guests (
  id                       uuid primary key default gen_random_uuid(),
  organization_id          uuid not null,
  integration_id           uuid not null,
  external_guest_key       text not null,  -- 'reservation:<id>' | 'participant:<id>'
  external_participant_id  text,
  first_name               text,
  last_name                text,
  display_name             text,
  email                    text,           -- Booking.com supplies an alias address
  phone                    text,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  foreign key (integration_id, organization_id) references public.ota_integrations (id, organization_id) on delete cascade,
  unique (integration_id, external_guest_key),
  unique (id, organization_id)
);

-- ---------- reservations -----------------------------------------------
create table if not exists public.ota_reservations (
  id                    uuid primary key default gen_random_uuid(),
  organization_id       uuid not null,
  integration_id        uuid not null,
  guest_id              uuid,
  external_booking_id   text not null,
  external_property_id  text not null,
  status                text not null check (status in ('CONFIRMED','MODIFIED','CANCELLED')),
  check_in              date,
  check_out             date,
  rooms                 jsonb not null default '[]',
  total_amount          numeric(14,4),
  total_currency        char(3),
  comments              text,
  ota_name              text,              -- originating OTA, e.g. 'Booking.com' (via Channex)
  ota_reservation_code  text,
  revision              int not null default 1,
  fingerprint           text not null,     -- sha256 of normalized payload; equal => duplicate event
  provider_created_at   text,
  provider_updated_at   text,
  cancelled_at          timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  foreign key (integration_id, organization_id) references public.ota_integrations (id, organization_id) on delete cascade,
  foreign key (guest_id, organization_id) references public.ota_guests (id, organization_id),
  unique (integration_id, external_booking_id),
  unique (id, organization_id),
  check (status = 'CANCELLED' or (check_in is not null and check_out > check_in))
);

-- ---------- conversations ----------------------------------------------
create table if not exists public.ota_conversations (
  id                         uuid primary key default gen_random_uuid(),
  organization_id            uuid not null,
  integration_id             uuid not null,
  external_conversation_id   text not null,
  conversation_type          text not null check (conversation_type in ('RESERVATION','PRE_RESERVATION')),
  external_reservation_id    text,
  reservation_id             uuid,
  guest_id                   uuid,
  channel                    text not null default 'BOOKING_COM',
  last_message_at            timestamptz,
  created_at                 timestamptz not null default now(),
  updated_at                 timestamptz not null default now(),
  foreign key (integration_id, organization_id) references public.ota_integrations (id, organization_id) on delete cascade,
  foreign key (reservation_id, organization_id) references public.ota_reservations (id, organization_id),
  foreign key (guest_id, organization_id) references public.ota_guests (id, organization_id),
  unique (integration_id, external_conversation_id),
  unique (id, organization_id)
);

-- ---------- messages ----------------------------------------------------
create table if not exists public.ota_messages (
  id                    uuid primary key default gen_random_uuid(),
  organization_id       uuid not null,
  integration_id        uuid not null,
  conversation_id       uuid not null,
  external_message_id   text,             -- null only while an outbound message is PENDING
  direction             text not null check (direction in ('INBOUND','OUTBOUND')),
  sender_type           text not null check (sender_type in ('GUEST','PROPERTY','SYSTEM')),
  sender_external_id    text,
  sender_name           text,
  content               text not null,
  message_type          text,
  sent_at               timestamptz not null,
  attachment_ids        text[] not null default '{}',
  is_redacted           boolean not null default false,
  delivery_status       text not null check (delivery_status in ('RECEIVED','PENDING','SENT','FAILED','UNKNOWN')),
  failure               jsonb,            -- sanitized {category, message, retryable}
  idempotency_key       text,
  created_by_user_id    uuid,
  provider_accepted_at  timestamptz,
  created_at            timestamptz not null default now(),
  updated_at            timestamptz not null default now(),
  foreign key (integration_id, organization_id) references public.ota_integrations (id, organization_id) on delete cascade,
  foreign key (conversation_id, organization_id) references public.ota_conversations (id, organization_id) on delete cascade
);
create unique index if not exists ota_messages_external_uq on public.ota_messages (integration_id, external_message_id) where external_message_id is not null;
create unique index if not exists ota_messages_idempotency_uq on public.ota_messages (conversation_id, idempotency_key) where idempotency_key is not null;
create index if not exists ota_messages_conv_sent_idx on public.ota_messages (conversation_id, sent_at);

-- ---------- sync runs ---------------------------------------------------
create table if not exists public.ota_sync_runs (
  id               uuid primary key default gen_random_uuid(),
  organization_id  uuid not null,
  integration_id   uuid not null,
  kind             text not null check (kind in ('RESERVATIONS','MESSAGES')),
  counts           jsonb not null,
  created_at       timestamptz not null default now(),
  foreign key (integration_id, organization_id) references public.ota_integrations (id, organization_id) on delete cascade
);

-- ---------- RLS ---------------------------------------------------------
alter table public.ota_integrations            enable row level security;
alter table public.ota_integration_credentials enable row level security;  -- no policies: service role only
alter table public.ota_guests                  enable row level security;
alter table public.ota_reservations            enable row level security;
alter table public.ota_conversations           enable row level security;
alter table public.ota_messages                enable row level security;
alter table public.ota_sync_runs               enable row level security;

alter table public.ota_integration_credentials force row level security;

create policy ota_integrations_select on public.ota_integrations for select to authenticated using (public.ota_is_org_member(organization_id));
-- Writes go through the backend (OTAManager) which validates environment + provider;
-- browsers do not write integration rows directly.

create policy ota_guests_select        on public.ota_guests        for select to authenticated using (public.ota_is_org_member(organization_id));
create policy ota_reservations_select  on public.ota_reservations  for select to authenticated using (public.ota_is_org_member(organization_id));
create policy ota_conversations_select on public.ota_conversations for select to authenticated using (public.ota_is_org_member(organization_id));
create policy ota_messages_select      on public.ota_messages      for select to authenticated using (public.ota_is_org_member(organization_id));
create policy ota_sync_runs_select     on public.ota_sync_runs     for select to authenticated using (public.ota_is_org_member(organization_id));

revoke all on public.ota_integration_credentials from anon, authenticated;

commit;
