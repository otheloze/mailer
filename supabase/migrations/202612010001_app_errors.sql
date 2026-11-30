-- Unhandled server errors, recorded by src/instrumentation.ts (onRequestError).
-- Only the service role reads or writes this table; admins see it through /api/admin/errors.
create table if not exists public.app_errors (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  route text,
  method text,
  path text,
  message text not null,
  digest text,
  stack text
);

create index if not exists app_errors_created_at_idx on public.app_errors (created_at desc);

alter table public.app_errors enable row level security;
revoke all on public.app_errors from anon, authenticated;
