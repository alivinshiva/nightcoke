# NightCoke morning report

Generated: 2026-12-16T19:59:26.450Z
Run: `run-2026-12-16T19-58-35-807Z` · started 2026-12-16T19:58:35.807Z · cycles 2
Target: `/home/getset/Developer/nightncoke/fixtures/demo-app`

## What happened

- **Verified:** 0
- **Failed or blocked:** 1
- **Still queued:** 5
- **Heartbeat:** 2026-12-16T19:59:26.450Z

| Package | From | To | Status | Attempts |
|---|---|---|---|---|
| dotenv | 16.0.3 | 18.0.10 | failed | 1 |
| semver | 7.5.4 | 7.8.6 | pending | 0 |
| debug | 4.3.4 | 4.4.3 | pending | 0 |
| picocolors | 1.0.0 | 1.1.1 | pending | 0 |
| minimist | 1.2.6 | 1.2.8 | pending | 0 |
| ms | 2.1.2 | 2.1.3 | pending | 0 |

## Needs a human

- `dotenv` (16.0.3 → 18.0.10): git worktree failed: fatal: invalid reference: HEAD

## Gate policy

Every code change was handed to **Tirion**, then verified by tests and the SonarQube quality gate (optional in this run). Verified branches are committed locally as `nightcoke/<task-id>`; nothing is merged to `main` by the crew.

## Honest notes

- Logs are append-only: `runs/events.jsonl` and `runs/session.log`.
- Durable checkpoint: `runs/state.json`. Killing the process mid-task leaves the task in `fixing`/`verifying`; the next start resets it to `pending` and retries without repeating verified work.
- Model fallback order: zai:glm-4.5-flash → groq:openai/gpt-oss-120b → openrouter:nvidia/nemotron-3-ultra-550b-a55b:free.
