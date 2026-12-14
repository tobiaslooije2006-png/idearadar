-- IdeaRadar: eenmalig plakken in Supabase → SQL Editor → Run.
-- Maakt één tabel met documenten (ideeën, posts, claims, bestellingen, voortgang per gebruiker).

create table if not exists public.ir_docs (
  path text primary key,
  col text not null,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);
create index if not exists ir_docs_col on public.ir_docs(col);
alter table public.ir_docs enable row level security;

-- Wie is beheerder (jouw e-mailadres)
create or replace function public.ir_is_owner() returns boolean language sql stable as $$
  select coalesce(lower(auth.jwt()->>'email'),'') in ('tobiaslooije2006@gmail.com')
$$;

drop policy if exists ir_read_public on public.ir_docs;
drop policy if exists ir_read_own on public.ir_docs;
drop policy if exists ir_write_owner on public.ir_docs;
drop policy if exists ir_claims on public.ir_docs;
drop policy if exists ir_orders on public.ir_docs;
drop policy if exists ir_user_state on public.ir_docs;

-- Iedereen (ook zonder account) mag ideeën, posts en claims lezen
create policy ir_read_public on public.ir_docs for select using (col in ('ideas','proof','claims'));
-- Ingelogde gebruikers lezen hun eigen voortgang en bestellingen; de beheerder leest alles
create policy ir_read_own on public.ir_docs for select using (
  public.ir_is_owner()
  or path like 'data/users/' || auth.uid()::text || '/%'
  or (col = 'orders' and data->>'by' = auth.uid()::text));
-- Alleen de beheerder schrijft ideeën en posts (en mag alles opruimen)
create policy ir_write_owner on public.ir_docs for all using (public.ir_is_owner()) with check (public.ir_is_owner());
-- Een ingelogde gebruiker mag een nog vrij idee claimen, op eigen naam
create policy ir_claims on public.ir_docs for insert with check (
  col = 'claims' and auth.uid() is not null and data->>'by' = auth.uid()::text);
-- Bestellingen: alleen op eigen naam
create policy ir_orders on public.ir_docs for insert with check (
  col = 'orders' and auth.uid() is not null and data->>'by' = auth.uid()::text);
-- Eigen voortgang (opgeslagen ideeën, route, streak)
create policy ir_user_state on public.ir_docs for all using (path like 'data/users/' || auth.uid()::text || '/%')
  with check (path like 'data/users/' || auth.uid()::text || '/%' and col = 'data/users/' || auth.uid()::text);

-- Live bijwerken in de app
do $$ begin
  alter publication supabase_realtime add table public.ir_docs;
exception when others then null; end $$;

-- Rechten voor de app (nieuwe Supabase-projecten geven die niet meer vanzelf)
grant usage on schema public to anon, authenticated;
grant select on public.ir_docs to anon;
grant select, insert, update, delete on public.ir_docs to authenticated;
grant execute on function public.ir_is_owner() to anon, authenticated;
-- IdeaRadar stap 2: Problems-pagina (posts + "Me too")
drop policy if exists ir_wall_read on public.ir_docs;
drop policy if exists ir_wall_insert on public.ir_docs;
drop policy if exists ir_wall_delete on public.ir_docs;
create policy ir_wall_read on public.ir_docs for select using (col in ('wall','votes') and auth.uid() is not null);
create policy ir_wall_insert on public.ir_docs for insert with check (col in ('wall','votes') and auth.uid() is not null and data->>'by' = auth.uid()::text);
create policy ir_wall_delete on public.ir_docs for delete using (col in ('wall','votes') and data->>'by' = auth.uid()::text);
