-- IdeaRadar stap 2: Problems-pagina (posts + "Me too")
drop policy if exists ir_wall_read on public.ir_docs;
drop policy if exists ir_wall_insert on public.ir_docs;
drop policy if exists ir_wall_delete on public.ir_docs;
create policy ir_wall_read on public.ir_docs for select using (col in ('wall','votes') and auth.uid() is not null);
create policy ir_wall_insert on public.ir_docs for insert with check (col in ('wall','votes') and auth.uid() is not null and data->>'by' = auth.uid()::text);
create policy ir_wall_delete on public.ir_docs for delete using (col in ('wall','votes') and data->>'by' = auth.uid()::text);
