# NightCoke

**An overnight dependency crew that fixes one package at a time, and refuses to merge anything until tests and SonarQube agree.**

Built for the [WeMakeDevs Night Shift](https://www.wemakedevs.org/hackathons/nightshift) hackathon (Dec 17–23, 2026) with **Tirion**, **Omega**, and **SonarQube Cloud**.

NightCoke is not a chatbot with a cron job. It is a small, durable crew:

```
                 ┌──────────────────────────────────────────────┐
                 │              runs/state.json                 │
                 │  queue · status · attempts · heartbeat       │
                 └───────────────┬──────────────────────────────┘
                                 │ checkpoint after every step
   ┌─────────┐    ┌─────────────▼─────────────┐    ┌──────────┐    ┌──────────┐
   │  Scout  │───▶│          Fixer            │───▶│ Verifier │───▶│ Reporter │
   │ (Omega) │    │ (Tirion headless worker)  │    │ tests +  │    │ (Omega)  │
   └─────────┘    └───────────────────────────┘    │ SonarQube│    └──────────┘
        │                    │                     └────┬─────┘
        │ npm outdated       │ isolated git worktree      │ quality gate
        ▼                    ▼                            ▼
   prioritized queue    one branch per package      PASS → commit branch
                                                     FAIL → record + retry once
```

## What each agent does

| Role | Runtime | Job |
|---|---|---|
| **Scout** | Omega (`runAgent`) | Reads `npm outdated`, ranks updates by risk, and writes a durable one-package-at-a-time queue. |
| **Fixer** | Tirion (`tirion --prompt`) | Works in an isolated git worktree, updates the manifest/lockfile, adapts code, and runs the target test suite. On a retry it receives the previous SonarQube/test failure from the task checkpoint. |
| **Verifier** | Tests + SonarQube API | Re-runs tests, runs the Sonar scanner on the branch, polls the quality gate, and only then allows a commit. |
| **Reporter** | Omega (`runAgent`) + deterministic renderer | Writes `runs/morning-report.md`: verified, failed, needs a human, gate policy, honest timeline, plus an Omega-written briefing (deterministic sections stay even if models are down). |

Nothing is merged to `main` by the crew. A verified change becomes a local branch named `nightcoke/<package>@<version>` for a human to review and open as a PR.

## Why it qualifies

- **Tirion does every code change.** The Fixer is a headless Tirion worker, not a shell script.
- **Omega runs the team.** Scout ranks the queue and Reporter writes the morning briefing through Omega's `runAgent` with model fallback; roles hand off through typed state.
- **SonarQube is a gate, not a badge.** A change is only committed after the quality gate passes. The default gate is never weakened.
- **Durable by design.** State is written atomically after every step, with append-only JSONL evidence.
- **Pull-the-plug safe.** Kill the process mid-task; the next start resets in-flight work to `pending`, skips verified work, and retries safely.

## Quick start

### Prerequisites

- Node.js **22.18+**
- `pnpm`
- [Tirion](https://www.tirioncode.com/) on `PATH`
- [Omega](https://github.com/future-agi/omega) on `PATH`
- A model provider key (Z.ai, Groq, OpenRouter, Alibaba DashScope, or Tencent TokenHub)
- A SonarQube Cloud account and project (free for public repos)

### Install

```bash
cp .env.example .env
# fill in at least one model key and your SonarQube settings
chmod 600 .env
pnpm install
pnpm run doctor
```

### Run one cycle

```bash
pnpm once
pnpm status
```

### Run the overnight shift

```bash
# default: 6 hours, polling every 5 minutes
pnpm night-shift

# or override
pnpm night-shift --hours 6 --target fixtures/demo-app
```

Keep the machine awake:

```bash
systemd-inhibit --what=idle:sleep --why="NightCoke night shift" pnpm night-shift
```

## SonarQube setup

1. Create a **public** GitHub repo and import it into SonarQube Cloud.
2. Copy the project key and organization into `.env`:

```dotenv
SONAR_TOKEN=...
SONAR_HOST_URL=https://sonarcloud.io
SONAR_PROJECT_KEY=your-sonar-project-key
SONAR_ORGANIZATION=your-sonar-org
```

3. Add the same values as GitHub repository **variables** (`SONAR_PROJECT_KEY`, `SONAR_ORGANIZATION`, `SONAR_HOST_URL`) and `SONAR_TOKEN` as a **secret**.
4. Keep the default **Sonar way** quality gate. Do not weaken it.
5. The workflow in `.github/workflows/ci.yml` runs typecheck, tests with coverage, and the Sonar scan on every push and PR.

`sonar-project.properties` excludes the demo fixture, runtime logs, worktrees, and coverage output from analysis.

## Pull-the-plug test

```bash
# terminal 1
pnpm night-shift

# terminal 2 — kill it hard mid-task
pkill -9 -f "src/index.ts run"

# restart
pnpm night-shift
```

Expected evidence:

- `runs/state.json` shows in-flight tasks reset to `pending` on restart.
- `runs/events.jsonl` contains a `Resumed checkpoint` step and a new `cycle.started`.
- Verified tasks are skipped; their branches are not recreated.
- `runs/session.log` keeps the original timeline and appends the resumed one.

## Project layout

```
src/
  agents/          Scout, Fixer, Verifier, Reporter
  lib/             state, env, exec, git, sonar, models, logging
  orchestrator/    durable crew loop
  cli.ts           CLI commands (doctor, status, once, run, report, reset)
  index.ts         process entrypoint
tests/             unit tests for state, scout, verification, reporter, libs
fixtures/demo-app/ small target app with intentionally outdated dependencies
runs/              append-only evidence: state, events, session log, morning report
.github/workflows/ CI + SonarQube scan
```

## Commands

| Command | Purpose |
|---|---|
| `pnpm run doctor` | Check keys, Tirion/Omega, git, target, SonarQube config |
| `pnpm status` | Show checkpoint summary |
| `pnpm once` | One full crew cycle |
| `pnpm night-shift` | Unattended run (`NIGHTCOKE_HOURS`, default 6) |
| `pnpm report` | Rebuild `runs/morning-report.md` |
| `pnpm reset` | Archive the checkpoint and start fresh |
| `pnpm test` / `pnpm test:coverage` | Unit tests / coverage |
| `pnpm typecheck` | TypeScript check |

## Configuration

All configuration lives in `.env` (never committed). See `.env.example` for every option. The important ones:

| Variable | Default | Meaning |
|---|---|---|
| `NIGHTCOKE_MODELS` | Z.ai → Groq → OpenRouter | Fallback chain for Omega agents |
| `NIGHTCOKE_TARGET` | `fixtures/demo-app` | Folder whose dependencies are updated |
| `NIGHTCOKE_HOURS` | `6` | Unattended shift length |
| `NIGHTCOKE_POLL_SECONDS` | `300` | Idle re-scan interval |
| `NIGHTCOKE_MAX_TASKS` | `6` | Tasks per cycle |
| `NIGHTCOKE_MAX_ATTEMPTS` | `2` | Bounded retries per task |
| `NIGHTCOKE_TIRION_ACCESS` | `auto` | Tirion headless access mode |
| `NIGHTCOKE_TIRION_ALLOW_NETWORK` | `true` | Pass `--allow-network` so Fixer can install packages |
| `NIGHTCOKE_TIRION_MAX_MODEL_REQUESTS` | `16` | Bounded model requests per Tirion run |
| `NIGHTCOKE_TIRION_FALLBACK_PROVIDER` / `_MODEL` | `openrouter` / Nemotron Ultra free | Optional second Tirion provider if the primary fails |
| `NIGHTCOKE_COVERAGE_COMMAND` | `pnpm test:coverage` | Coverage command run before the Sonar scan |
| `NIGHTCOKE_NPM_BIN` | `npm` | Package manager binary used by Scout/Fixer |
| `NIGHTCOKE_SONAR_POLL_MS` / `_TIMEOUT_SECONDS` | `5000` / `180` | Quality-gate polling |
| `NIGHTCOKE_SONAR_REQUIRED` | `true` | Fail closed when SonarQube is unavailable |
| `NIGHTCOKE_DRY_RUN` | `false` | Scout + report only |

Set `SONAR_HOST_URL` to `https://sonarcloud.io` for SonarQube Cloud, or to `http://127.0.0.1:9000` when validating against a local SonarQube Community instance. The scanner and coverage config use the same API in both cases.

Set `NIGHTCOKE_SONAR_BRANCH_ANALYSIS=false` when only the main-branch gate is available. That includes self-hosted SonarQube Community Edition and the SonarCloud Free plan, which does not expose non-main branch quality-gate data. Keep it `true` on SonarCloud paid plans or SonarQube Developer+, where each task branch gets its own analysis and quality-gate check.

## Safety

- `.env` is gitignored and chmod `600`; only `.env.example` is committed.
- Every change happens in a separate git worktree under `.nightcoke/` (gitignored).
- The Fixer is instructed not to commit, tag, push, or open PRs.
- The Verifier fails closed: no SonarQube token + required gate = task failed, not silently merged.
- Logs redact keys, tokens, secrets, and authorization headers.
- No employer code, customer data, or private repositories are used.

## Built with

- **Tirion** — primary coding tool and headless Fixer worker.
- **Omega** (`@future-agi/omega-core`) — agent runtime for Scout and Reporter, with model fallback.
- **SonarQube Cloud** — quality gate and scanner.
- Model providers: Z.ai GLM Flash (primary), Groq, OpenRouter (fallbacks).

## License

MIT — see [LICENSE](LICENSE).
