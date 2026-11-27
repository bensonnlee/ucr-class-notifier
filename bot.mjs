#!/usr/bin/env node
// UCR registration bot.
//
// Attaches to a Chrome that is already running with a remote-debugging port
// (see launch-chrome.sh), so the login session lives in the browser and this
// script never touches credentials.
//
// Loop:
//   1. Landing page -> "Register for Classes" -> pick the term -> Continue.
//      If the site bounces us back to the landing page ("An error has
//      occurred..."), wait and try again.
//   2. Plans tab -> Add All -> wait for Pending rows -> Submit.
//   3. Watch the Summary panel. If Submit is still spinning after
//      SUBMIT_TIMEOUT_MS, start over from step 1.
//   4. Stop when every section from the plan shows Registered, or when the
//      site returns real registration errors (closed section, conflict, ...).

import { spawn } from 'node:child_process';
import { chromium } from 'playwright-core';

const LANDING_URL = 'https://registrationssb.ucr.edu/StudentRegistrationSsb/ssb/registration/registration';
const CDP_URL = process.env.CDP_URL ?? 'http://localhost:9222';
const TERM = process.env.TERM_NAME ?? 'Fall 2026';
const POLL_MS = num(process.env.POLL_MS, 5_000); // wait between attempts while the site is down
const SUBMIT_TIMEOUT_MS = num(process.env.SUBMIT_TIMEOUT_MS, 30_000); // how long to let Submit spin
const STEP_TIMEOUT_MS = num(process.env.STEP_TIMEOUT_MS, 5_000); // every step: slower than this = fail, start over
const PLAN_INDEX = num(process.env.PLAN_INDEX, 0); // which plan's "Add All" if you have several
const KEEP_GOING = process.env.KEEP_GOING === '1'; // keep retrying after hard registration errors

function num(v, fallback) {
  const n = Number(v);
  return v !== undefined && Number.isFinite(n) ? n : fallback;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toLocaleTimeString(), ...a);

function notify(msg) {
  process.stdout.write('\x07');
  if (process.platform === 'darwin') {
    spawn('osascript', ['-e', `display notification "${msg}" with title "UCR registration bot"`], {
      stdio: 'ignore',
    }).unref();
  }
}

// ---------- functions that run inside the page ----------

// Summary panel rows: [{crn, title, status}]
const readSummary = () => {
  const table = [...document.querySelectorAll('table')].find((t) =>
    [...t.querySelectorAll('th')].some((th) => th.innerText.trim() === 'Status'),
  );
  if (!table) return null;
  const headers = [...table.querySelectorAll('th')].map((th) => th.innerText.trim());
  const iCrn = headers.indexOf('CRN');
  const iTitle = headers.indexOf('Title');
  const iStatus = headers.indexOf('Status');
  return [...table.querySelectorAll('tbody tr')]
    .map((tr) => {
      const cells = [...tr.querySelectorAll('td')].map((td) => td.innerText.trim().split('\n')[0]);
      return { crn: cells[iCrn], title: cells[iTitle], status: cells[iStatus] ?? '' };
    })
    .filter((r) => r.crn);
};

// CRNs listed in the Nth plan on the Plans tab.
const readPlanCrns = (planIndex) => {
  const tables = [...document.querySelectorAll('table')].filter((t) => {
    const h = [...t.querySelectorAll('th')].map((x) => x.innerText.trim());
    return h.includes('CRN') && h.includes('Add');
  });
  const table = tables[planIndex];
  if (!table) return [];
  const headers = [...table.querySelectorAll('th')].map((x) => x.innerText.trim());
  const i = headers.indexOf('CRN');
  return [...table.querySelectorAll('tbody tr')]
    .map((tr) => tr.querySelectorAll('td')[i]?.innerText.trim())
    .filter(Boolean);
};

const readNotifications = () => {
  const seen = new Set();
  return [...document.querySelectorAll('[class*="notification"]')]
    .map((e) => e.innerText.trim())
    .filter((t) => t && !/^\d+\s*Notifications$/.test(t) && !/^Use TAB/.test(t))
    .filter((t) => (seen.has(t) ? false : (seen.add(t), true)))
    .slice(0, 10);
};

const readPageState = () => ({
  url: location.href,
  hasSubmit: !!document.querySelector('#saveButton'),
  hasRegisterLink: !!document.querySelector('#registerLink'),
  hasPassword: !!document.querySelector('input[type="password"]'),
  error: (document.body.innerText.match(/An error has occurred[^\n]*/) || [null])[0],
});

// ---------- helpers ----------

// Poll `probe` until it returns something truthy or the timeout passes.
// Errors inside probe (e.g. page navigating away) count as "not yet".
async function waitFor(probe, timeoutMs, everyMs = 500) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    try {
      const v = await probe();
      if (v) return v;
    } catch {
      /* page is mid-navigation; try again */
    }
    await sleep(everyMs);
  }
  return null;
}

// On the "Select a Term" page: make sure TERM is chosen, then click Continue.
async function chooseTerm(page) {
  const chosenBox = page.locator('#s2id_txt_term .select2-chosen');
  await chosenBox.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  // The widget fills in the remembered term a moment after the page loads.
  await waitFor(async () => (await chosenBox.innerText()).trim() || null, 5000, 250);
  const chosen = (await chosenBox.innerText().catch(() => '')).trim();

  if (chosen !== TERM) {
    log(`selecting term "${TERM}" (currently "${chosen || 'none'}")`);
    await page.locator('#s2id_txt_term').click();
    let option = page.locator('.select2-result', { hasText: TERM }).first();
    const listed = await option.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS }).then(() => true, () => false);
    if (!listed) {
      // Not in the first page of results; narrow it down by typing.
      const search = page.locator('input.select2-input:visible').first();
      await search.pressSequentially(TERM, { delay: 30 });
      option = page.locator('.select2-result', { hasText: TERM }).first();
      await option.waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
    }
    await option.click();
    await waitFor(async () => (await chosenBox.innerText()).trim() === TERM || null, 5000, 250);
  }
  log(`clicking Continue for "${TERM}"`);
  await page.locator('#term-go').click({ noWaitAfter: true }); // don't block on the slow navigation
}

// The gate into registration: landing page -> "Register for Classes" ->
// term -> Continue. Resolves to the page state once we are either on the
// registration page (hasSubmit) or the site has sent us somewhere else.
async function enterRegistration(page) {
  await page.goto(LANDING_URL, { waitUntil: 'domcontentloaded', timeout: STEP_TIMEOUT_MS });
  const landing = await waitFor(async () => {
    const s = await page.evaluate(readPageState);
    return s.hasRegisterLink || s.hasPassword || !/registrationssb\.ucr\.edu/.test(s.url) ? s : null;
  }, STEP_TIMEOUT_MS);
  if (!landing?.hasRegisterLink) return landing ?? (await page.evaluate(readPageState));

  // A leftover "An error has occurred" popup has an Ok button; clear it first.
  const ok = page.getByRole('button', { name: /^ok$/i }).first();
  if (await ok.isVisible().catch(() => false)) await ok.click().catch(() => {});

  log('clicking "Register for Classes"');
  await page.locator('#registerLink').click({ noWaitAfter: true });
  if (!(await reached(page, /termSelection|classRegistration\/classRegistration/))) return slowState(page);

  if (/termSelection/.test(page.url())) {
    await chooseTerm(page);
    // Do NOT page.evaluate here: while the slow navigation is pending it
    // blocks until the server answers, which would defeat the timeout.
    if (!(await reached(page, /classRegistration\/classRegistration|registration\/registration/))) {
      return slowState(page);
    }
  }
  if (/classRegistration\/classRegistration/.test(page.url())) {
    // Navigation committed; give the app a moment to render the Submit button.
    await page.locator('#saveButton').waitFor({ state: 'attached', timeout: STEP_TIMEOUT_MS }).catch(() => {});
  }
  return page.evaluate(readPageState);
}

// True once the page's URL matches `re` (or already does), false if that
// takes longer than STEP_TIMEOUT_MS. Event-driven, so it cannot be blocked
// by a navigation the server is slow to answer.
const reached = (page, re) =>
  page.waitForURL(re, { timeout: STEP_TIMEOUT_MS, waitUntil: 'commit' }).then(() => true, () => false);

const slowState = (page) => ({ url: page.url(), hasSubmit: false, hasRegisterLink: false, hasPassword: false, error: null });

// One full pass. Returns 'done' to stop the loop, 'retry' to go again.
async function runAttempt(page) {
  const state = await enterRegistration(page);

  if (state.hasPassword || !/registrationssb\.ucr\.edu/.test(state.url)) {
    log(`LOGIN NEEDED: sign in to UCR in the bot's Chrome window (currently at ${state.url}).`);
    return 'retry';
  }
  if (!state.hasSubmit) {
    const where = /registration\/registration/.test(state.url)
      ? 'site is down: bounced back to the landing page'
      : `too slow: no registration page within ${STEP_TIMEOUT_MS / 1000}s (stuck at ${state.url.replace(/.*\/ssb\//, '')})`;
    log(`${where}${state.error ? ` ("${state.error}")` : ''}. Retrying in ${POLL_MS / 1000}s.`);
    return 'retry';
  }
  log('registration page loaded');

  // Plans tab
  await page.locator('li[role="tab"]:has-text("Plans"), li.ui-tabs-tab:has-text("Plans")').first().click();
  const addAllButtons = page.locator('button.add-all-button');
  await addAllButtons.first().waitFor({ state: 'visible', timeout: STEP_TIMEOUT_MS });
  const planCount = await addAllButtons.count();
  if (PLAN_INDEX >= planCount) {
    log(`PLAN_INDEX=${PLAN_INDEX} but only ${planCount} plan(s) have an Add All button.`);
    return 'done';
  }

  // Already finished on an earlier pass?
  const planCrns = await page.evaluate(readPlanCrns, PLAN_INDEX);
  const summary = (await page.evaluate(readSummary)) ?? [];
  const registered = new Set(summary.filter((r) => /registered/i.test(r.status)).map((r) => r.crn));
  if (planCrns.length && planCrns.every((c) => registered.has(c))) {
    log(`SUCCESS: every plan CRN is already Registered (${planCrns.join(', ')}).`);
    notify('All classes registered');
    return 'done';
  }

  log('clicking Add All');
  await addAllButtons.nth(PLAN_INDEX).click();
  const pending = await waitFor(async () => {
    const rows = (await page.evaluate(readSummary)) ?? [];
    const p = rows.filter((r) => /pending/i.test(r.status));
    return p.length ? p : null;
  }, STEP_TIMEOUT_MS);
  if (!pending) {
    const notes = await page.evaluate(readNotifications).catch(() => []);
    log('Add All produced no Pending rows; restarting.', notes.length ? notes.join(' | ') : '');
    return 'retry';
  }
  const targets = pending.map((r) => r.crn);
  log(`${targets.length} pending: ${targets.join(', ')}`);

  const submit = page.locator('#saveButton');
  if (await submit.isDisabled()) {
    log('Submit button is disabled; restarting.');
    return 'retry';
  }
  log('clicking Submit');
  await submit.click();

  const outcome = await waitFor(
    async () => {
      const url = page.url();
      if (!/classRegistration/.test(url)) return { bounced: url };
      const rows = (await page.evaluate(readSummary)) ?? [];
      const mine = rows.filter((r) => targets.includes(r.crn));
      if (mine.some((r) => /pending/i.test(r.status))) return null;
      return { rows: mine };
    },
    SUBMIT_TIMEOUT_MS,
    1500,
  );

  if (!outcome) {
    log(`Submit still spinning after ${SUBMIT_TIMEOUT_MS / 1000}s; restarting from the top.`);
    return 'retry';
  }
  if (outcome.bounced) {
    log(`bounced to ${outcome.bounced} during Submit; restarting.`);
    return 'retry';
  }

  for (const r of outcome.rows) log(`  ${r.crn}  ${r.status.padEnd(12)}  ${r.title}`);
  const missing = targets.filter((c) => !outcome.rows.some((r) => r.crn === c));
  const bad = outcome.rows.filter((r) => !/registered/i.test(r.status));
  if (bad.length === 0 && missing.length === 0) {
    log(`SUCCESS: all ${targets.length} sections registered.`);
    notify('All classes registered');
    return 'done';
  }

  const notes = await page.evaluate(readNotifications).catch(() => []);
  if (missing.length) log(`vanished from summary: ${missing.join(', ')}`);
  if (notes.length) log('site messages:\n  ' + notes.join('\n  '));
  if (KEEP_GOING) {
    log(`${bad.length + missing.length} not registered; KEEP_GOING=1 so retrying.`);
    return 'retry';
  }
  log(`${bad.length + missing.length} section(s) failed with real errors. Fix the plan, or rerun with KEEP_GOING=1.`);
  notify('Registration finished with errors');
  return 'done';
}

// ---------- main ----------

const browser = await chromium.connectOverCDP(CDP_URL).catch((e) => {
  console.error(`Could not connect to Chrome at ${CDP_URL}.\nStart it first with:  npm run chrome\n(${e.message.split('\n')[0]})`);
  process.exit(1);
});
const context = browser.contexts()[0] ?? (await browser.newContext());
const page =
  context.pages().find((p) => p.url().includes('registrationssb.ucr.edu')) ?? (await context.newPage());
page.setDefaultTimeout(STEP_TIMEOUT_MS);
page.on('dialog', (d) => d.accept().catch(() => {})); // "Leave site?" prompts

log(`attached to Chrome; poll every ${POLL_MS / 1000}s, submit timeout ${SUBMIT_TIMEOUT_MS / 1000}s`);

for (let attempt = 1; ; attempt++) {
  log(`--- attempt ${attempt} ---`);
  let result = 'retry';
  try {
    result = await runAttempt(page);
  } catch (e) {
    const msg = e.message.split('\n')[0];
    log(/Timeout/i.test(msg) ? `too slow (>${STEP_TIMEOUT_MS / 1000}s): ${msg}` : `attempt failed: ${msg}`);
  }
  if (result === 'done') break;
  await sleep(POLL_MS);
}
process.exit(0);
