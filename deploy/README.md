# Running the crew unattended

A supervisor runs `node src/cli.ts run`. It resumes the unfinished shift if there is one, otherwise it
starts a new one. If the process crashes or is killed, the supervisor starts it again and the shift
carries on from its checkpoints. Finished steps are not repeated.

Exit codes: 0 means the shift is over (or was stopped with SIGINT/SIGTERM), so the supervisor leaves
it alone. Anything else is a crash and the supervisor restarts it after 30 seconds.

## The wrapper

`run-crew.sh` loads secrets (`SONAR_TOKEN`, `ANTHROPIC_API_KEY`, `CLIPROXY_API_KEY`, ...) from `.env`
in the repo, or from the file in `NIGHTSHIFT_ENV_FILE`, then execs the crew. Make it executable
(`chmod +x deploy/run-crew.sh`) and keep the env file private (`chmod 600 .env`). Supervisors start
with a small `PATH`, so add `PATH=...` to the env file if `node`, `git`, `gh` or `tirion` live
somewhere unusual.

## macOS (launchd)

1. In `launchd/com.nightshift.crew.plist`, replace `__WRAPPER_PATH__` with the absolute path of
   `run-crew.sh` and `__REPO_DIR__` with the absolute path of this repo.
2. `cp deploy/launchd/com.nightshift.crew.plist ~/Library/LaunchAgents/`
3. `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.nightshift.crew.plist`

`KeepAlive` has `SuccessfulExit` set to false, so launchd restarts only on a non-zero exit.
`ThrottleInterval` is 30 seconds. Stop it with `launchctl bootout gui/$(id -u)/com.nightshift.crew`.

## Linux (systemd)

1. In `systemd/nightshift.service`, replace the same two placeholders.
2. `cp deploy/systemd/nightshift.service ~/.config/systemd/user/`
3. `systemctl --user daemon-reload && systemctl --user start nightshift`

`Restart=on-failure` with `RestartSec=30`. Stop it with `systemctl --user stop nightshift`.

## Logs

Both templates send stdout and stderr to `runs/supervisor.log`. Create `runs/` once before the
first start (`mkdir -p runs`): the supervisor opens the log file before the wrapper runs. The shift's own log and report are in
`runs/<shiftId>/`. `node src/cli.ts status` shows where the shift is, and `<stateDir>/heartbeat` holds
the time of the last heartbeat.
