-- Your events can belong to a class or category (like "Track"), and take its color on the calendar.
-- Empty means automatic: the event gets a color when its name mentions a class or category.
alter table public.events
  add column if not exists course_id uuid references public.courses (id) on delete set null;
