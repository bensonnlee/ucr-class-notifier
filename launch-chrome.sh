#!/bin/sh
# Starts a separate Chrome window that the bot can attach to.
#
# Chrome refuses remote debugging on your normal profile, so this uses its own
# profile folder (~/.chrome-ucr-reg). Log in to UCR in this window ONCE; the
# profile remembers the session for future runs.

PORT="${CDP_PORT:-9222}"
PROFILE="${CHROME_PROFILE:-$HOME/.chrome-ucr-reg}"
URL="https://registrationssb.ucr.edu/StudentRegistrationSsb/ssb/classRegistration/classRegistration"
CHROME="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"

if curl -sf "http://localhost:$PORT/json/version" >/dev/null 2>&1; then
  echo "Chrome is already listening on port $PORT. Use that window."
  exit 0
fi

if [ ! -x "$CHROME" ]; then
  echo "Chrome not found at: $CHROME" >&2
  exit 1
fi

mkdir -p "$PROFILE"
echo "Launching Chrome with profile $PROFILE on port $PORT ..."
"$CHROME" \
  --remote-debugging-port="$PORT" \
  --user-data-dir="$PROFILE" \
  --no-first-run \
  --no-default-browser-check \
  "$URL" >/dev/null 2>&1 &

echo "Log in to UCR in the new window (SSO + Duo), then run: npm start"
