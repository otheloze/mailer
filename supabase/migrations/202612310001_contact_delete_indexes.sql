-- Deleting a contact looks up its events and deliveries. Without these indexes every deleted contact
-- scanned both tables, so bulk deletes hit the statement timeout. Safe to run twice.
create index if not exists campaign_events_contact_idx on public.campaign_events (contact_id);
create index if not exists campaign_recipients_contact_idx on public.campaign_recipients (contact_id);
create index if not exists campaign_recipients_contact_email_idx on public.campaign_recipients (contact_email_id);
