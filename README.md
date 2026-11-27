# ucr-class-notifier

Texts you the moment a waitlist spot opens in a UCR class.

Give it a list of CRNs. Every minute it checks each one on UCR's registration
site and sends you a text when **Waitlist Actual drops below Waitlist
Capacity**. No UCR login needed.

```
11:52:03 39719  waitlist full  enrolled 42/50  waitlist 2/2  [json agrees]  Mechanical Engineering 110-023 MECHANICS OF MATERIALS
11:53:04 39719  WAITLIST OPEN  enrolled 42/50  waitlist 1/2  [json agrees]  Mechanical Engineering 110-023 MECHANICS OF MATERIALS
11:53:05 39719  texted +19515551234 (spot open)
```

The repo also includes a [registration bot](#registration-bot) that submits
your saved plan for you when the registration site is struggling.

## Limitations

- **It only runs while your computer does.** There is no server. The watcher
  is a script on your laptop, so the laptop has to stay on, awake and online.
  Close the lid and it stops checking.
- **Free texting needs a Mac.** The default `messages` method sends through
  the Messages app, so it needs macOS signed in to iMessage, and the number
  you text must be reachable by iMessage. On Windows or Linux, use the
  `twilio` method (paid Twilio account) or `none` (terminal log only).
- **UCR only.** The URLs and page parsing are written for
  `registrationssb.ucr.edu`.
- **It notifies, it does not enroll.** You still have to add yourself to the
  waitlist before someone else does.
- **Checks once a minute** by default (10 seconds minimum), so a spot can open
  and be taken between checks.

### Adding another messaging service

Texting lives in one function, `sendText` in `watch.mjs`. Each method is a
single `if` block that takes the message body and sends it. Adding Discord,
Slack, Telegram, ntfy or email means adding one more block (for Discord, a
`fetch` POST to a webhook URL) and listing the new method name in
`notifyProblem`. A webhook-based method would also remove the Mac
requirement. Pull requests welcome.

## Setup

Needs [Node.js](https://nodejs.org) 20 or newer.

```sh
git clone https://github.com/bensonnlee/ucr-class-notifier.git
cd ucr-class-notifier
npm install
cp watch.config.example.json watch.config.json
```

Edit `watch.config.json`:

```json
{
  "term": "202640",
  "intervalSeconds": 60,
  "crossCheck": true,
  "crns": ["39719", { "crn": "12345", "label": "my other class" }],
  "notify": { "method": "messages", "to": "+19515551234" }
}
```

| Key               | Meaning                                                                                                   |
| ----------------- | --------------------------------------------------------------------------------------------------------- |
| `term`            | Term code: year plus `10` winter, `20` spring, `30` summer, `40` fall. `202640` is Fall 2026.              |
| `crns`            | Classes to watch, as plain strings or `{ "crn", "label" }`. Without a label the course name is looked up. |
| `intervalSeconds` | Seconds between checks.                                                                                   |
| `crossCheck`      | `false` skips the second data source (fewer requests, no mismatch texts).                                 |
| `notify.to`       | Your phone number.                                                                                        |
| `notify.method`   | `messages`, `twilio` or `none`. See below.                                                                |

Notify methods:

- `messages`: free, sends through the Messages app on your Mac. The first
  send shows a "Terminal wants to control Messages" prompt; click OK.
- `twilio`: also set `accountSid`, `authToken` and `from` (your Twilio number)
  inside `notify`.
- `none`: only log to the terminal.

`watch.config.json` is git-ignored, so your phone number and any Twilio
credentials stay on your machine.

Confirm texting works:

```sh
node watch.mjs test-notify
```

## Run

```sh
npm run watch:awake    # keeps the Mac from sleeping while it runs
npm run watch          # plain version, any OS
```

Leave the terminal open. Ctrl+C stops it. The config file is re-read on every
check, so you can add or remove CRNs without restarting.

| Command                      | What it does                                 |
| ---------------------------- | -------------------------------------------- |
| `node watch.mjs once`        | Check every CRN one time and print, no texts |
| `node watch.mjs test-notify` | Send a test text using the config's `notify` |
| `npm test`                   | Run the unit tests                           |

`WATCH_CONFIG=/path/to/other.json npm run watch` uses a different config file.

## How it works

Each CRN is read from two places on the registration site:

1. the public enrollment page (the "Enrollment/Waitlist" tab in a class's
   details popup), and
2. the class-search JSON that the site's own search table is built from.

A spot counts as open if **either** source shows room on the waitlist. If the
two sources **disagree** on any number, you get a text with both sets of
numbers.

Each kind of text is sent once per event: once per opening, once per
disagreement. When the waitlist fills back up (or the sources agree again) the
watcher re-arms. A text that fails to send is retried on the next check.

The bracket in each log line is the cross-check result: `json agrees`,
`JSON DIFFERS: ...` with the differing numbers, or `json UNAVAILABLE: ...` if
the search API could not be read that time (logged, not texted).

## Registration bot

`bot.mjs` is a separate tool for registration day, when the site keeps
crashing. It retries until your saved plan is registered. macOS with Google
Chrome only.

Every attempt walks the real path in: landing page -> **Register for Classes**
-> pick the term -> **Continue**. If the site bounces back to the landing page
(the outage), it waits 5 seconds and tries again. Once the registration page
loads it runs **Plans -> Add All -> Submit**. Any step slower than 5 seconds
counts as a hang and it starts over. It stops when every section in your plan
shows *Registered*.

It drives a Chrome window you are already logged in to, so it never sees your
password or Duo.

### Setup (once)

```sh
npm install
npm run chrome
```

`npm run chrome` opens a **separate** Chrome window with its own profile
(`~/.chrome-ucr-reg`) and a debugging port. Chrome does not allow remote
control of your everyday profile, which is why it gets its own. Log in to UCR
in that window (SSO + Duo). The profile keeps the session.

### Run

```sh
npm start
```

Leave both the terminal and the bot's Chrome window open. `npm run start:awake`
does the same but stops your Mac from sleeping. Ctrl+C stops the bot.

If the session expires, the bot prints `LOGIN NEEDED` and keeps polling. Sign
in again in its Chrome window and it carries on by itself.

### Options (environment variables)

| Variable            | Default                 | Meaning                                             |
| ------------------- | ----------------------- | --------------------------------------------------- |
| `TERM_NAME`         | `Fall 2026`             | Term to pick if the site asks                       |
| `PLAN_INDEX`        | `0`                     | Which plan's Add All to use if you have several     |
| `POLL_MS`           | `5000`                  | Wait between attempts while the site is down        |
| `STEP_TIMEOUT_MS`   | `5000`                  | Max time for any step; slower = fail and start over |
| `SUBMIT_TIMEOUT_MS` | `30000`                 | How long to let Submit spin before starting over    |
| `KEEP_GOING`        | unset                   | Set to `1` to keep retrying after real errors       |
| `CDP_URL`           | `http://localhost:9222` | Where the bot's Chrome is listening                 |

Example: `TERM_NAME="Winter 2027" SUBMIT_TIMEOUT_MS=120000 npm start`

## Disclaimer

Not affiliated with UC Riverside. Use it on your own account, keep the check
interval reasonable, and follow the university's policies.

## License

[MIT](LICENSE)
