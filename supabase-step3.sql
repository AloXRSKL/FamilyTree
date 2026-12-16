-- Family tree, step 3: invites, "this is me" card claims, and change history.
-- Run once after supabase-setup.sql: Supabase → SQL Editor → New query → paste all of this → Run.
-- Safe to run again. It adds columns, a table and triggers; it deletes nothing.

-- Members: who invited them, and which card on the tree is theirs.
alter table public.members add column if not exists person_id text references public.people (id) on delete set null;
alter table public.members add column if not exists name text not null default '';
alter table public.people  add column if not exists email text not null default '';

-- Members may link (or unlink) their own sign-in to a card, and remove an invite nobody has used.
drop policy if exists "members claim own card" on public.members;
create policy "members claim own card" on public.members for update to authenticated
  using (email = lower(auth.jwt() ->> 'email')) with check (email = lower(auth.jwt() ->> 'email'));
drop policy if exists "members remove members" on public.members;
create policy "members remove members" on public.members for delete to authenticated
  using (public.is_member() and email <> lower(auth.jwt() ->> 'email'));

-- Live updates for the members list too.
alter table public.members replica identity full;
do $$ begin
  alter publication supabase_realtime add table public.members;
exception when duplicate_object then null; end $$;

-- Change history: one row per change to a person or a tie.
-- Moving a card around is not recorded. Photos are kept only when a person is removed, so they can be restored.
create table if not exists public.history (
  id         bigserial primary key,
  at         timestamptz not null default now(),
  by_email   text,
  tx         bigint not null default txid_current(),
  tbl        text not null,
  action     text not null,
  row_id     text not null,
  old_row    jsonb,
  new_row    jsonb
);
create index if not exists history_at on public.history (at desc);
create index if not exists history_row on public.history (row_id);

create or replace function public.log_change() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  o jsonb := case when tg_op <> 'INSERT' then to_jsonb(old) end;
  n jsonb := case when tg_op <> 'DELETE' then to_jsonb(new) end;
begin
  if tg_table_name = 'people' then
    if tg_op = 'UPDATE' then
      -- ignore pure moves and bookkeeping
      if (o - 'x' - 'y' - 'updated_at' - 'updated_by') = (n - 'x' - 'y' - 'updated_at' - 'updated_by') then return null; end if;
      if o ->> 'photo' is distinct from n ->> 'photo' then
        o := jsonb_set(o, '{photo}', '"(old photo)"'); n := jsonb_set(n, '{photo}', '"(new photo)"');
      else
        o := o - 'photo'; n := n - 'photo';
      end if;
    elsif tg_op = 'INSERT' then
      n := n - 'photo';
    end if;
  end if;
  insert into public.history (by_email, tbl, action, row_id, old_row, new_row)
  values (auth.jwt() ->> 'email', tg_table_name, lower(tg_op), coalesce(n ->> 'id', o ->> 'id'), o, n);
  return null;
end $$;

drop trigger if exists people_history on public.people;
create trigger people_history after insert or update or delete on public.people for each row execute function public.log_change();
drop trigger if exists rels_history on public.rels;
create trigger rels_history after insert or update or delete on public.rels for each row execute function public.log_change();

alter table public.history enable row level security;
drop policy if exists "members read history" on public.history;
create policy "members read history" on public.history for select to authenticated using (public.is_member());
