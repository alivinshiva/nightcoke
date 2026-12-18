# Pull-the-plug resume test

Run: `run-2026-12-17T18-08-26-883Z`
Date: 2026-12-17 (UTC)

The 6-hour shift was started detached with `pnpm night-shift --hours 6` under
`systemd-inhibit --what=idle:sleep`.

## Kill

At `2026-12-17T18:14:06Z`, every NightCoke/Tirion process was killed with
`SIGKILL`: `systemd-inhibit`, `pnpm`, the `tsx`/`node` orchestrator, the active
`tirion` child, its telemetry child and its child sleep inhibitor.

State left on disk (`runs/state.json`):

- heartbeat: `2026-12-17T18:13:00.092Z`
- `dotenv 16.0.3 -> 18.0.10`: **verified**, attempts `1`
- `semver 7.5.4 -> 7.8.6`: **fixing**, attempts `1`
- `debug`, `picocolors`, `minimist`, `ms`: pending

## Resume

The shift was relaunched with the same command at `2026-12-17T18:14:12Z`.
Checkpoint recovery logged at `2026-12-17T18:14:14.572Z`:

```text
[2026-12-17T18:14:14.572Z] Resumed checkpoint: reset 1 in-flight task(s) to pending; verified work is skipped.
[2026-12-17T18:14:14.574Z] Night shift started: 6h, target /home/getset/Developer/nightncoke/fixtures/demo-app, models zai:glm-4.5-flash, groq:openai/gpt-oss-120b, openrouter:nvidia/nemotron-3-ultra-550b-a55b:free.
[2026-12-17T18:14:15.005Z] Cycle 2: discovered 0 update(s), queued 0 new task(s).
[2026-12-17T18:14:15.006Z] Fixer starting semver 7.5.4 -> 7.8.6 (attempt 1).
```

## Result

- `dotenv` stayed **verified** and was not repeated.
- The interrupted in-flight attempt (`semver`) was reset to pending without
  consuming the bounded retry budget, retried, then verified at
  `2026-12-17T18:16:19.147Z` (`tests passed; quality gate OK`).
- Verified work is committed only after the tests + SonarQube gate pass, and
  the original six-hour clock was extended by a fresh `--hours 6` on resume
  (resumed deadline `2026-12-18T00:14:14Z`), so the resumed run is itself a
  continuous six-hour shift.
