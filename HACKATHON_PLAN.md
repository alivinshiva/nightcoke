# Night Shift Hackathon — Setup & Execution Plan

Event: **WeMakeDevs Night Shift** (sponsored by Sonar + Future AGI)
Window: **Dec 17, 12:01 AM IST → Dec 23, 11:59 PM IST** (Online)

> Rule 02: hacking starts Dec 17. Planning and installing tools beforehand is allowed,
> but the repo, code, agents and SonarQube project must be created **during** the hackathon.
> Do NOT `git init`, scaffold the project, or create the SonarQube project before Dec 17 12:01 AM IST.

---

## 1. Tooling status (already done on Dec 15)

| Tool | Status | Version / location |
|---|---|---|
| Node.js | OK (>= 22.18 required) | v26.15.0 |
| pnpm | OK | 12.28.0 |
| Tirion | Installed, release-signature verified | 0.4.0.980 at `~/.local/bin/tirion` |
| Omega CLI | Installed globally via pnpm (npm global had EACCES) | 1.0.1 at `~/.local/share/pnpm/bin/omega` |
| Omega packages on npm | Verified available | `@future-agi/omega-core`, `-sdk`, `-memory` all 1.4.0 |
| Git | OK | 2.56.1 |
| GitHub CLI (`gh`) | Not installed | Optional; use GitHub web UI or install later |
| Model provider | **Needs your key/login** | `omega doctor`: no AI connection |
| Tirion provider | **Needs your key/login** | `tirion doctor`: openai not configured |

Use only the **published scoped packages** from npm (`@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`). Never install from `@omega/*`.

New terminals should already have `~/.local/bin` and `~/.local/share/pnpm/bin` on PATH.

### Credential status (configured Dec 16 — before hackathon, allowed)

- **Groq key (in project `.env` as `GROQ_API_KEY`, chmod 600, never commit):** verified working (HTTP 200). Stored in Omega (`~/.omega/connect.json`) and Tirion (`~/.tirion/auth/provider-credentials.json`). All three provider keys (Groq, OpenRouter, Z.ai) now live in `.env` and tool credential stores.
- **Omega runtime:** `@future-agi/omega-core` `runAgent` works live with Groq `groq:openai/gpt-oss-20b` and `groq:openai/gpt-oss-120b`, including tool calling. **Avoid `omega chat` with Groq** — it sends `prompt_cache_key` which Groq rejects (400). Build custom agents with the SDK/workflow APIs instead.
- **Groq free-tier limit:** 8,000 tokens/minute on available models. Keep agent prompts/context small; add pacing/retry. `gpt-oss-120b` / `gpt-oss-20b` have tool calling.
- **Tirion + Groq:** NOT usable on the free tier — Tirion's baseline prompt is >10k tokens, which exceeds Groq's 8k TPM limit (413). Use OpenRouter for Tirion instead.
- **OpenRouter key (in project `.env`, chmod 600, never commit):** validated free tier, stored in Omega (`~/.omega/connect.json`) and Tirion (`~/.tirion/auth/provider-credentials.json`).
  - Free tier limits: 20 req/min, **50 req/day** until $10 credits purchased (then 1,000 req/day, still 20/min). Watch quota during 6h run.
  - **Tirion default configured:** model profile `openrouter-free` → `openrouter` / `nvidia/nemotron-3-ultra-550b-a55b:free`, set as `[roles] build`. Headless smoke test passed (11,285 input + 29 output tokens, $0.00). Backup of settings at `~/.tirion/config/user-settings.toml.bak-openrouter`.
  - **Omega core smoke test passed** with `openrouter:nvidia/nemotron-3-ultra-550b-a55b:free` + tool call (`providerDefaults: false`).
  - `z-ai/glm-5.3:free` was temporarily rate-limited upstream (429) during test; prefer Nemotron Ultra, keep fallback list.
  - **Model routing strings:** Omega `openrouter:<model-id>:free`, env `OPENROUTER_API_KEY`. For the 6h run, Groq (small prompts, 8k TPM) or OpenRouter free (watch 50/day) — or consider $10 OpenRouter credits to lift daily cap to 1,000.
- **Z.ai (GLM) key (in project `.env` as `ZAI_API_KEY`, chmod 600, never commit):** validated HTTP 200; stored in Omega (`~/.omega/connect.json`, native `zai` backend) and Tirion (`~/.tirion/auth/provider-credentials.json`, custom `openai_compatible` provider profile with `base_url = "https://api.z.ai/api/paas/v4"`).
  - **Tirion default now:** model profile `zai-flash` → `openai_compatible` / `glm-4.5-flash`, set as `[roles] build`. Headless smoke test passed in 11s: 10,823 input + 37 output tokens. Backup of settings at `~/.tirion/config/user-settings.toml.bak-zai`.
  - **Omega smoke test passed** with `zai:glm-4.5-flash` + tool call (`echo` → `hello`); usage 452 input / 163 output (305 cached).
  - `glm-4.7-flash` returned persistent HTTP 429 code 1305 ("service may be temporarily overloaded") on 3 retries; `glm-4.5-flash` worked reliably. Model list from `/models`: glm-4.5, glm-4.5-air, glm-4.6, glm-4.7, glm-5, glm-5-turbo, glm-5.1, glm-5.2, glm-5.3, glm-5.3-flash, glm-5.3-flashx, glm-5.3-flashx-legal, glm-5.4. Free models: glm-4.5-flash, glm-4.7-flash, glm-4.6v-flash (per pricing; rate limits only shown in console). Note glm-4.5-flash uses reasoning tokens; give enough `max_tokens`.
  - **Tirion validation warning is expected:** custom `openai_compatible` profile bypasses URL allow-list; verify `https://api.z.ai` is trusted.
  - **Recommended 6h run routing:** Tirion → Z.ai `glm-4.5-flash`; Omega high-volume small calls → Groq or Z.ai; OpenRouter free as fallback (50/day).
- **Qdrant:** endpoint connection reset; not required for this hackathon.

### Free-tier provider check (researched Dec 16, 2026 — verify in console before relying)

| Provider | Free offer | Context / limits | Native in Omega / Tirion? | Fit for 6h Tirion run |
|---|---|---|---|---|
| **Z.ai (Zhipu)** | `glm-4.7-flash`, `glm-4.5-flash`, `glm-4.6v-flash` priced $0 in/out (permanent, no card reported) | 200K ctx; RPM/RPD published only in logged-in console | Omega: yes (`zai`); Tirion: via `openai_compatible` (base `https://api.z.ai/api/paas/v4/`) | **Best permanent-free candidate**; older 30B-class Flash, rate limits unknown |
| **Alibaba Model Studio (Qwen)** | One-time ~1M tokens **per model** × 60+ text models, 90 days (Singapore/International; phone verify) | 90-day expiry; some models (qwen3.7-max/flash) excluded for new users; auto-bills after quota unless "Free Quota Only" | Omega: yes (`qwen`); Tirion: via `openai_compatible` (DashScope intl) | **Best marathon quota** (tens of millions of tokens); one-time only |
| **Baidu Qianfan** | 1M tokens × 17 preset models (ERNIE 4.5, DeepSeek R1/V3.1, Qwen3/-Coder, Kimi K2), 3 months (China console) | 17M total; Chinese account/real-name likely | Omega/Tirion: via `openai_compatible` | Good if Baidu account accessible |
| **Tencent Hunyuan (TokenHub)** | 1M tokens per language model, 1 yr; offer until Dec 31, 2026; phone verify | China platform | via `openai_compatible` | Decent backup |
| **Volcano Engine (Doubao)** | New-user free quota (~0.5M/model or up to 2M/day depending on source) | China phone/real-name; conflicting figures | via `openai_compatible` | Low confidence |
| **SiliconFlow** | $0 models only on China site (Qwen3-8B, GLM-4-9B, Xing4.0-29B, R1 distills); intl = $1 credit | Small models; China mobile verification | Omega: `siliconflow` (1 model); Tirion custom | Weak for Tirion coding |
| **DeepSeek** | **No official free tier** as of Dec 2026 (5M-token claims third-party/unconfirmed) | Paid: V4 Flash ~$0.14/$0.28 per M | Omega: yes (`deepseek`); Tirion: yes (`deepseek`) | Cheap paid fallback |
| **Kimi / Moonshot** | No free API tier on intl; $1 min top-up; ¥15 signup credit reported on China site | 3 RPM reported | Omega: `moonshot`; Tirion: `kimi_code`/custom | Not reliable free |
| **MiniMax** | No official free API tier; ¥15 trial reported unverified | — | Omega? not listed; Tirion: `minimax` | Not reliable free |
| **Google Gemini** (non-Chinese) | Flash / Flash-Lite free tier, no card; limits per project shown in AI Studio (reports vary ~20-500 RPD for Flash/Flash-Lite) | Large ctx, tools | Omega: `google`; Tirion: `google` | Good backup for Tirion/demos if Google account available |
| **Cerebras** (non-Chinese) | No permanent free tier since Jul 2026; $5 trial needs payment method | 5 RPM, 8K ctx free trial | Omega: `cerebras`; Tirion: `cerebras` | Unsuitable (8K ctx < Tirion prompt) |

Note: OpenRouter free remains 20 RPM / 50 RPD (1,000 RPD after one-time $10 credits). Groq free remains 8K TPM (too small for Tirion).

### Backup provider setup runbook (verified Dec 16, 2026; endpoints reachable from this machine)

**1. Alibaba Model Studio (Qwen) — highest priority backup**
- Endpoint (intl/Singapore): `https://dashscope-intl.aliyuncs.com/compatible-mode/v1` (HTTP 401 unauth = reachable)
- Env var: `DASHSCOPE_API_KEY`; Omega native provider `qwen` (`omega login qwen --api-key --key ...`); Tirion via `openai_compatible` custom profile (switch/duplicate profile with this base URL)
- Signup: alibabacloud.com International account → Model Studio console in **Singapore** region → accept ToS (free quota auto-granted) → **set "Free Quota Only" per model** (prevents auto pay-as-you-go billing after quota) → create DashScope API key
- Free quota: ~1M tokens per model × 60+ text models, valid 90 days; phone verification required (country must match signup); no card needed
- Caveats: some models excluded for new users (qwen3.7-max/flash); newer models qwen3.8-max/flash have free quota; model IDs like `qwen3.8-max`, `qwen3.8-flash`, `qwen3-coder-plus`, `qwen3.7-plus` (verify in console). Omega's cached list ends at qwen3.7; SDK model string should still accept `qwen:qwen3.8-max` — test when key arrives.

**2. Tencent TokenHub (Hunyuan + Kimi/GLM/DeepSeek/MiniMax/Qwen models) — good international option**
- Endpoints: Singapore `https://tokenhub-intl.tencentmaas.com/v1`; Guangzhou `https://tokenhub.tencentmaas.com/v1`; legacy `https://api.hunyuan.cloud.tencent.com/v1` (all HTTP 401 unauth = reachable)
- Env var: `TOKENHUB_API_KEY`; key format `thsk-...` (or `sk-...`); Tirion/Omega via custom OpenAI-compatible base URL (`openai_compatible` / gateway)
- Signup: Tencent Cloud International (tencentcloud.com) with overseas email + real-name verification; activate TokenHub, choose Singapore region, enable model service + claim free trial (leave post-pay **disabled** so service stops at quota exhaustion), create API key
- Models: `hy4-flash`, `hy4` (Hy4 Flash: 1M context, tool calling/function calling, ~150+ tps); 14+ models on gateway (Kimi K3, GLM-5.2, DeepSeek-V4, MiniMax M3, Qwen)
- Free quota: official docs (Sep 2026) say 1M tokens per language model, valid 1 year, campaign ends Dec 31, 2026; one source says all language models share a single ~1M trial pool — verify per-model remaining quota in console. Card/payment method may be requested at account setup; no Chinese phone needed for international site (real-name check still required).

**3. Baidu Qianfan — lowest priority (China-only free quota)**
- China endpoint: `https://qianfan.baidubce.com/v2` (Bearer `bce-v3/...` API key) — returned HTTP 429 unauth
- International endpoint: `https://api.baiduqianfan.ai/v1` — HTTP 200 on `/models`; only ERNIE models (ernie-5.1, ernie-5.0, ernie-4.5-turbo-32k/128k + vision), **no documented 17M free grant internationally**
- Free quota (17 preset models × 1M tokens, 3 months) is **Mainland China Baidu AI Cloud site only**; requires Chinese Baidu account + real-name verification. Also several listed models (ERNIE-4.5-Turbo-128K/32K etc.) retired 2026-10-29 per vendor model list.
- Recommendation: skip unless a Chinese Baidu account is already available; if international ERNIE access is wanted, it is paid (ERNIE 5.5 Flash Preview ~$0.28/$1.13 per 1M).

**Wiring checklist when keys arrive:** put in `.env` (`DASHSCOPE_API_KEY`, `TOKENHUB_API_KEY`, `QIANFAN_API_KEY`), then smoke-test each with curl `chat/completions` (`Reply with exactly: OK` + tool call), then configure Omega/Tirion fallback profiles. Never commit `.env`.

---

## 2. Before Dec 17 (accounts & credentials only)

Do these manually — no project artifacts yet:

1. **Register** on the WeMakeDevs Night Shift page. Every team member must register.
2. **Star Future AGI's Omega repo** (`https://github.com/future-agi/omega`) — separate HomeView draw.
3. **Sign up for SonarQube Cloud** with your GitHub account (free for public repos).
4. **Get a model API key** for both Omega and Tirion (OpenAI / Anthropic / OpenRouter / Groq / DeepSeek etc.), or set up local Ollama. Set a low spend cap.
5. **Create/verify GitHub account** that will host the public repo. Decide solo vs team (max 4).
6. **Join WeMakeDevs Discord** — there are Tirion and Omega help channels.
7. **Rehearse the quickstart locally outside the project folder** if you want (optional):
   - `omega setup` → connect a model
   - `tirion auth login` → pick provider/model
   - Read cookbook recipes 39 (checkpointed workflow), 41 (nightly scheduled agent), 45/46 (teams/handoffs), 52 (supervising CLI subagents) + how-to on supervising CLI coding agents.
8. **Pick the song to build** (recommendation below) and skim the docs for `tirion --prompt` headless mode + Vortex:
   - `tirion vortex setup --cloud eu --organization <org> --project <key> < token.txt`
   - `/config vortex` inside Tirion (interactive) picks the SonarQube project.

---

## 2b. Keys & costs — what is free vs paid

Hackathon FAQ ("Is it free?"):
> Yes. Tirion is free while it's in beta, Omega is open source, and SonarQube Cloud is free for public projects. You pay for your own AI model usage, or you can run a free local model with Ollama or LM Studio.

- **Free:** Tirion, Omega, SonarQube Cloud (public repos), GitHub public repo.
- **Paid:** cloud model API usage (unless covered by an existing subscription or a vendor free tier).
- **No sponsor API credits are mentioned on the hackathon page.**

Ways to get model access (both Tirion and Omega support these):

| Option | Cost | Notes |
|---|---|---|
| **OpenRouter** API key | Pay-as-you-go (some `:free` models exist, rate-limited) | Tirion docs recommend it if you have no account: one key, many models. Works in Omega too (`OPENROUTER_API_KEY`). |
| **Paid vendor key** (OpenAI, Anthropic, Gemini, Groq, DeepSeek, etc.) | Billed per token; some have free tiers/credits (e.g. Groq, Google AI Studio) — check current vendor terms | Set a low spend cap. Omega `spendBudget` can hard-cap runs. |
| **Existing subscription** | Already paid | ChatGPT Plus/Pro sign-in, Claude plan, GitHub Copilot. Omega supports OAuth e.g. `omega login openai --oauth`, `omega login github-copilot --oauth` (needs `--accept-subscription-terms` in headless); Tirion supports ChatGPT/Claude/Copilot sign-in. |
| **Local Ollama / LM Studio** | Free | No API key. Omega: `omega login ollama` / `--backend ollama`, model `ollama:<model>`; Tirion: local models docs. Use a larger tool-calling model for agent work — Omega docs warn a 3B model didn't reliably call tools. Needs the machine awake for the 6h run. |

SonarQube token (needed for Vortex/API): generate from your free SonarQube Cloud account and feed it to `tirion vortex setup ... < token.txt`. Never commit it.

Shared-key tip: OpenRouter (or Ollama) can serve **both** Tirion and Omega with the same setup, which reduces friction.

---

## 3. Recommended project (lowest failure risk, highest score fit)

### "Night Shift Dependency Crew" — automated dependency updates gated by tests + SonarQube

Pick one boring chore: **update outdated/vulnerable packages overnight**.

Small team of Omega agents over a target repo you are allowed to use (your own sample app repo or a fork of a small OSS repo, started during the hackathon):

1. **Scout** — runs `npm outdated` / `npm audit` / reads SonarQube project issues via API; writes a prioritized durable queue of one-package-at-a-time tasks (`pkg@from → pkg@to`).
2. **Fixer** — for each task creates an isolated git worktree/branch, then calls **Tirion headless** (`tirion --prompt ...`) via Omega `CommandSubagentRunner` / subagent supervisor. Tirion edits `package.json`/lockfile, runs tests, fixes what it broke, and checks its own code with **SonarQube (Vortex)**.
3. **Verifier** — runs test suite + SonarQube analysis/quality-gate check. Only if tests pass AND quality gate passes does it open a PR (or mark ready for approval). On failure, sends SonarQube findings back to Tirion for one bounded retry, then aborts/records the failure. Nothing merges until SonarQube passes.
4. **Reporter** — aggregates durable state into `runs/morning-report.md` (what got done, what failed, what needs a human, gate status, honest timeline) and optionally posts to Slack/Discord webhook.

Why this idea:
- Directly hits the "Good → Better → Best" ladder: Omega reads SonarQube results AND hands every code change to Tirion, and nothing merges until SonarQube passes.
- Real chore a team would actually schedule; easy to explain in a 3-minute demo.
- Plenty of real tasks (outdated deps) to keep it busy; failures are isolated per package and safe to roll back.
- Pull-the-plug test is natural: kill mid-update; restart resumes at the saved step / branch without redoing completed PRs.

Backup idea if dependency churn is unstable: **SonarQube tech-debt night crew** (Scout reads SonarQube issues, Fixer calls Tirion, Verifier re-runs SonarQube gate, Reporter). Same agent/durability skeleton.

Avoid: huge scope, multiple chores, multi-repo orchestration, anything needing employer code/secrets.

---

## 4. Day-by-day execution schedule (all times IST)

### Dec 17 (Build day 1)
- 12:01 AM+: create public GitHub repo (MIT or Apache-2.0 license), `.gitignore` (`.env`, `node_modules`, `.omega` credentials/state, scanner temp), README skeleton, `.env.example`.
- Connect repo to **SonarQube Cloud** immediately; do **not** touch/weaken the default quality gate.
- Open Tirion in repo folder, run `/config vortex`, and **use Tirion as the main tool** to scaffold/plan the project (copy the starter prompt from the hackathon page, adapted to the chore). Plan first, then build.
- Install `@future-agi/omega-core`, `@future-agi/omega-sdk`, `@future-agi/omega-memory`.
- Push to `main`, confirm first SonarQube analysis + **quality gate passing** (fix any findings with Tirion; add real tests to meet coverage on new code). Not an empty repo.
- Commit small, readable commits as you go.

### Dec 18 (Build/harden day 2)
- Implement Scout → Fixer → Verifier → Reporter with durable checkpoint state (model on recipe 39 + 52; schedule pattern from 41).
- Persist state to disk after each superstep; append timestamped JSONL + human log to `runs/`.
- Add idempotency key per task (e.g., `pkg@targetVersion`) and resume logic that skips finished work.
- Add retries/timeouts/spend cap/model fallback; never let one failed package kill the loop.
- Local dry-run of full cycle on 2–3 packages; verify PRs open only when tests + SonarQube pass.
- **Preflight checklist**: `omega doctor`, `tirion doctor`, provider key works, Sonar token works, GitHub push works, machine does not sleep, logs are being written.
- **Start the unattended 6+ hour run in the evening** (do not touch the process; keep machine awake; let it run overnight and beyond). Make sure it has enough queued tasks/polling cycles + heartbeats.

### Dec 19 (Verify + drill + demo)
- Morning: confirm `runs/` log shows ≥ 6 continuous unattended hours with real timestamped work; commit log + morning report.
- If anything broke, fix during the day and **rerun overnight Dec 19→20** (still plenty of buffer).
- Perform **pull-the-plug test**: start a job, kill it mid-step (`SIGKILL` / close terminal), restart → logs show it resumes from last saved step and does not repeat finished work/PRs. Rehearse twice.
- Record demo video (≤ 3:00) following the script in section 6.
- Post on X + LinkedIn tagging @SonarSource, @FutureAGI_, @WeMakeDevs (and LinkedIn company pages); add links to submission.

### Dec 20–21 (Polish + buffer)
- Clean README: what agents do, architecture, setup/run steps, SonarQube link, run command, tools used (mention any other AI tools), license, no secrets.
- Ensure `runs/` log + state committed, `.env` NOT committed, quality gate green on `main`.
- Optional: run a second overnight shift as backup evidence.
- Fill the Tirion/Omega feedback form (what worked/broke/missing).

### Dec 22 (Submit early — deadline Dec 23 11:59 PM IST)
- Submit on WeMakeDevs project page: public repo, SonarQube Cloud project link, run log, demo video, feedback form, X + LinkedIn post links.
- Double-check submission before deadline. Keep Dec 23 as emergency buffer only.

---

## 5. Non-negotiable qualification checklist (from rules & judging)

- [ ] Public GitHub repo created **during** hackathon, open-source license, README, **no secrets committed**.
- [ ] Built with **Tirion** (primary coding tool) and repo connected to SonarQube via Vortex; other AI tools listed in README if used.
- [ ] SonarQube Cloud project link, **quality gate PASSING on `main`** (default/event gate not weakened), real non-empty codebase.
- [ ] Agents run on **Omega** as a real team with clear roles and handoffs; hand work to each other.
- [ ] **≥ 6 continuous hours unattended** during hackathon, no touching/answering; log with timestamps committed in `runs/`.
- [ ] **Pull-the-plug test** passes: kill mid-job, restart, resumes from last saved step, no finished work repeated.
- [ ] Agents read SonarQube results and act on them; every code change goes through Tirion; nothing merged until SonarQube passes.
- [ ] Demo video **≤ 3 minutes** shows Tirion building with SonarQube checks, agents working, pull-the-plug test.
- [ ] Feedback form filled.
- [ ] No employer code/data/secrets; no faked logs/staged demos/recycled projects.
- [ ] Bonus: morning report honest + useful + fun; social posts up before close with correct tags; Omega starred.
- [ ] Every team member registered (solo or up to 4).

---

## 6. 3-minute demo video script

| Time | Content |
|---|---|
| 0:00–0:15 | Problem: boring dependency chores + trust at night. One line: "Build with Tirion, run on Omega." |
| 0:15–0:55 | Show repo + Tirion connected to SonarQube (`/config vortex`), show Tirion fixing code and SonarQube issues/gate going green on `main`. |
| 0:55–1:40 | Show agents working: Scout queue → Fixer calls `tirion --prompt` → Verifier tests + SonarQube gate → PR opened only on pass; show `runs/` timestamped log. |
| 1:40–2:25 | **Pull-the-plug test**: start task, kill process mid-step (`kill -9` / close terminal), restart, show it resumes from checkpoint and does not repeat completed work/PRs. |
| 2:25–2:55 | Show 6-hour run log timestamps, morning report (done/failed/needs you), green SonarQube main quality gate. |

Keep it under 3:00 strictly. Record once in one take if possible; rehearse the kill/resume.

---

## 7. Failure-prevention & fallback rules

- **Time-box**: feature-freeze by Dec 19 evening. A simple complete qualifying project beats a fancy broken one.
- **Never risk the gate**: keep `main` green; if a push breaks it, fix/revert immediately with Tirion.
- **Overnight safety**: low spend cap, retry/backoff, per-task timeout, model fallback (if supported), no unlimited loops, log every error, catch all top-level errors so one failure doesn't stop process.
- **Secrets**: only in `.env` (gitignored); use `.env.example` placeholders; run `tirion secrets`/git check before making repo public; rotate any leaked key.
- **Machine awake**: use `systemd-inhibit` (or keep plugged in, disable sleep); verify via log heartbeats during the 6h window.
- **Logs are evidence**: append-only timestamped JSONL + readable markdown; no edits/backdating. Commit after run. Keep checkpoint/state alongside logs.
- **Two shots at 6h**: Dec 18 night primary, Dec 20/21 night backup.
- **If a library/API fights you**: fall back to simpler local commands (git worktree + `npm test` + SonarScanner CLI/API) rather than GitHub Actions polling; still keep Tirion + SonarQube + Omega central.
- **If Node v26 shows any incompatibility**: pin Node 22.18+ via nvm/fnm; `omega doctor` passed on v26 currently.
- **SonarQube setup issue**: use SonarQube Cloud GitHub import (automatic analysis) for `main`; confirm quality gate via project dashboard/API before submitting.
- **Cost control**: use cheap model for routine steps; cap spend; don't run unbounded agents during testing.

---

## 8. Useful commands

```bash
# Versions / health
node -v && omega --version && tirion --version
omega doctor
tirion doctor

# Connect models (interactive; needs user)
omega setup          # or: omega login <vendor> --api-key
tirion auth login

# During hackathon only (after Dec 17 12:01 AM IST)
mkdir -p night-shift && cd night-shift
git init && git checkout -b main
# ... create repo, commit, push, then connect SonarQube Cloud

# Omega scaffold (during hackathon)
omega init --model <vendor:model> --brief "..."
npm install @future-agi/omega-core @future-agi/omega-sdk @future-agi/omega-memory

# Tirion with SonarQube Vortex
# interactive: tirion -> /config vortex -> select project
tirion vortex setup --cloud eu --organization <org> --project <key> < token.txt
tirion vortex status --json
# headless worker (for Omega agent):
tirion --prompt "<task>" --workspace <worktree-path>

# Run + logs
# (agent command defined in project README; ensure timestamped output in runs/)

# 6h run with machine kept awake (example)
systemd-inhibit --what=idle:sleep --why="night shift run" npm run night-shift | tee -a runs/session.log
```

Docs: Omega quickstart/cookbook `https://github.com/future-agi/omega`, Tirion docs `https://www.tirioncode.com/docs/`, hackathon resources `https://www.wemakedevs.org/hackathons/nightshift/resources`.
