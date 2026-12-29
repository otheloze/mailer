-- Run once in the Supabase SQL editor AFTER mymailmarket.com points at the new server and the old
-- cPanel copy is switched off. The old version of the site stops working once these columns are gone.
begin;
alter table public.audiences drop column if exists resend_segment_id;
alter table public.contacts drop column if exists resend_contact_id;
alter table public.contact_emails drop column if exists resend_contact_id;
alter table public.campaigns drop column if exists resend_broadcast_id;
alter table public.campaign_recipients drop column if exists resend_email_id;
alter table public.campaign_events drop column if exists resend_event_id;
update public.campaigns set html = replace(html, '{{{RESEND_UNSUBSCRIBE_URL}}}', '{{{UNSUBSCRIBE_URL}}}') where html like '%RESEND_UNSUBSCRIBE_URL%';
update public.email_templates set html = replace(html, '{{{RESEND_UNSUBSCRIBE_URL}}}', '{{{UNSUBSCRIBE_URL}}}') where html like '%RESEND_UNSUBSCRIBE_URL%';
commit;
notify pgrst, 'reload schema';
