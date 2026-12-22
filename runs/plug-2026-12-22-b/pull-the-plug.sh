#!/bin/bash
# Pull-the-plug test: a short night under the watchdog; the night process gets SIGKILL twice.
RUN=plug-2026-12-22-b
LOG=runs/$RUN/night-shift.log
OUT=dev/plug-b.out
stamp() { date -u "+%Y-%m-%dT%H:%M:%SZ"; }
node src/watch.ts --run $RUN --min-hours 0.05 --only reactpractice2,nimstamp,dex_solustionspeedrun --no-pull-requests >> $OUT 2>&1 &
WATCH=$!
echo "$(stamp)  operator  started the watchdog (pid $WATCH)" >> $OUT
wait_for() { until grep -q "$1" $LOG 2>/dev/null; do sleep 2; kill -0 $WATCH 2>/dev/null || return 1; done; }
kill_night() {
  PID=""
  until [ -n "$PID" ]; do PID=$(pgrep -f "src/night.ts --run $RUN" | head -1); [ -n "$PID" ] || sleep 2; kill -0 $WATCH 2>/dev/null || return 1; done
  kill -9 $PID
  echo "$(stamp)  operator  kill -9 $PID ($1)" >> $OUT
}
# first pull: in the middle of a repair, 25 seconds after the repair branch is made
wait_for " branch " && sleep 25 && kill_night "first pull: Tirion is in the middle of the repair"
# second pull: between repositories, 8 seconds after the first repository has its result
wait_for " result " && sleep 8 && kill_night "second pull: the next repository has just started"
wait $WATCH
echo "$(stamp)  operator  the watchdog exited with code $?" >> $OUT
