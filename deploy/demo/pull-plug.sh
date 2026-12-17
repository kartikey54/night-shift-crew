#!/bin/zsh
# Pull-the-plug demo: start a short shift, SIGKILL it while a chore waits for the SonarQube gate,
# show the saved state, start it again and watch it pick up at the same step.
# Run under `script` so the terminal session is recorded as is.
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
export CLIPROXY_API_KEY=$(security find-generic-password -s cliproxyapi-api-key -w)
export ANTHROPIC_API_KEY=$CLIPROXY_API_KEY
export ANTHROPIC_BASE_URL=http://127.0.0.1:8317
export SONAR_TOKEN=$(security find-generic-password -s sonarcloud-token-nightshift -w)
cd ~/income-2027/hackathons/night-shift/crew-run
CFG=plug.config.json
OUT=../plug-run.out
: > $OUT
say_cmd() { print -P "%F{yellow}\$ $*%f"; }

say_cmd "node src/cli.ts run --config $CFG"
node src/cli.ts run --config $CFG >> $OUT 2>&1 &
PID=$!
tail -n +1 -f $OUT &
TAILPID=$!
# Wait (bounded, 20 min) until a chore has opened its pull request and is waiting for the gate.
for i in {1..240}; do grep -q "gatekeeper" $OUT && break; sleep 5; done
sleep 3
say_cmd "kill -9 $PID    # pull the plug in the middle of the job"
kill -9 $PID
sleep 2
kill $TAILPID 2>/dev/null
print
say_cmd "node src/cli.ts status --config $CFG"
node src/cli.ts status --config $CFG
print
say_cmd "node src/cli.ts run --config $CFG    # start it again"
node src/cli.ts run --config $CFG 2>&1 | tee -a $OUT | grep --line-buffered -v heartbeat &
RUNPID=$!
for i in {1..240}; do grep -qE "merged #|gate failed|rejected|needs a human" <(sed -n '/picked up again/,$p' $OUT) && break; sleep 5; done
sleep 2
say_cmd "kill -TERM (crew)    # demo over, stop the shift cleanly"
pkill -TERM -f "src/cli.ts run --config $CFG"
wait $RUNPID 2>/dev/null
print "done"
