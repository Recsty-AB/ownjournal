-- Last explicitly selected journal for a new installation. Never store
-- Dropbox credentials, email addresses or journal contents here.
create table public.dropbox_journals (
  user_id uuid primary key references auth.users(id) on delete cascade,
  account_id text not null check (length(account_id) between 1 and 128 and btrim(account_id) <> '')
);

alter table public.dropbox_journals enable row level security;
revoke all on public.dropbox_journals from anon, authenticated;
grant select, insert, update (account_id) on public.dropbox_journals to authenticated;
create policy "Own Dropbox journal" on public.dropbox_journals
  for all to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
