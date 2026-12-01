// Colors on the calendar. Each class and category (Classes page) has a color. Your events take the
// color of the category you pick for them; otherwise any event, including Outlook and Google ones,
// takes the color of a class or category its name mentions: a category's name ("Meetings"), a short
// name or code ("CS", "CMSC 14100"), or the words you list for it ("track, practice").
import { courseAliases } from './quickadd.js';
import { courseById, state } from './state.js';

const plural = (w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w); // "meetings" = "meeting"

let cache = { courses: null, list: [] };
/** Every word or phrase that means a class or category, longest first. */
function aliasList() {
  if (cache.courses === state.courses) return cache.list;
  const list = [];
  for (const c of state.courses) {
    if (c.archived) continue;
    for (const a of courseAliases(c)) {
      if (a.length < 2 || /^\d+$/.test(a)) continue; // "141" alone is too vague
      list.push({ key: plural(a), c });
    }
  }
  list.sort((a, b) => b.key.length - a.key.length);
  cache = { courses: state.courses, list };
  return list;
}

/** The class or category a calendar item's name mentions ("Track practice" → Track), or null. */
export function courseForTitle(title) {
  const words = String(title || '').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return null;
  // Phrases of up to three words, joined the way nicknames are stored ("comp sci" → "compsci").
  const grams = new Set();
  for (let i = 0; i < words.length; i++) {
    for (let n = 1; n <= 3 && i + n <= words.length; n++) grams.add(plural(words.slice(i, i + n).join('')));
  }
  return aliasList().find((x) => grams.has(x.key))?.c || null;
}

/** The class or category one of your events belongs to: the one you picked, or else one its name mentions. */
export function eventCourse(ev, title = ev?.title) {
  return (ev?.course_id && courseById(ev.course_id)) || courseForTitle(title);
}
