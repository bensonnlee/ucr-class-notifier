#!/usr/bin/env node
// UCR waitlist watcher.
//
// Every `intervalSeconds` it reads the enrollment numbers for each CRN in
// watch.config.json from two places on registrationssb.ucr.edu:
//   1. the public enrollment page (searchResults/getEnrollmentInfo), and
//   2. the class-search JSON that the site's own search table is built from.
// When a section's "Waitlist Actual" drops below its "Waitlist Capacity" in
// either source it texts you, once per opening. If the two sources ever
// disagree it texts you that too, once per disagreement.
//
//   node watch.mjs              run forever
//   node watch.mjs once         check every CRN one time and print; no texts
//   node watch.mjs test-notify  send a test text to confirm texting works
//
// The config file is re-read on every tick, so add or remove CRNs while the
// watcher is running and it picks them up on the next check.

import { readFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const BASE = process.env.UCR_BASE ?? 'https://registrationssb.ucr.edu/StudentRegistrationSsb/ssb';
const CONFIG_PATH =
  process.env.WATCH_CONFIG ?? path.join(path.dirname(fileURLToPath(import.meta.url)), 'watch.config.json');
const FETCH_TIMEOUT_MS = 15_000;

const run = promisify(execFile);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

// ---------- pure functions (unit tested in watch.test.mjs) ----------

// Page label -> reading key. Also the order fields are compared in.
const FIELDS = {
  'Enrollment Actual': 'enrollmentActual',
  'Enrollment Maximum': 'enrollmentMax',
  'Enrollment Seats Available': 'enrollmentAvailable',
  'Waitlist Capacity': 'waitlistCapacity',
  'Waitlist Actual': 'waitlistActual',
  'Waitlist Seats Available': 'waitlistAvailable',
};

// getEnrollmentInfo HTML -> reading { enrollmentActual, ..., waitlistAvailable }
export function parseEnrollment(html) {
  const found = {};
  const re = /<span class="status-bold">([^<]+?):<\/span>\s*<span[^>]*>\s*(\d+)\s*<\/span>/g;
  for (const [, label, n] of html.matchAll(re)) found[label.trim()] = Number(n);
  const missing = Object.keys(FIELDS).filter((label) => !(label in found));
  if (missing.length) throw new Error(`enrollment/waitlist numbers missing from page (${missing.join(', ')})`);
  return Object.fromEntries(Object.entries(FIELDS).map(([label, key]) => [key, found[label]]));
}

// getClassDetails HTML -> { subject, courseNumber, sectionNumber, title }, or null
export function parseDetails(html) {
  const id = (name) => html.match(new RegExp(`<span id="${name}"[^>]*>([^<]*)</span>`))?.[1].trim() ?? null;
  const title = id('courseTitle');
  if (!title) return null;
  return {
    subject: id('subject'),
    courseNumber: id('courseDisplay') ?? id('courseNumber'),
    sectionNumber: id('sectionNumber'),
    title,
  };
}

// -> "Mechanical Engineering 110-023 MECHANICS OF MATERIALS"
export const labelOf = (d) =>
  [d.subject, [d.courseNumber, d.sectionNumber].filter(Boolean).join('-'), d.title].filter(Boolean).join(' ');

// One row of searchResults/searchResults JSON -> the same reading shape as the page
export function rowToReading(row) {
  return {
    enrollmentActual: Number(row.enrollment),
    enrollmentMax: Number(row.maximumEnrollment),
    enrollmentAvailable: Number(row.seatsAvailable),
    waitlistCapacity: Number(row.waitCapacity),
    waitlistActual: Number(row.waitCount),
    waitlistAvailable: Number(row.waitAvailable),
  };
}

// -> [{ field, page, json }] for every field where the two sources differ
export function compareReadings(page, json) {
  return Object.values(FIELDS)
    .filter((f) => page[f] !== json[f])
    .map((f) => ({ field: f, page: page[f], json: json[f] }));
}

// prev: { notified } from the last check, or undefined on the first one.
// Open if either source shows room on the waitlist. Text once per opening;
// a failed text leaves notified=false so it is retried next tick, and once
// the waitlist fills back up the caller resets the state.
export function evaluate(prev, page, json = null) {
  const isOpen = (r) => r.waitlistActual < r.waitlistCapacity;
  const open = isOpen(page) || (json != null && isOpen(json));
  return { open, notify: open && !prev?.notified };
}

// Config entries may be "39719", 39719 or { crn: "39719", label: "..." }.
export function normalizeCrns(list) {
  const out = [];
  const seen = new Set();
  for (const item of list ?? []) {
    const isObj = typeof item === 'object' && item !== null;
    const crn = String((isObj ? item.crn : item) ?? '').trim();
    if (!crn || seen.has(crn)) continue;
    seen.add(crn);
    out.push({ crn, label: isObj && item.label ? String(item.label) : null });
  }
  return out;
}

// Returns a message describing what is wrong with the notify block, or null.
export function notifyProblem(n) {
  const method = n?.method ?? 'none';
  if (method === 'none') return null;
  if (!['messages', 'twilio'].includes(method)) return `unknown notify.method "${method}" (use messages, twilio or none)`;
  const to = String(n.to ?? '');
  if (/x/i.test(to) || to.replace(/\D/g, '').length < 7) return `notify.to is not a phone number: "${to}"`;
  if (method === 'twilio' && !(n.accountSid && n.authToken && n.from)) return 'twilio needs accountSid, authToken and from';
  return null;
}

// ---------- config ----------

let lastGoodConfig = null;

async function loadConfig() {
  try {
    const raw = JSON.parse(await readFile(CONFIG_PATH, 'utf8'));
    const cfg = {
      term: String(raw.term ?? '').trim(),
      intervalSeconds: Math.max(10, Number(raw.intervalSeconds) || 60),
      crns: normalizeCrns(raw.crns),
      crossCheck: raw.crossCheck !== false,
      notify: raw.notify ?? { method: 'none' },
    };
    if (!cfg.term) throw new Error('"term" is missing');
    lastGoodConfig = cfg;
  } catch (e) {
    if (e.code === 'ENOENT' && !lastGoodConfig) {
      throw new Error(`${CONFIG_PATH} not found. Create it with: cp watch.config.example.json watch.config.json`);
    }
    if (!lastGoodConfig) throw new Error(`cannot read ${CONFIG_PATH}: ${e.message}`);
    log(`config error (${e.message}); keeping the previous config`);
  }
  return lastGoodConfig;
}

// ---------- source 1: the public enrollment page ----------

async function getHtml(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) throw new Error(`HTTP ${res.status}${res.status === 500 ? ' (no such CRN for this term?)' : ''}`);
  return res.text();
}

const enrollmentUrl = (term, crn) => `${BASE}/searchResults/getEnrollmentInfo?term=${term}&courseReferenceNumber=${crn}`;
const detailsUrl = (term, crn) => `${BASE}/searchResults/getClassDetails?term=${term}&courseReferenceNumber=${crn}`;

// ---------- source 2: the class-search JSON ----------

// The search API needs a session that has picked a term, and it remembers the
// last search criteria, so the form is reset before every search. Requests
// on one session must not overlap, which is why CRNs are checked one at a time.
class SearchSession {
  constructor(term) {
    this.term = term;
    this.cookies = new Map();
    this.ready = false;
  }

  async request(p, init = {}) {
    const cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join('; ');
    const res = await fetch(`${BASE}/${p}`, {
      ...init,
      headers: { ...(init.headers ?? {}), ...(cookie ? { cookie } : {}) },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    for (const c of res.headers.getSetCookie()) {
      const kv = c.split(';')[0];
      const i = kv.indexOf('=');
      if (i > 0) this.cookies.set(kv.slice(0, i).trim(), kv.slice(i + 1).trim());
    }
    return res;
  }

  async json(p, init) {
    const res = await this.request(p, init);
    const text = await res.text();
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`expected JSON from ${p.split('?')[0]}, got HTTP ${res.status} "${text.slice(0, 60).replace(/\s+/g, ' ')}"`);
    }
  }

  async open() {
    this.cookies.clear();
    this.ready = false;
    await this.request('term/termSelection?mode=search');
    await this.request('term/search?mode=search', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ term: this.term }),
    });
    this.ready = true;
  }

  // "Mechanical Engineering" -> "ME"
  async subjectCode(description) {
    if (!this.ready) await this.open();
    const q = new URLSearchParams({ searchTerm: description, term: this.term, offset: 1, max: 20 });
    const list = await this.json(`classSearch/get_subject?${q}`);
    return (Array.isArray(list) ? list : []).find((s) => s.description === description)?.code ?? null;
  }

  // All sections of one course, e.g. ("ME", "110") -> rows of search JSON
  async search(subjectCode, courseNumber) {
    if (!this.ready) await this.open();
    await this.request('classSearch/resetDataForm', { method: 'POST' });
    const q = new URLSearchParams({
      txt_term: this.term,
      txt_subject: subjectCode,
      txt_courseNumber: courseNumber,
      pageOffset: 0,
      pageMaxSize: 50,
      sortColumn: 'subjectDescription',
      sortDirection: 'asc',
    });
    const data = await this.json(`searchResults/searchResults?${q}`);
    if (!Array.isArray(data?.data)) throw new Error(`search failed: ${JSON.stringify(data).slice(0, 80)}`);
    return data.data;
  }
}

// ---------- per-CRN course info (fetched once, cached) ----------

const courses = new Map(); // crn -> { label, subject, courseNumber, subjectCode }

async function courseFor(term, entry, session) {
  let c = courses.get(entry.crn);
  if (!c) {
    const d = await getHtml(detailsUrl(term, entry.crn)).then(parseDetails).catch(() => null);
    if (!d) return { label: entry.label ?? `CRN ${entry.crn}`, subject: null, courseNumber: null, subjectCode: null };
    c = { label: entry.label ?? labelOf(d), subject: d.subject, courseNumber: d.courseNumber, subjectCode: null };
    courses.set(entry.crn, c);
  }
  if (session && !c.subjectCode && c.subject) c.subjectCode = await session.subjectCode(c.subject).catch(() => null);
  return c;
}

async function jsonReading(session, crn, course) {
  if (!course.subjectCode || !course.courseNumber) throw new Error('could not work out the subject code for this CRN');
  const rows = await session.search(course.subjectCode, course.courseNumber);
  const row = rows.find((r) => String(r.courseReferenceNumber) === crn);
  if (!row) throw new Error(`CRN not among the ${rows.length} ${course.subjectCode} ${course.courseNumber} sections`);
  return rowToReading(row);
}

// ---------- texting ----------

async function sendText(notify, body) {
  const problem = notifyProblem(notify);
  if (problem) throw new Error(problem);
  const to = String(notify.to).trim();

  if (notify.method === 'messages') {
    // Messages.app on this Mac. The number and text travel as arguments, so
    // no quoting problems inside the AppleScript.
    const script = [
      'on run argv',
      'tell application "Messages"',
      'set targetService to 1st account whose service type = iMessage',
      'set targetBuddy to participant (item 1 of argv) of targetService',
      'send (item 2 of argv) to targetBuddy',
      'end tell',
      'end run',
    ].flatMap((line) => ['-e', line]);
    await run('osascript', [...script, to, body], { timeout: 30_000 });
    return;
  }

  if (notify.method === 'twilio') {
    const { accountSid, authToken, from } = notify;
    const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${accountSid}/Messages.json`, {
      method: 'POST',
      headers: {
        authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
        'content-type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({ To: to, From: from, Body: body }),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Twilio HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return;
  }

  if (notify.method !== 'none') throw new Error(`unknown notify.method "${notify.method}"`);
}

// Sends `body`; returns true on success, logs and returns false on failure.
async function tryText(cfg, crn, what, body) {
  if ((cfg.notify.method ?? 'none') === 'none') {
    log(`${crn}  would text (${what}): ${body}`);
    return true;
  }
  try {
    await sendText(cfg.notify, body);
    log(`${crn}  texted ${cfg.notify.to} (${what})`);
    return true;
  } catch (e) {
    log(`${crn}  TEXT FAILED (${what}): ${e.message} (will retry next check)`);
    return false;
  }
}

// ---------- the check ----------

const state = new Map(); // crn -> { notified, mismatchNotified }

const short = (r) => `enrolled ${r.enrollmentActual}/${r.enrollmentMax}  waitlist ${r.waitlistActual}/${r.waitlistCapacity}`;
const full = (r) =>
  `waitlist ${r.waitlistActual}/${r.waitlistCapacity} (${r.waitlistAvailable} open), ` +
  `enrolled ${r.enrollmentActual}/${r.enrollmentMax} (${r.enrollmentAvailable} seats)`;

async function checkOne(cfg, entry, session, { dryRun }) {
  const { crn } = entry;
  let page;
  try {
    page = parseEnrollment(await getHtml(enrollmentUrl(cfg.term, crn)));
  } catch (e) {
    log(`${crn}  ERROR ${e.message}`);
    return; // leave state alone so a blip never causes a repeat text
  }
  const course = await courseFor(cfg.term, entry, session);

  let json = null;
  let jsonNote = 'no cross-check';
  if (session) {
    try {
      json = await jsonReading(session, crn, course);
    } catch {
      session.ready = false; // session may have expired: rebuild it and try once more
      try {
        json = await jsonReading(session, crn, course);
      } catch (e) {
        jsonNote = `json UNAVAILABLE: ${e.message}`;
      }
    }
  }
  const diffs = json ? compareReadings(page, json) : [];
  if (json) {
    jsonNote = diffs.length
      ? `JSON DIFFERS: ${diffs.map((d) => `${d.field} page=${d.page} json=${d.json}`).join(', ')}`
      : 'json agrees';
  }

  const prev = state.get(crn) ?? { notified: false, mismatchNotified: false };
  const { open, notify } = evaluate(prev, page, json);
  log(`${crn}  ${open ? 'WAITLIST OPEN' : 'waitlist full'}  ${short(page)}  [${jsonNote}]  ${course.label}`);
  if (dryRun) return;

  if (prev.notified && !open) log(`${crn}  waitlist filled back up; will text again the next time it opens`);
  let notified = prev.notified;
  if (notify) {
    const body =
      `UCR waitlist spot open: ${course.label} (CRN ${crn}). Enrollment page: ${full(page)}.` +
      (diffs.length ? ` Search JSON: ${full(json)}.` : '');
    notified = await tryText(cfg, crn, 'spot open', body);
  }

  if (json && !diffs.length && prev.mismatchNotified) log(`${crn}  the two sources agree again`);
  let mismatchNotified = prev.mismatchNotified;
  if (diffs.length && !mismatchNotified) {
    const body = `UCR data MISMATCH for ${course.label} (CRN ${crn}). Enrollment page: ${full(page)}. Search JSON: ${full(json)}.`;
    mismatchNotified = await tryText(cfg, crn, 'mismatch', body);
  }

  state.set(crn, {
    notified: open && notified,
    mismatchNotified: json ? diffs.length > 0 && mismatchNotified : prev.mismatchNotified,
  });
}

// ---------- main ----------

async function main() {
  const mode = process.argv[2] ?? 'watch';
  if (!['watch', 'once', 'test-notify'].includes(mode)) {
    console.error('usage: node watch.mjs [once | test-notify]');
    process.exit(2);
  }
  let cfg = await loadConfig();

  if (mode === 'test-notify') {
    if ((cfg.notify.method ?? 'none') === 'none') {
      log('notify.method is "none"; nothing to send. Set it to "messages" or "twilio" in watch.config.json.');
      return;
    }
    await sendText(cfg.notify, 'Test from the UCR waitlist watcher. Texting works.');
    log(`test text sent to ${cfg.notify.to} via ${cfg.notify.method}`);
    return;
  }

  const problem = notifyProblem(cfg.notify);
  if (problem) log(`WARNING: ${problem}. Texts will fail until watch.config.json is fixed.`);
  else if (cfg.notify.method === 'none') log('NOTE: notify.method is "none", so openings are only logged, not texted.');
  log(
    `watching ${cfg.crns.length} CRN(s) for term ${cfg.term} every ${cfg.intervalSeconds}s, ` +
      `cross-check ${cfg.crossCheck ? 'on' : 'off'} (config: ${CONFIG_PATH})`,
  );

  let session = null;
  for (;;) {
    cfg = await loadConfig();
    if (!cfg.crns.length) log('no CRNs in config; add some to "crns" in watch.config.json');
    if (!cfg.crossCheck) session = null;
    else if (!session || session.term !== cfg.term) session = new SearchSession(cfg.term);
    for (const entry of cfg.crns) await checkOne(cfg, entry, session, { dryRun: mode === 'once' });
    if (mode === 'once') return;
    await sleep(cfg.intervalSeconds * 1000);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(e.message);
    process.exit(1);
  });
}
