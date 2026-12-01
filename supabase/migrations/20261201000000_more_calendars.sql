-- More places the dashboard can read from:
--   Google Calendar: your calendar's secret iCal address, read for busy times (like Outlook).
--   Learning Suite: one schedule link per course ("Get iCalendar Feed"), read for assignments and exams.
alter table public.integrations
  add column if not exists google_feed_url text not null default '',
  add column if not exists learning_suite_feeds jsonb not null default '[]'; -- [{ "name": "REL A 121", "url": "https://…" }]
