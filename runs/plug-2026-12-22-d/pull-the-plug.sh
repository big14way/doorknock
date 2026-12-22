#!/bin/bash
# Pull-the-plug test of a checks-only night: no GitHub login, no Tirion, no model key in the environment, and only node, npm and git on the PATH (no pnpm, no Yarn).
# The night process gets SIGKILL twice; the watchdog restarts it.
RUN=plug-2026-12-22-d
LOG=runs/$RUN/night-shift.log
OUT=dev/plug-d.out   # its operator lines are kept here as operator.log
stamp() { date -u "+%Y-%m-%dT%H:%M:%SZ"; }
node src/watch.ts --run $RUN --checks-only --only reactpractice2,bigjar,deltaedu --min-hours 0 >> $OUT 2>&1 &
WATCH=$!
echo "$(stamp)  operator  started the watchdog (pid $WATCH), checks only, no keys in the environment" >> $OUT
wait_for() { until grep -q "$1" $LOG 2>/dev/null; do sleep 2; kill -0 $WATCH 2>/dev/null || return 1; done; }
kill_night() {
  PID=""
  until [[ -n "$PID" ]]; do PID=$(pgrep -f "src/night.ts --run $RUN" | head -1); [[ -n "$PID" ]] || sleep 2; kill -0 $WATCH 2>/dev/null || return 1; done
  kill -9 "$PID"
  echo "$(stamp)  operator  kill -9 $PID ($1)" >> $OUT
}
# first pull: 20 seconds after the first failed check, while the crew waits to look a second time
wait_for " broken" && sleep 20 && kill_night "first pull: in the middle of one repository's check"
# second pull: 8 seconds after the first repository has its result
wait_for " result " && sleep 8 && kill_night "second pull: the next repository has just started"
wait $WATCH
echo "$(stamp)  operator  the watchdog exited with code $?" >> $OUT
