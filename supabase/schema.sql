-- ShadowLink v2 Supabase Schema
-- Run in the Supabase SQL Editor if setting up a fresh project.

create table if not exists public.short_links (
  id uuid primary key default gen_random_uuid(),
  slug text not null unique,
  target_url text not null,
  expires_at timestamptz null,
  is_permanent boolean not null default false,
  clicks bigint not null default 0,
  created_at timestamptz not null default now()
);

alter table public.short_links add column if not exists is_permanent boolean not null default false;

create index if not exists short_links_slug_idx on public.short_links (slug);
create index if not exists short_links_expires_at_idx on public.short_links (expires_at) where expires_at is not null;

-- Atomic click counter RPC used by netlify/edge-functions/redirect.ts
create or replace function public.increment_short_link_clicks(link_slug text)
returns void
language sql
security definer
as $$
  update public.short_links
  set clicks = clicks + 1
  where slug = link_slug;
$$;

-- Optional distributed rate-limit table (20 links / hour per hashed IP)
create table if not exists public.rate_limits (
  id uuid primary key default gen_random_uuid(),
  ip_hash text not null,
  created_at timestamptz not null default now()
);

create index if not exists rate_limits_ip_created_idx on public.rate_limits (ip_hash, created_at desc);
create index if not exists rate_limits_created_idx on public.rate_limits (created_at);

alter table public.short_links enable row level security;
alter table public.rate_limits enable row level security;

grant all on table public.short_links to service_role;
grant all on table public.rate_limits to service_role;
grant execute on function public.increment_short_link_clicks(text) to service_role;

do $$
begin
  if to_regclass('public.rate_limits_id_seq') is not null then
    execute 'grant all on sequence public.rate_limits_id_seq to service_role';
  end if;
end $$;

drop policy if exists "service_role full access short_links" on public.short_links;
create policy "service_role full access short_links"
  on public.short_links
  for all
  to service_role
  using (true)
  with check (true);

drop policy if exists "service_role full access rate_limits" on public.rate_limits;
create policy "service_role full access rate_limits"
  on public.rate_limits
  for all
  to service_role
  using (true)
  with check (true);
