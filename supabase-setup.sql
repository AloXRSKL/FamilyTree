-- Family tree: database setup for Supabase.
-- Run once: Supabase dashboard → SQL Editor → New query → paste all of this → Run.
-- BEFORE RUNNING: replace YOUR-EMAIL@example.com near the bottom with the email you will sign in with.

-- Who may see and edit the tree. Signing in alone is not enough: your email must be on this list.
create table if not exists public.members (
  email      text primary key check (email = lower(email)),
  added_by   text,
  added_at   timestamptz not null default now()
);

-- One row per person. The photo is a small JPEG stored inline (about 20 KB each).
create table if not exists public.people (
  id          text primary key default gen_random_uuid()::text,
  name        text not null default '',
  gender      text not null default '' check (gender in ('male', 'female', '')),
  born        text not null default '',
  died        text not null default '',
  place       text not null default '',
  notes       text not null default '',
  photo       text not null default '',
  x           double precision not null default 0,
  y           double precision not null default 0,
  updated_at  timestamptz not null default now(),
  updated_by  text default (auth.jwt() ->> 'email')
);

-- Family ties. type 'parent': a is a parent of b. type 'spouse': a and b are partners.
create table if not exists public.rels (
  id    text primary key default gen_random_uuid()::text,
  type  text not null check (type in ('parent', 'spouse')),
  a     text not null references public.people (id) on delete cascade,
  b     text not null references public.people (id) on delete cascade,
  unique (type, a, b)
);

-- Stamp who changed a person last, and when.
create or replace function public.touch_person() returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  new.updated_by := auth.jwt() ->> 'email';
  return new;
end $$;
drop trigger if exists people_touch on public.people;
create trigger people_touch before update on public.people for each row execute function public.touch_person();

-- Is the signed-in person on the members list?
create or replace function public.is_member() returns boolean
language sql stable security definer set search_path = public as $$
  select exists (select 1 from public.members where email = lower(auth.jwt() ->> 'email'));
$$;
grant execute on function public.is_member() to authenticated;

-- Row level security: only members can read or change anything.
alter table public.members enable row level security;
alter table public.people  enable row level security;
alter table public.rels    enable row level security;

drop policy if exists "members read members" on public.members;
drop policy if exists "members add members"  on public.members;
create policy "members read members" on public.members for select to authenticated using (public.is_member());
create policy "members add members"  on public.members for insert to authenticated with check (public.is_member());

drop policy if exists "members use people" on public.people;
create policy "members use people" on public.people for all to authenticated using (public.is_member()) with check (public.is_member());

drop policy if exists "members use rels" on public.rels;
create policy "members use rels" on public.rels for all to authenticated using (public.is_member()) with check (public.is_member());

-- Live updates: send changes to everyone who has the tree open.
alter table public.people replica identity full;
alter table public.rels   replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.people;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.rels;
exception when duplicate_object then null; end $$;

-- The first member: you. Change this address before running.
insert into public.members (email, added_by) values (lower('YOUR-EMAIL@example.com'), 'setup')
on conflict (email) do nothing;
