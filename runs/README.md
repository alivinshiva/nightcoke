# Run evidence

This directory holds append-only evidence from NightCoke shifts.

| File | Meaning |
|---|---|
| `state.json` | Durable checkpoint: queue, task status, attempts, heartbeat. |
| `events.jsonl` | Timestamped machine-readable events (one JSON object per line). |
| `session.log` | Human-readable timestamped timeline. |
| `morning-report.md` | Reporter output: done, failed, needs a human, gate status. |
| `RESUME_TEST.md` | Pull-the-plug test: kill, checkpoint recovery and post-resume result. |
| `RUN_SUMMARY.md` | Final shift summary: duration, tasks, branches, gate and links. |

The files are written continuously and are safe to commit after a shift. They are
never backdated or edited by hand.
