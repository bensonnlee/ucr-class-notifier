import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseEnrollment,
  parseDetails,
  labelOf,
  rowToReading,
  compareReadings,
  evaluate,
  normalizeCrns,
} from './watch.mjs';

// Trimmed copies of what registrationssb.ucr.edu actually returns.
const ENROLLMENT_HTML = `
<section aria-labelledby="enrollmentInfo">
        <span class="status-bold">Enrollment Actual:</span> <span
                dir="ltr">42</span><br/>
        <span class="status-bold">Enrollment Maximum:</span> <span
                dir="ltr">50</span><br/>
        <span class="status-bold">Enrollment Seats Available:</span> <span
                dir="ltr">8</span>  <br/>
        <hr/>
        <span class="status-bold">Waitlist Capacity:</span> <span
                dir="ltr">2</span><br/>
        <span class="status-bold">Waitlist Actual:</span> <span
                dir="ltr">1</span><br/>
        <span class="status-bold">Waitlist Seats Available:</span> <span
                dir="ltr">1</span><br/>
</section>`;

const DETAILS_HTML = `
<section aria-labelledby="classDetails">
<span class="status-bold">Section Number:</span>
<span id="sectionNumber">023</span>
<br/>
<span class="status-bold">Subject:</span>
<span id="subject">Mechanical Engineering</span>
<br/>
<span class="status-bold">Course Number:</span>
<span id="courseNumber" style="display:none;">110</span>
<span id="courseDisplay">110</span>
<br/>
<span class="status-bold">Title:</span>
<span id="courseTitle">MECHANICS OF MATERIALS</span>
</section>`;

// One row of searchResults/searchResults JSON, trimmed to the fields we read.
const SEARCH_ROW = {
  courseReferenceNumber: '39719',
  subject: 'ME',
  courseNumber: '110',
  sequenceNumber: '023',
  enrollment: 42,
  maximumEnrollment: 50,
  seatsAvailable: 8,
  waitCapacity: 2,
  waitCount: 1,
  waitAvailable: 1,
};

const READING = {
  enrollmentActual: 42,
  enrollmentMax: 50,
  enrollmentAvailable: 8,
  waitlistCapacity: 2,
  waitlistActual: 1,
  waitlistAvailable: 1,
};

test('parseEnrollment reads every number off the page', () => {
  assert.deepEqual(parseEnrollment(ENROLLMENT_HTML), READING);
});

test('parseEnrollment throws on a page without waitlist numbers', () => {
  assert.throws(() => parseEnrollment('<html><body>An error has occurred</body></html>'), /waitlist/i);
});

test('parseDetails pulls subject, course, section and title', () => {
  assert.deepEqual(parseDetails(DETAILS_HTML), {
    subject: 'Mechanical Engineering',
    courseNumber: '110',
    sectionNumber: '023',
    title: 'MECHANICS OF MATERIALS',
  });
});

test('parseDetails returns null when the page has no title', () => {
  assert.equal(parseDetails('<html></html>'), null);
});

test('labelOf builds "Subject Number-Section Title"', () => {
  assert.equal(labelOf(parseDetails(DETAILS_HTML)), 'Mechanical Engineering 110-023 MECHANICS OF MATERIALS');
});

test('rowToReading maps a search JSON row onto the same shape as the page', () => {
  assert.deepEqual(rowToReading(SEARCH_ROW), READING);
});

test('compareReadings returns nothing when both sources agree', () => {
  assert.deepEqual(compareReadings(READING, rowToReading(SEARCH_ROW)), []);
});

test('compareReadings lists every field that differs', () => {
  const json = { ...READING, waitlistActual: 2, waitlistAvailable: 0 };
  assert.deepEqual(compareReadings(READING, json), [
    { field: 'waitlistActual', page: 1, json: 2 },
    { field: 'waitlistAvailable', page: 1, json: 0 },
  ]);
});

test('evaluate: open waitlist with no prior state -> notify', () => {
  assert.deepEqual(evaluate(undefined, { waitlistCapacity: 2, waitlistActual: 1 }), { open: true, notify: true });
});

test('evaluate: full waitlist -> closed, no notify', () => {
  assert.deepEqual(evaluate(undefined, { waitlistCapacity: 2, waitlistActual: 2 }), { open: false, notify: false });
});

test('evaluate: over-full waitlist counts as closed', () => {
  assert.deepEqual(evaluate(undefined, { waitlistCapacity: 2, waitlistActual: 3 }), { open: false, notify: false });
});

test('evaluate: already notified and still open -> no repeat text', () => {
  assert.deepEqual(evaluate({ notified: true }, { waitlistCapacity: 2, waitlistActual: 1 }), { open: true, notify: false });
});

test('evaluate: notify failed last time (notified=false) and still open -> try again', () => {
  assert.deepEqual(evaluate({ notified: false }, { waitlistCapacity: 2, waitlistActual: 1 }), { open: true, notify: true });
});

test('evaluate: zero-capacity waitlist never opens', () => {
  assert.deepEqual(evaluate(undefined, { waitlistCapacity: 0, waitlistActual: 0 }), { open: false, notify: false });
});

test('evaluate: open according to the JSON source alone still counts as open', () => {
  const page = { waitlistCapacity: 2, waitlistActual: 2 };
  const json = { waitlistCapacity: 2, waitlistActual: 1 };
  assert.deepEqual(evaluate(undefined, page, json), { open: true, notify: true });
});

test('evaluate: JSON source missing falls back to the page alone', () => {
  assert.deepEqual(evaluate(undefined, { waitlistCapacity: 2, waitlistActual: 2 }, null), { open: false, notify: false });
});

test('normalizeCrns accepts strings, numbers and {crn,label} objects', () => {
  assert.deepEqual(normalizeCrns(['39719', 12345, { crn: '55555', label: 'My class' }]), [
    { crn: '39719', label: null },
    { crn: '12345', label: null },
    { crn: '55555', label: 'My class' },
  ]);
});

test('normalizeCrns drops blanks and duplicates', () => {
  assert.deepEqual(normalizeCrns(['39719', '', null, ' 39719 ']), [{ crn: '39719', label: null }]);
});
