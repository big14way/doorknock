#!/bin/bash
# Pull-the-plug test: start a short night under the watchdog, kill the night process twice with SIGKILL, let it finish.
RUN=plug-2026-12-22
LOG=runs/$RUN/night-shift.log
OUT=dev/plug.out
stamp() { date -u "+%Y-%m-%dT%H:%M:%SZ"; }
node src/watch.ts --run $RUN --only omahwhatsapp,nimstamp,reactpractice2,dex_solustionspeedrun --no-pull-requests >> $OUT 2>&1 &
WATCH=$!
echo "$(stamp)  operator  started the watchdog (pid $WATCH)" >> $OUT
wait_for() { until grep -q "$1" $LOG 2>/dev/null; do sleep 2; kill -0 $WATCH 2>/dev/null || return 1; done; }
kill_night() {
  PID=$(pgrep -f "src/night.ts --run $RUN" | head -1)
  [ -n "$PID" ] || { echo "$(stamp)  operator  no night process to kill" >> $OUT; return; }
  kill -9 $PID
  echo "$(stamp)  operator  kill -9 $PID ($1)" >> $OUT
}
# first pull: in the middle of the queue, once the first repository has its result
wait_for " result " && sleep 8 && kill_night "first pull: between repositories"
# second pull: in the middle of a repair, 25 seconds after the repair branch is made
wait_for " branch " && sleep 25 && kill_night "second pull: Tirion is repairing"
wait $WATCH
echo "$(stamp)  operator  the watchdog exited with code $?" >> $OUT
