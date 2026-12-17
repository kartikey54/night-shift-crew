# Run logs

Each shift writes one folder here, named after its shift id (for example `shift-20261216-2300`).
These folders are committed: they are the record of what the crew did.

Files in a run folder:

- `events.jsonl`: one JSON object per line for each event of the shift (scans, chores, workflow
  checkpoints, rate limit pauses, report steps). This is the machine-readable log.
- `night-shift.log`: the same shift as plain text, one line per event: time, role, message.
  Tokens are masked.
- `MORNING-REPORT.md`: the morning report in Markdown: numbers, cost, what needs you, what was
  merged, what was left alone, what went wrong and a timeline.
- `MORNING-REPORT.html`: the same report as a standalone HTML page. It plays the voice note when
  `MORNING-REPORT.m4a` exists.
- `MORNING-REPORT.txt`: a short spoken version of the report, about a minute read aloud.
- `MORNING-REPORT.m4a`: the spoken version rendered by the macOS `say` command. It is missing when
  `say` is not available or the render failed.
