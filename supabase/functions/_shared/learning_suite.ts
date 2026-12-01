// Turns a BYU Learning Suite course schedule (the course's "Get iCalendar Feed" link) into tasks.
// Each course has its own link. Learning Suite lists everything as all-day items: assignments and
// exams, and also class days, holidays, and devotionals, which aren't work to do.
import { icsTime, parseIcs, unescapeText } from './ics.ts';
import { TZ, zoned } from './time.ts';

export interface LsItem {
  uid: string;
  title: string;
  due: Date;
  allDay: boolean;
  end: Date | null;
  url: string;
  location: string;
  notes: string;
}

// Schedule entries that aren't tasks.
const NOT_WORK =
  /\b(no class(es)?|class(es)? (are )?(cancel+ed|not held)|holiday|devotional|forum|reading days?|study days?|no school|alternate instruction|(spring|fall|winter|thanksgiving|summer|semester) break|first day of (class|school)|last day of (class|school)|classes (begin|end)|add\/drop|drop deadline|withdraw(al)? deadline|commencement|convocation)\b/i;
// A class meeting on the schedule ("Class", "Lecture 12"), unlike work that's due.
const CLASS_DAY = /^(class|lecture|lab|discussion|recitation|seminar|in[- ]class|class session|class meeting)\s*(\d+|[:\-–—].*)?$/i;

export const isWork = (title: string) => !!title && !NOT_WORK.test(title) && !CLASS_DAY.test(title);

export function lsItems(text: string, tz = TZ): LsItem[] {
  const out: LsItem[] = [];
  for (const ev of parseIcs(text)) {
    const uid = ev.UID?.value?.trim();
    const title = unescapeText(ev.SUMMARY?.value || '').trim();
    if (!uid || !isWork(title)) continue;
    if ((ev.STATUS?.value || '').toUpperCase() === 'CANCELLED') continue;
    const s = icsTime(ev.DTSTART, tz);
    if (!s) continue;
    const e = icsTime(ev.DTEND, tz);
    out.push({
      uid,
      title,
      // All-day items are due by the end of that day.
      due: s.allDay ? zoned(s.ymd, '23:59', tz) : s.date,
      allDay: s.allDay,
      end: e && !e.allDay && +e.date > +s.date ? e.date : null,
      url: ev.URL?.value?.trim() || '',
      location: unescapeText(ev.LOCATION?.value || '').trim(),
      notes: unescapeText(ev.DESCRIPTION?.value || '').trim().slice(0, 500),
    });
  }
  return out;
}

/**
 * A course code and a short label from a course name:
 * "REL A 121 - Book of Mormon" → { code: 'REL A 121', short: 'REL A', rest: 'Book of Mormon' }.
 * Names without a code keep their first word as the label.
 */
export function courseCode(name: string): { code: string; short: string; rest: string } {
  const m = /^\s*([A-Za-z]{1,5}(?:\s[A-Za-z]{1,2})?)\s?(\d{3,5}[A-Za-z]?)\b(.*)$/.exec(name);
  if (!m || /^(the|an?|my)$/i.test(m[1])) {
    const first = name.trim().split(/\s+/)[0] || 'Class';
    return { code: '', short: first.slice(0, 10), rest: name.trim() };
  }
  const dept = m[1].toUpperCase();
  const rest = m[3]
    .replace(/\((?:fall|winter|spring|summer|autumn)[^)]*\)/gi, '') // "(Fall 2026)"
    .replace(/^\s*(?:section\s*)?\d{1,3}\b/i, '') // section number
    .replace(/^[\s:\-–—,.]+|[\s:\-–—,.]+$/g, '')
    .trim();
  return { code: `${dept} ${m[2].toUpperCase()}`, short: dept, rest };
}
