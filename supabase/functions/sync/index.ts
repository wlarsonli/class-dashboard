// Runs every 15 minutes (and when you tap "Sync now"), for everyone with links saved:
//  - Canvas: adds new assignments, updates changed due dates, links syllabus tasks to their Canvas versions,
//    and adds a class for any Canvas course the dashboard doesn't have yet.
//  - Learning Suite: the same for each course's schedule link (assignments and exams).
//  - Outlook and Google Calendar: refresh the busy times the planner works around.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { canvasItems, findPlaceholder, guessType, similarity } from '../_shared/canvas.ts';
import { courseCode, lsItems } from '../_shared/learning_suite.ts';
import { busyFromIcs, CLASS_TITLE } from '../_shared/outlook.ts';
import { admin, caller, cors, json } from '../_shared/server.ts';
import { TZ, ymdIn } from '../_shared/time.ts';

const DAY = 86400000;
const TASK_FIELDS = 'id, course_id, title, due_at, external_uid, hidden, estimated_date, links, plan, estimate_minutes, status';

interface Integration {
  user_id: string;
  canvas_feed_url: string;
  outlook_feed_url: string;
  google_feed_url?: string;
  learning_suite_feeds?: { name?: string; url?: string }[];
}
interface CourseLite { id: string; code: string; short: string; name: string; canvas_course_id: string | null; color: string; kind: string }

// Pastel colors for classes the sync adds (the same set the class editor offers).
const PALETTE = ['#C9B8F0', '#A8DCC8', '#F6C3A5', '#A9CCEB', '#F2B8C6', '#F3DF9A', '#C5D9A8', '#D4CDE3', '#F4B3A2', '#A6DDDF'];
const COURSE_FIELDS = 'id, code, short, name, canvas_course_id, color, kind';

/** Adds a class the dashboard doesn't have yet, with the next unused color. */
async function addCourse(db: SupabaseClient, userId: string, courses: CourseLite[], fields: Partial<CourseLite>) {
  const used = new Set(courses.map((c) => (c.color || '').toUpperCase()));
  const color = PALETTE.find((c) => !used.has(c)) || PALETTE[courses.length % PALETTE.length];
  const { data, error } = await db
    .from('courses')
    .insert({ user_id: userId, kind: 'class', color, sort_order: courses.length, ...fields })
    .select(COURSE_FIELDS)
    .single();
  if (error) throw error;
  courses.push(data as CourseLite);
  return data as CourseLite;
}

/** The class a name refers to ("REL A 121", "Book of Mormon"), matched loosely. */
function courseNamed(courses: CourseLite[], name: string) {
  const q = name.trim().toLowerCase();
  const { code } = courseCode(name);
  return (
    courses.find((c) => [c.short, c.code, c.name].some((x) => (x || '').trim().toLowerCase() === q)) ||
    (code ? courses.find((c) => (c.code || '').toUpperCase() === code) : null) ||
    null
  );
}
interface Link { label: string; url: string }
interface Session { date: string; minutes: number; pinned?: boolean }

async function fetchText(url: string) {
  const res = await fetch(url, { headers: { 'User-Agent': 'class-dashboard-sync' }, redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return await res.text();
}

async function syncCanvas(db: SupabaseClient, userId: string, url: string, tz: string) {
  const text = await fetchText(url);
  const host = new URL(url).host;
  const now = Date.now();
  const items = canvasItems(text, tz).filter((i) => +i.due > now - 14 * DAY);
  const [courses, tasks] = await Promise.all([
    db.from('courses').select(COURSE_FIELDS).eq('user_id', userId),
    db.from('tasks').select(TASK_FIELDS).eq('user_id', userId),
  ]);
  if (courses.error) throw courses.error;
  if (tasks.error) throw tasks.error;
  const allTasks = tasks.data!;
  const classes = courses.data as CourseLite[];
  const today = ymdIn(new Date(), tz);
  let added = 0;
  let updated = 0;
  let newClasses = 0;

  for (const it of items) {
    let course =
      classes.find((c) => c.canvas_course_id && c.canvas_course_id === it.courseNumber) ||
      classes.find((c) => c.code && it.context.toUpperCase().startsWith(c.code.toUpperCase())) ||
      null;
    if (!course && it.context && +it.due >= now) {
      // A Canvas course the dashboard doesn't have yet ("ACC 200 001: Principles of Accounting"): add it.
      const cc = courseCode(it.context);
      if (cc.code) {
        const known = classes.find((c) => (c.code || '').toUpperCase() === cc.code);
        if (known) {
          course = known;
          if (!known.canvas_course_id && it.courseNumber) {
            const { error } = await db.from('courses').update({ canvas_course_id: it.courseNumber }).eq('id', known.id);
            if (error) throw error;
            known.canvas_course_id = it.courseNumber;
          }
        } else {
          course = await addCourse(db, userId, classes, { code: cc.code, short: cc.short, name: cc.rest || cc.code, canvas_course_id: it.courseNumber });
          newClasses++;
        }
      }
    }
    const link =
      it.kind === 'assignment' && it.courseNumber
        ? `https://${host}/courses/${it.courseNumber}/assignments/${it.uid.replace('event-assignment-', '')}`
        : it.url;
    const existing = allTasks.find((t) => t.external_uid === it.uid) || (course ? findPlaceholder(it, allTasks, course.id) : null);

    if (existing) {
      if (existing.hidden) continue; // you deleted it; keep it gone
      const patch: Record<string, unknown> = {};
      if (!existing.due_at || Math.abs(+new Date(existing.due_at) - +it.due) > 60000) {
        patch.due_at = it.due.toISOString();
        // The date moved, so let the planner redo its suggestions (sessions you placed yourself stay).
        patch.plan = ((existing.plan || []) as Session[]).filter((s) => s.pinned || s.date < today);
      }
      if (existing.external_uid !== it.uid) patch.external_uid = it.uid;
      if (existing.estimated_date) patch.estimated_date = false;
      const links = (existing.links || []) as Link[];
      if (link && !links.some((l) => l.url === link)) patch.links = [...links, { label: 'Canvas', url: link }];
      if (Object.keys(patch).length) {
        const { error } = await db.from('tasks').update(patch).eq('id', existing.id);
        if (error) throw error;
        Object.assign(existing, patch);
        updated++;
      }
      continue;
    }

    if (+it.due < now) continue; // don't add things that were already due
    // Reuse the time estimate from a similar task in the same class ("Homework 6" → "Homework 7").
    const similar = course
      ? allTasks
          .filter((t) => t.course_id === course.id && t.estimate_minutes != null)
          .map((t) => ({ t, s: similarity(t.title, it.title) }))
          .filter((x) => x.s >= 0.6)
          .sort((a, b) => b.s - a.s)[0]?.t
      : null;
    const row = {
      user_id: userId,
      course_id: course?.id ?? null,
      title: it.title,
      type: guessType(it.title, it.kind, it.allDay),
      due_at: it.due.toISOString(),
      duration_minutes: it.end ? Math.round((+it.end - +it.due) / 60000) : null,
      estimate_minutes: similar?.estimate_minutes ?? null,
      source: 'canvas',
      external_uid: it.uid,
      links: link ? [{ label: 'Canvas', url: link }] : [],
      location: it.location,
    };
    const { data, error } = await db.from('tasks').insert(row).select(TASK_FIELDS).single();
    if (error) {
      if (error.code === '23505') continue; // already there
      throw error;
    }
    allTasks.push(data);
    added++;
  }
  return `Canvas: ${added} new, ${updated} updated${newClasses ? `, ${newClasses} class${newClasses === 1 ? '' : 'es'} added` : ''}`;
}

/** Each Learning Suite course link: its assignments and exams become tasks in that class. */
async function syncLearningSuite(db: SupabaseClient, userId: string, feeds: { name?: string; url?: string }[], tz: string) {
  const now = Date.now();
  const [courses, tasks] = await Promise.all([
    db.from('courses').select(COURSE_FIELDS).eq('user_id', userId),
    db.from('tasks').select(TASK_FIELDS).eq('user_id', userId),
  ]);
  if (courses.error) throw courses.error;
  if (tasks.error) throw tasks.error;
  const classes = courses.data as CourseLite[];
  const allTasks = tasks.data!;
  const today = ymdIn(new Date(), tz);
  let added = 0;
  let updated = 0;
  const failed: string[] = [];

  for (const [n, feed] of feeds.entries()) {
    const url = String(feed?.url || '').trim();
    if (!url) continue;
    const name = String(feed?.name || '').trim() || `Learning Suite course ${n + 1}`;
    let items;
    try {
      items = lsItems(await fetchText(url), tz).filter((i) => +i.due > now - 14 * DAY);
    } catch (e) {
      console.error('learning suite', name, e);
      failed.push(name);
      continue;
    }
    let course = courseNamed(classes, name);
    if (!course) {
      const cc = courseCode(name);
      course = await addCourse(db, userId, classes, { code: cc.code, short: cc.short, name: cc.rest || name });
    }
    for (const it of items) {
      const uid = `ls-${it.uid}`;
      const existing = allTasks.find((t) => t.external_uid === uid) ||
        findPlaceholder({ ...it, kind: 'assignment', context: name, courseNumber: null }, allTasks, course.id);
      if (existing) {
        if (existing.hidden) continue; // you deleted it; keep it gone
        const patch: Record<string, unknown> = {};
        if (!existing.due_at || Math.abs(+new Date(existing.due_at) - +it.due) > 60000) {
          patch.due_at = it.due.toISOString();
          patch.plan = ((existing.plan || []) as Session[]).filter((s) => s.pinned || s.date < today);
        }
        if (existing.external_uid !== uid) patch.external_uid = uid;
        if (existing.estimated_date) patch.estimated_date = false;
        if (Object.keys(patch).length) {
          const { error } = await db.from('tasks').update(patch).eq('id', existing.id);
          if (error) throw error;
          Object.assign(existing, patch);
          updated++;
        }
        continue;
      }
      if (+it.due < now) continue; // don't add things that were already due
      const row = {
        user_id: userId,
        course_id: course.id,
        title: it.title,
        type: guessType(it.title, 'assignment', it.allDay),
        due_at: it.due.toISOString(),
        duration_minutes: it.end ? Math.round((+it.end - +it.due) / 60000) : null,
        source: 'learning-suite',
        external_uid: uid,
        links: it.url ? [{ label: 'Learning Suite', url: it.url }] : [],
        location: it.location,
        notes: it.notes,
      };
      const { data, error } = await db.from('tasks').insert(row).select(TASK_FIELDS).single();
      if (error) {
        if (error.code === '23505') continue;
        throw error;
      }
      allTasks.push(data);
      added++;
    }
  }
  return `Learning Suite: ${added} new, ${updated} updated${failed.length ? ` (couldn't read ${failed.join(', ')})` : ''}`;
}

/** A calendar's events (Outlook or Google) become the busy times the planner works around. */
async function syncBusy(db: SupabaseClient, userId: string, url: string, tz: string, source: 'outlook' | 'google') {
  const text = await fetchText(url);
  const from = new Date(Date.now() - DAY);
  const to = new Date(Date.now() + 35 * DAY);
  const blocks = busyFromIcs(text, from, to, tz).filter((b) => !CLASS_TITLE.test(b.title));
  const del = await db.from('busy_blocks').delete().eq('user_id', userId).eq('source', source);
  if (del.error) throw del.error;
  for (let i = 0; i < blocks.length; i += 500) {
    const { error } = await db.from('busy_blocks').insert(blocks.slice(i, i + 500).map((b) => ({ ...b, user_id: userId, source })));
    if (error) throw error;
  }
  return `${source === 'google' ? 'Google Calendar' : 'Outlook'}: ${blocks.length} events`;
}

async function syncUser(db: SupabaseClient, integ: Integration) {
  const { data: s } = await db.from('settings').select('data').eq('user_id', integ.user_id).maybeSingle();
  const tz = (s?.data?.timezone as string) || TZ;
  const notes: string[] = [];
  if (integ.canvas_feed_url) {
    try {
      notes.push(await syncCanvas(db, integ.user_id, integ.canvas_feed_url, tz));
    } catch (e) {
      console.error('canvas', e);
      notes.push(`Canvas failed (${(e as Error).message})`);
    }
  }
  const ls = (integ.learning_suite_feeds || []).filter((f) => f?.url);
  if (ls.length) {
    try {
      notes.push(await syncLearningSuite(db, integ.user_id, ls, tz));
    } catch (e) {
      console.error('learning suite', e);
      notes.push(`Learning Suite failed (${(e as Error).message})`);
    }
  }
  for (const [source, url] of [['outlook', integ.outlook_feed_url], ['google', integ.google_feed_url]] as const) {
    if (!url) continue;
    try {
      notes.push(await syncBusy(db, integ.user_id, url, tz, source));
    } catch (e) {
      console.error(source, e);
      notes.push(`${source === 'google' ? 'Google Calendar' : 'Outlook'} failed (${(e as Error).message})`);
    }
  }
  const summary = notes.join(' · ') || 'No links to sync yet';
  await db.from('integrations').update({ last_sync_at: new Date().toISOString(), last_sync_status: summary }).eq('user_id', integ.user_id);
  return summary;
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: cors });
  try {
    const db = admin();
    const who = await caller(req, db);
    if (!who) return json({ error: 'Not signed in' }, 401);
    let q = db.from('integrations').select('user_id, canvas_feed_url, outlook_feed_url, google_feed_url, learning_suite_feeds');
    if (!who.cron) q = q.eq('user_id', who.userId!);
    const { data, error } = await q;
    if (error) throw error;
    const results: string[] = [];
    for (const integ of data || []) results.push(await syncUser(db, integ as Integration));
    return json({ summary: results.join('\n') || 'Add your calendar links in Settings first.' });
  } catch (e) {
    console.error(e);
    return json({ error: (e as Error).message || String(e) }, 500);
  }
});
