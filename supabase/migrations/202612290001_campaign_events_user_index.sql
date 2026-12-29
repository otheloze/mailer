-- The dashboard and analytics pages count one user's events by type and list the latest ones.
-- Without an index on user_id, each of those queries scans the whole table.
create index if not exists campaign_events_user_type_time_idx
  on public.campaign_events (user_id, event_type, occurred_at desc);
create index if not exists campaign_events_user_time_idx
  on public.campaign_events (user_id, occurred_at desc);
