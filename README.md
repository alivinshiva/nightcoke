# NightCoke

[![CI](https://github.com/alivinshiva/nightcoke/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/alivinshiva/nightcoke/actions/workflows/ci.yml)
[![Quality Gate Status](https://sonarcloud.io/api/project_badges/measure?project=alivinshiva_nightcoke&metric=alert_status)](https://sonarcloud.io/summary/new_code?id=alivinshiva_nightcoke)
[![Coverage](https://sonarcloud.io/api/project_badges/measure?project=alivinshiva_nightcoke&metric=coverage)](https://sonarcloud.io/summary/new_code?id=alivinshiva_nightcoke)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**An unattended repo-maintenance crew that fixes failing checks, SonarQube issues, and dependency drift — and refuses to merge anything until tests and SonarQube agree.**

Built for the [WeMakeDevs Night Shift](https://www.wemakedevs.org/hackathons/nightshift) hackathon (Dec 17–23, 2026) with **Tirion**, **Omega**, and **SonarQube Cloud**.

NightCoke is not a chatbot with a cron job. It is a small, durable crew that watches the repo continuously, not just when you remember to run a repair:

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
| **Reporter** | Omega (`runAgent`) + Omega workflow (`AgentWorkflowRunner`) + deterministic renderer | Runs the morning incident timeline as an Omega tool-step workflow, writes `runs/morning-report.md`: verified, failed, needs a human, gate policy, watched PRs, honest incidents and recovery, plus an Omega-written briefing (deterministic sections stay even if models are down). |
| **Watchers** | Deterministic loop | Each cycle re-reads production SonarQube open issues, the configured repair check, dependency drift, and (when enabled) viewer-authored GitHub PRs, turning new work into durable tasks. |

A verified change becomes a local branch named `nightcoke/<task-id>`. With GitHub integration enabled it is also pushed and opened as a pull request. **Auto-merge is off by default**; the loopback dashboard can opt into green-only auto-merge, and every merge still requires green CI, no conflicts, and a passing SonarQube analysis bound to the exact PR head.

## Why it qualifies

- **Tirion does every code change.** The Fixer is a headless Tirion worker, not a shell script.
- **Omega runs the team.** Scout ranks the queue and Reporter writes the morning briefing through Omega's `runAgent` with model fallback; roles hand off through typed state. The Morning Report's incident/recovery timeline runs as a real Omega workflow (`defineWorkflow`, `toolStep`, `ToolRegistry`, `AgentWorkflowRunner`), and each run logs its workflow ID, run ID, trace ID, and superstep count.
- **SonarQube is a gate, not a badge.** A change is only committed after the quality gate passes. The default gate is never weakened.
- **The repo is the work queue.** Open SonarQube issues, failing repair checks, dependency drift, and watched PR/CI failures all become resumable tasks — one long-running `pnpm night-shift` keeps watching and acting.
- **Durable by design.** State is written atomically after every step, with append-only JSONL evidence.
- **Pull-the-plug safe.** Kill the process mid-task; the next start resets in-flight work to `pending`, skips verified work, and retries safely.

## Evidence from real runs

- **6-hour night shift** — [RUN_SUMMARY.md](runs/RUN_SUMMARY.md): 2026-12-17T18:08Z → 2026-12-18T00:14Z (6h 6m), 69 cycles, 6/6 dependency updates verified on the first attempt, 0 failed, SonarQube gate OK, SonarCloud coverage 93.2% at that time. Raw trail: [runs/events.jsonl](runs/events.jsonl), [runs/session.log](runs/session.log), [runs/state.json](runs/state.json), [runs/morning-report.md](runs/morning-report.md).
- **Pull-the-plug test** — [RESUME_TEST.md](runs/RESUME_TEST.md): all NightCoke/Tirion processes were killed with `SIGKILL` while `semver` was in flight; restart preserved the verified `dotenv` task, reset only the interrupted attempt, and completed all six updates.
- **Live SonarQube watcher** — a self-dogfood `pnpm once` fetched the three open `typescript:S8786` issues on `main` from SonarCloud and queued all three as `sonar-*` tasks. The three regex warnings are fixed on `main` with linear-time string trims in `src/lib/strings.ts` and regression tests.
- **Simulation harness** — `pnpm simulate` exercises an external target plus a bare origin, fake GitHub/SonarQube/npm servers, scripted Tirion failures, developer pushes, PR edge cases, handoffs, requeues, auto-merge and publishing. See [Dynamic simulation harness](#dynamic-simulation-harness).
- **CI + SonarQube** — every push to `main` runs typecheck, tests with coverage, and a SonarCloud scan in [.github/workflows/ci.yml](.github/workflows/ci.yml); the badges above link to the live results.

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

### Add your own repo as a project (guided setup)

NightCoke runs against any local git checkout — you do not need to copy it into the target repo.
Add a project once, answer the guided setup (or pass flags for automation), and NightCoke stores the
profile and keys locally:

```bash
pnpm project detect /path/to/your/repo   # inspect stack, requirements, and key guide (writes nothing)
pnpm project add /path/to/your/repo      # guided setup; keys are hidden while typing
# non-interactive example (imports keys from env/.env; never pass secrets as CLI args):
pnpm project add /path/to/your/repo --yes --id my-app \
  --sonar-project my-sonar-key --sonar-org my-org \
  --github-repo owner/my-app --github-enabled

pnpm doctor --project my-app
pnpm once --project my-app
pnpm dashboard --project my-app
```

`project add` prints a quick overview before saving:

- **Detected stack:** languages, package manager, frameworks, test/typecheck commands, git remote/branch, and Sonar settings — read from `package.json`, lockfiles, `tsconfig`, `sonar-project.properties`, source extensions, and git metadata. Detection never executes the target.
- **Requirements:** Node.js 22.18+, git checkout, test command, Tirion/Omega on `PATH`, a model provider key, SonarQube token/key/organization, and optional GitHub token/repo.
- **Scope note:** automatic dependency upgrades are currently Node.js/npm-oriented; repair checks and SonarQube tasks work for other stacks once a check/scanner is configured.

**Local key storage:** profiles live in `~/.config/nightcoke/projects.json`; keys live separately in
`~/.config/nightcoke/secrets.json` (override with `NIGHTCOKE_HOME`). The directory is chmod `0700`
and files are chmod `0600`, outside the target repo and NightCoke's git tree. Secrets are never
printed in full, logged, or returned by the dashboard API. `pnpm project list` and `pnpm project show <id>`
only report whether a key is configured. `pnpm project remove <id>` removes the profile and its local secrets.

### Manage multiple projects in the dashboard

When started with config, the dashboard shows a **Project** selector; switching projects reloads that
project's runs, controls, and crew launcher. Each project gets its own runs directory, auto-merge
control state, and requeue channel; detached crews include `--project <id>` and keep their project's
keys in their own process environment. The dashboard never embeds secrets in the page or API payload.

Click **＋ Add project** to onboard a repo directly from the dashboard: enter its local path, click
**Detect stack & show setup guide**, review the detected commands/Sonar/GitHub defaults and requirements,
optionally enter local keys in the hidden password fields, then click **Add project**. Leaving a key
blank uses the existing env/`.env` fallback; the dialog never imports env/`.env` values into the local
secret store by itself. The new project is selected automatically after saving. Onboarding uses the
same loopback Host/Origin/token/JSON checks as other dashboard actions, and keys are written only to
the local `0600` secrets file and never returned by the API or logged.

```bash
pnpm dashboard                    # default project plus any added projects in the selector
pnpm dashboard --project my-app   # open focused on a registered project
```

### Run one cycle

```bash
pnpm once
pnpm status
```

### Repair a failing check

```bash
# one opt-in repair shift against a maintainer-configured check
pnpm repair --check "npm test"

# or set it once in .env
# NIGHTCOKE_REPAIR_CHECK="npm run test:scout-regression"
pnpm repair

# resume a specific checkpoint, or inspect/requeue a handoff
pnpm repair --run-dir runs/<run-id>
pnpm status
pnpm requeue <task-id>
```

`pnpm repair` runs the check at the base revision. A passing check exits 0 without creating a task or run directory. A failing check is checkpointed (command, base SHA, exit status, redacted excerpt) before Tirion is called, summarized by Omega, fixed by Tirion in an isolated worktree, checked again (plus the broader test command and configured typecheck), scanned by SonarQube, and only then recorded as a verified review branch. Protected paths (tests, snapshots, test/typecheck config, and manifests) are rejected if Tirion edits them. On repeated failure, interrupted verification, missing credentials, or an unavailable/mismatched analysis, the task becomes `needs_attention` with a retained worktree and actionable handoff evidence; later cycles skip it until `pnpm requeue <task-id>`.

Each `pnpm repair` invocation writes its own run directory under `<NIGHTCOKE_RUNS_DIR>/<run-id>/` (`state.json`, `events.jsonl`, `session.log`, `morning-report.md`). The original single-directory layout (`runs/state.json`, as committed in this repo's 6-hour evidence) remains readable by `status`, `report`, `requeue`, and the dashboard.

### Open the loopback control room

```bash
pnpm dashboard
# http://127.0.0.1:3210/ (override with --port or NIGHTCOKE_DASHBOARD_PORT)

pnpm dashboard --run-dir runs/<run-id>
```

The dashboard binds to `127.0.0.1` only. It shows the shift summary, watched pull requests, changes to review (upgrades/repairs/Sonar/PR fixes with candidate SHA, checks, SonarQube project/branch, analysis ID, gate status/link), handoff actions, an **issue tracer** and **dependency tracer** (pick a task to see its lifecycle timeline), and a filterable event timeline. When started with a full config it is a crew control room:

- **start a detached crew** from the UI: night shift (with configurable hours), one cycle, or a repair of a specific check — each keeps running even if you close the page;
- **stop** any running crew gracefully (it finishes the current cycle, saves state, and writes the report);
- **watch live logs** of each detached crew process;
- toggle **auto-merge** `off` / `green` (default `off`);
- requeue a `needs_attention` handoff after review;
- manually merge a PR only after re-checking conflicts, CI, and candidate-bound SonarQube verification.

Interactive actions require the loopback `Host` and matching `Origin`, `Content-Type: application/json`, and the per-process action token embedded in the page. Request bodies are capped at 64 KB, responses are `no-store`/`nosniff`, and logged text is rendered with `textContent`, never as HTML. A dashboard started without config stays read-only for backward compatibility.

### Run the overnight shift

```bash
# default: 6 hours, polling every 5 minutes
pnpm night-shift

# or override
pnpm night-shift --hours 6 --target fixtures/demo-app
```

One shift keeps all watchers running: dependency drift, the configured repair check, production SonarQube issues, and watched GitHub PRs. Point `NIGHTCOKE_TARGET` at any local git checkout; worktrees stay under NightCoke's own `.nightcoke/worktrees` and the target repo's Git root is discovered with `git rev-parse --show-toplevel`.

### GitHub PR / CI babysitting (opt-in)

```dotenv
NIGHTCOKE_GITHUB_ENABLED=true
NIGHTCOKE_GITHUB_REPO=owner/repo          # optional: falls back to origin
NIGHTCOKE_GITHUB_TOKEN=...                # optional: falls back to GITHUB_TOKEN or `gh auth token`
NIGHTCOKE_GITHUB_PR_AUTHORS=alice,bob     # optional: defaults to the token viewer
NIGHTCOKE_AUTO_MERGE=off                  # safe default
```

NightCoke watches open PRs from the configured authors. Failing checks become `pr` repair tasks; verified fixes are pushed back to same-repo PR head branches. Fork PRs, drafts, conflicts, pending/failing checks, and blocked/behind branches are refused rather than guessed at. Auto-merge only acts when explicitly switched to `green` in the dashboard, and still requires green checks plus an analysis-bound SonarQube pass.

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

### Why an open SonarQube warning was not fixed automatically

The committed 6-hour evidence run ended on 2026-12-18 and targeted `fixtures/demo-app`; the three `typescript:S8786` warnings on `main` were created on 2026-12-20, so that historical run could not have seen them. A running shift with `NIGHTCOKE_WATCH_SONAR_ISSUES=true` polls the configured production project's open issues each cycle and turns each new issue into a durable `sonar-*` task; the work still has to pass tests and the candidate-bound SonarQube gate before a review branch/PR exists. The live watcher was verified on 2026-12-20: it fetched and queued all three issues. If an issue remains visible after a fix is pushed, confirm the GitHub Actions Sonar scan completed and that the watcher's `SONAR_PROJECT_KEY` / `SONAR_ORGANIZATION` points at the project showing the issue.

### Candidate verification (repair / branch analysis)

Every verified candidate is bound to one fresh SonarQube analysis: NightCoke removes any old `.scannerwork/report-task.txt`, runs the scanner against the frozen candidate worktree, reads the fresh report, resolves its compute-engine task to an `analysisId` (polling while the task is pending), and queries the quality gate **only** by that `analysisId`. A project- or branch-level `OK` from another scan can never approve a candidate; a failed, canceled, timed-out, or mismatched analysis blocks the task.

On SonarCloud Free or SonarQube Community (no non-main branch analysis), create a second **public** SonarCloud project in the same organization for candidate scans (for example `yourorg_nightcoke_candidate`, with automatic/CI analysis configured as appropriate for your repo, default branch `main`, and the **Sonar way** quality gate). Then set:

```dotenv
NIGHTCOKE_SONAR_CANDIDATE_PROJECT_KEY=yourorg_nightcoke_candidate
```

The scanner is given that project key for candidate analyses, the scan does not request a named branch, and the analysis ID still ties the gate back to the candidate commit. Your existing production project/gate and `main` CI are untouched. Missing candidate context with branch analysis disabled fails closed (`repair verification needs a supported SonarQube context`) and hands off to a maintainer. If your plan supports named branches, leave `NIGHTCOKE_SONAR_BRANCH_ANALYSIS=true` and the scanner uses the task branch on `SONAR_PROJECT_KEY` instead.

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
  agents/          Scout, Fixer, Verifier, Reporter, incidents + Omega report workflow
  lib/             state, run-dirs, env, exec, git, sonar, verification, logging, string helpers
  orchestrator/    durable crew loop, repair flow, GitHub PR watcher/publishing
  dashboard/       loopback crew control room server + page (read-only without config)
  cli.ts           CLI commands (doctor, status, once, run, repair, requeue, dashboard, report, reset)
  index.ts         process entrypoint
tests/             unit tests for state, scout, verification, reporter, libs
fixtures/demo-app/ small target app with intentionally outdated dependencies
runs/              append-only evidence: state, events, session log, morning report
.github/workflows/ CI + SonarQube scan
```


## Dynamic simulation harness

To stress-test the crew against a disposable external project that keeps changing (multiple "developers" pushing main commits, opening PRs, introducing failing checks, outdated dependencies and Sonar-style issues), run:

```bash
pnpm simulate
# or tune it:
SIM_HOURS=6 SIM_POLL_SECONDS=60 SIM_DEV_INTERVAL_SECONDS=300 pnpm simulate
```

The harness sets up its own target repo + bare origin, local fake GitHub and SonarQube servers, a fake npm, a scripted Tirion (including deliberate failures: no-op, protected-path edits, gate failures, crashes) and a developer bot that mutates the target on jittered intervals. It exercises dependency upgrades, repair checks, Sonar issues, PR/CI repair, PR edge cases, handoffs, requeue requests, auto-merge and publish flows. Progress and the final behaviour summary are written under `SIM_ROOT` (default `/tmp/opencode/nightcoke-sim`): `sim.log`, `summary.md`, `summary.json`, plus the crew's own run directory under `runs/`.

## Commands

| Command | Purpose |
|---|---|
| `pnpm run doctor` | Check keys, Tirion/Omega, git, target, SonarQube config |
| `pnpm project detect <path>` | Detect stack, show requirements + key-storage guide |
| `pnpm status` | Show checkpoint summary |
| `pnpm once` | One full crew cycle |
| `pnpm night-shift` | Unattended run (`NIGHTCOKE_HOURS`, default 6) |
| `pnpm repair [--check <cmd>] [--run-dir <dir>]` | One repair shift for a failing check, checkpointed and resumable |
| `pnpm requeue <task-id>` | Requeue a `needs_attention` handoff after maintainer review |
| `pnpm dashboard [--port <n>] [--run-dir <dir>]` | Loopback crew control room (read-only without config) |
| `pnpm report` | Rebuild `runs/morning-report.md` |
| `pnpm reset` | Archive the checkpoint and start fresh |
| `pnpm test` / `pnpm test:coverage` | Unit tests / coverage |
| `pnpm typecheck` | TypeScript check |

## Configuration

All configuration lives in `.env` (never committed). See `.env.example` for every option. The important ones:

| Variable | Default | Meaning |
|---|---|---|
| `NIGHTCOKE_MODELS` | Z.ai → Groq → OpenRouter | Fallback chain for Omega agents |
| `NIGHTCOKE_TARGET` | `fixtures/demo-app` | Folder whose dependencies are updated or repaired |
| `NIGHTCOKE_RUNS_DIR` | `runs` | Runs directory (single-dir legacy or per-run child dirs) |
| `NIGHTCOKE_REPAIR_CHECK` | `NIGHTCOKE_TEST_COMMAND` | Check run by `pnpm repair` (override with `--check`) |
| `NIGHTCOKE_REPAIR_PROTECTED` | test/config/manifest globs | Comma-separated protected paths Tirion may not edit in repairs |
| `NIGHTCOKE_TYPECHECK_COMMAND` | unset | Optional typecheck run after a repair candidate |
| `NIGHTCOKE_DASHBOARD_PORT` | `3210` | Loopback port for `pnpm dashboard` |
| `NIGHTCOKE_HOURS` | `6` | Unattended shift length |
| `NIGHTCOKE_WATCH_DEPENDENCIES` | `true` | Watch dependency drift each cycle |
| `NIGHTCOKE_WATCH_REPAIR` | `true` | Watch the configured repair check each cycle |
| `NIGHTCOKE_WATCH_SONAR_ISSUES` | `true` | Turn production SonarQube open issues into tasks |
| `NIGHTCOKE_GITHUB_ENABLED` | `false` | Opt in to GitHub PR/CI watching and publishing |
| `NIGHTCOKE_GITHUB_REPO` | unset | `owner/repo`; falls back to the target origin |
| `NIGHTCOKE_GITHUB_TOKEN` | unset | Token; falls back to `GITHUB_TOKEN` / `gh auth token` |
| `NIGHTCOKE_GITHUB_PR_AUTHORS` | viewer | Comma-separated PR author allowlist |
| `NIGHTCOKE_AUTO_MERGE` | `off` | `off` or `green`; dashboard can change runtime mode |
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
| `NIGHTCOKE_SONAR_BRANCH_ANALYSIS` | `true` | Scan task branches when the Sonar plan supports named branches |
| `NIGHTCOKE_SONAR_CANDIDATE_PROJECT_KEY` | unset | Optional dedicated public Sonar project for candidate analyses |
| `NIGHTCOKE_DRY_RUN` | `false` | Scout + report only |

Set `SONAR_HOST_URL` to `https://sonarcloud.io` for SonarQube Cloud, or to `http://127.0.0.1:9000` when validating against a local SonarQube Community instance. The scanner and coverage config use the same API in both cases.

Set `NIGHTCOKE_SONAR_BRANCH_ANALYSIS=false` when only the main-branch gate is available. That includes self-hosted SonarQube Community Edition and the SonarCloud Free plan, which does not expose non-main branch quality-gate data. Keep it `true` on SonarCloud paid plans or SonarQube Developer+, where each task branch gets its own analysis and quality-gate check.

## Safety

- `.env` is gitignored and chmod `600`; only `.env.example` is committed.
- Every change happens in a separate git worktree under `.nightcoke/` (gitignored).
- The Fixer is instructed not to commit, tag, push, or open PRs; publishing/merging is a separate, explicit GitHub step.
- Auto-merge is off by default. Interactive dashboard actions require a loopback Host/Origin, JSON content type, and a per-process token; conflicted, red, unverified, draft, and fork PRs are refused.
- The Verifier fails closed: no SonarQube token + required gate = task failed, not silently merged.
- Verified candidates require fresh analysis-bound quality-gate evidence; handoffs retain their worktree until an explicit `pnpm requeue`.
- Logs redact keys, tokens, secrets, and authorization headers. Runtime control state lives in gitignored `.nightcoke/control.json`.
- No employer code, customer data, or private repositories are used.

## Hackathon submission checklist

Repository-side checks:

- [x] Public source, MIT license, README, setup guide, and `.env.example`.
- [x] **Tirion** makes the code edits in isolated git worktrees (dependency, repair, Sonar issue, and PR/CI tasks).
- [x] **Omega** runs the Scout/Repair/Reporter agents via `runAgent` with fallback, and the morning-report incident timeline as a real `AgentWorkflowRunner` workflow with registered tool steps.
- [x] **SonarQube Cloud** is used for scanning, an analysis-bound fail-closed quality gate, production issue watching, and candidate analysis binding.
- [x] Durable checkpoints, resume after a hard kill, structured handoffs, explicit requeue, and honest incident reporting from `events.jsonl`.
- [x] Safe-by-default publishing: auto-merge off, green-only opt-in, loopback-only dashboard with CSRF/origin/token/body validation.
- [x] Multi-project onboarding with local `0600` secret storage, plus a realistic multi-developer simulation harness.
- [x] Committed 6-hour evidence and pull-the-plug evidence preserved under `runs/`.
- [x] CI workflow runs typecheck, tests with coverage, and SonarCloud scan on every push/PR.

External actions (maintainer, not stored in this repo):

- [ ] Submit the repository URL and submission metadata on the hackathon submission page.
- [ ] Fill out the hackathon feedback form.
- [ ] Demo video is intentionally excluded from this repository deliverable; if the submission page requires one, upload it separately.

## AI tools used

Besides **Tirion** (the headless Fixer worker that makes every runtime code change), this project uses:

- **OpenCode** — AI coding agent used during development for implementation assistance, code review, test updates, and documentation.
- **Omega** (`@future-agi/omega-core`) — agent framework used by the Scout, Repair triage, and Reporter agents, plus the morning-report incident workflow.
- **Model providers** configured through Tirion/Omega: Z.ai GLM Flash, Groq, and OpenRouter fallback models.

No other AI coding tools were used to build this repository.

## Built with

- **Tirion** — primary coding tool and headless Fixer worker.
- **Omega** (`@future-agi/omega-core`) — `runAgent` runtime with model fallback for Scout, Repair triage, and Reporter; `defineWorkflow` + `toolStep` + `ToolRegistry` + `AgentWorkflowRunner` for the morning-report incident workflow.
- **SonarQube Cloud** — scanner, API, analysis-bound quality gate, and issue watcher.
- Model providers: Z.ai GLM Flash (primary), Groq, OpenRouter (fallbacks).

## License

MIT — see [LICENSE](LICENSE).
