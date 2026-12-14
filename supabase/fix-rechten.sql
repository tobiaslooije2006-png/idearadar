grant usage on schema public to anon, authenticated;
grant select on public.ir_docs to anon;
grant select, insert, update, delete on public.ir_docs to authenticated;
grant execute on function public.ir_is_owner() to anon, authenticated;
