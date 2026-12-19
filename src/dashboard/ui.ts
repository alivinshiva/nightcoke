export interface DashboardHtmlOptions {
  /** CSRF/action token embedded in the page for authenticated local actions. */
  token?: string;
  /** Interactive local control room when a dashboard config is wired. */
  interactive?: boolean;
}

function escapeAttribute(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function dashboardHtml(options: DashboardHtmlOptions = {}): string {
  const interactive = Boolean(options.interactive && options.token);
  const tokenMeta = interactive
    ? `<meta name="nightcoke-token" content="${escapeAttribute(options.token ?? "")}">`
    : "";
  const modeLabel = interactive ? "crew control room" : "read-only";
  const controlsSection = interactive
    ? `  <section id="controlsSection">
    <h2>Crew launcher</h2>
    <div class="launcher">
      <div class="launcher-row">
        <span class="muted">Start a detached crew — it keeps running even if you close this page.</span>
      </div>
      <div class="launcher-row">
        <label for="crewMode">Mode</label>
        <select id="crewMode">
          <option value="shift">Night shift (loop)</option>
          <option value="once">One cycle</option>
          <option value="repair">Repair a check</option>
        </select>
        <label for="crewHours" id="hoursLabel">Hours</label>
        <input id="crewHours" type="number" min="1" max="24" value="6">
        <label for="crewTarget">Target</label>
        <input id="crewTarget" type="text" placeholder="(default config target)">
        <label for="crewCheck" id="checkLabel">Check command</label>
        <input id="crewCheck" type="text" placeholder="npm test">
        <label for="crewDryRun" class="inline">Dry run</label>
        <input id="crewDryRun" type="checkbox">
        <button id="crewStart" class="primary">Start crew</button>
      </div>
      <div class="launcher-row">
        <span class="muted">Shift runs until its hours expire or you stop it. One-cycle and repair processes finish on their own.</span>
      </div>
    </div>
    <div class="row controls-row" style="margin-top:12px">
      <span>Auto-merge green PRs:</span>
      <button id="autoMergeOff" data-auto-merge="off">Off</button>
      <button id="autoMergeGreen" data-auto-merge="green">Green only</button>
      <span id="autoMergeState" class="pill">off</span>
      <span class="muted">Manual merge always re-checks conflicts, CI checks, and candidate-bound SonarQube verification.</span>
    </div>
    <div id="actionStatus" class="detail" role="status" aria-live="polite"></div>
  </section>
  <section>
    <h2>Crew processes</h2>
    <div id="crewProcesses"><div class="empty">No detached crew processes running.</div></div>
  </section>
`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${tokenMeta}
<title>NightCoke crew control room</title>
<style>
  :root { color-scheme: dark; --bg:#0d1117; --panel:#161b22; --line:#30363d; --text:#e6edf3; --muted:#8b949e; --ok:#3fb950; --warn:#d29922; --bad:#f85149; --accent:#58a6ff; --accent2:#bc8cff; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  header { padding:16px 22px; border-bottom:1px solid var(--line); display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between; position:sticky; top:0; background:var(--bg); z-index:10; }
  h1 { font-size:18px; margin:0; letter-spacing:.2px; }
  h2 { font-size:13px; margin:0 0 10px; color:var(--muted); text-transform:uppercase; letter-spacing:.08em; }
  main { padding:18px 22px 40px; max-width:1280px; margin:0 auto; display:grid; gap:18px; }
  section { background:var(--panel); border:1px solid var(--line); border-radius:12px; padding:16px; }
  label { color:var(--muted); font-size:12px; margin-right:6px; }
  select, button, input { background:#0d1117; color:var(--text); border:1px solid var(--line); border-radius:6px; padding:6px 9px; font:inherit; }
  button { cursor:pointer; }
  button:disabled { opacity:.45; cursor:not-allowed; }
  button.active { border-color:var(--ok); color:var(--ok); }
  button.primary { background:var(--accent); border-color:var(--accent); color:#0d1117; font-weight:600; }
  input[type="checkbox"] { width:auto; }
  .launcher { display:grid; gap:8px; }
  .launcher-row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .controls-row { gap:10px; margin-top:12px; }
  .muted { color:var(--muted); }
  .inline { display:inline-flex; align-items:center; }
  .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:10px; }
  .card { background:#0d1117; border:1px solid var(--line); border-radius:8px; padding:10px; }
  .card .label { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.06em; }
  .card .value { font-size:18px; margin-top:4px; word-break:break-word; }
  .item { border-top:1px solid var(--line); padding:10px 0; }
  .item:first-child { border-top:0; }
  .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .pill { font-size:11px; padding:2px 7px; border-radius:999px; border:1px solid var(--line); color:var(--muted); }
  .verified .pill, .pill.ok { border-color:var(--ok); color:var(--ok); }
  .needs_attention .pill, .blocked .pill, .failed .pill, .pill.bad { border-color:var(--bad); color:var(--bad); }
  .pending .pill, .verifying .pill, .fixing .pill, .pill.warn { border-color:var(--warn); color:var(--warn); }
  .pill.running { border-color:var(--ok); color:var(--ok); }
  .pill.stopping { border-color:var(--warn); color:var(--warn); }
  .detail { color:var(--muted); font-size:12px; margin-top:4px; word-break:break-word; }
  .detail.error { color:var(--bad); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; }
  .timeline { max-height:460px; overflow:auto; }
  .event { display:grid; grid-template-columns:210px 170px 1fr; gap:8px; padding:5px 0; border-top:1px solid #212832; font-size:12px; }
  .event:first-child { border-top:0; }
  .event .ts { color:var(--muted); }
  .event .type { color:var(--accent2); }
  .pre { white-space:pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; color:var(--muted); max-height:260px; overflow:auto; }
  .filters { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:10px; }
  .empty { color:var(--muted); padding:8px 0; }
  .actions { margin-left:auto; }
  .proc-card { border:1px solid var(--line); border-radius:8px; padding:10px; margin-bottom:10px; background:#0d1117; }
  .proc-log { max-height:180px; overflow:auto; white-space:pre-wrap; font-family:ui-monospace,SFMono-Regular,Menlo,monospace; font-size:11px; color:var(--muted); margin-top:8px; background:#0a0e14; border:1px solid var(--line); border-radius:6px; padding:8px; }
  .tracer { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .tracer select { flex:1; min-width:180px; }
  .stack { margin-top:10px; }
  .stack .row { padding:6px 0; border-top:1px solid #212832; }
  .stack .row:first-child { border-top:0; }
  .tabs { display:flex; gap:6px; margin-bottom:10px; flex-wrap:wrap; }
  .tabs button.active { border-color:var(--accent); color:var(--accent); }
  .two-col { display:grid; grid-template-columns:1fr 1fr; gap:18px; }
  @media (max-width:900px) { .two-col { grid-template-columns:1fr; } }
  @media (max-width:760px) { .event { grid-template-columns:1fr; } }
</style>
</head>
<body>
<header>
  <h1>NightCoke crew <span class="muted">· ${modeLabel}</span></h1>
  <div>
    <label for="runSelect">Run</label>
    <select id="runSelect"></select>
    <span id="live" class="muted mono"></span>
  </div>
</header>
<main>
${controlsSection}  <section>
    <h2>Shift summary</h2>
    <div id="summary" class="cards"><div class="empty">Loading…</div></div>
  </section>
  <div class="two-col">
    <section>
      <h2>Pull requests</h2>
      <div id="pullRequests"><div class="empty">No watched pull requests yet.</div></div>
    </section>
    <section>
      <h2>Needs a human</h2>
      <div id="handoffs"><div class="empty">No handoffs needing review.</div></div>
    </section>
  </div>
  <div class="two-col">
    <section>
      <h2>Issue tracer</h2>
      <div id="issueTracer" class="tracer">
        <select id="issueSelect"><option value="">Select an issue…</option></select>
        <button id="issueRefresh" class="actions">Refresh</button>
      </div>
      <div id="issueStack" class="stack"><div class="empty">Select an issue to trace its lifecycle.</div></div>
    </section>
    <section>
      <h2>Dependency tracer</h2>
      <div id="depTracer" class="tracer">
        <select id="depSelect"><option value="">Select a dependency…</option></select>
        <button id="depRefresh" class="actions">Refresh</button>
      </div>
      <div id="depStack" class="stack"><div class="empty">Select a dependency to trace its upgrade lifecycle.</div></div>
    </section>
  </div>
  <section>
    <h2>Changes to review</h2>
    <div id="changes"><div class="empty">No tasks yet.</div></div>
  </section>
  <section>
    <h2>Timeline</h2>
    <div id="filters" class="filters">
      <button data-filter="all" class="active">All</button>
      <button data-filter="attempts">Attempts</button>
      <button data-filter="failures">Failures</button>
      <button data-filter="restarts">Restarts</button>
      <button data-filter="verification">Verification</button>
      <button data-filter="github">GitHub</button>
    </div>
    <div id="timeline" class="timeline"><div class="empty">No events yet.</div></div>
  </section>
  <section>
    <h2>Morning report</h2>
    <pre id="report" class="pre">No morning report yet.</pre>
  </section>
</main>
<script>
(function () {
  var state = { selected: null, filter: "all", data: null, busy: false, crewId: null };
  var interactive = ${interactive ? "true" : "false"};
  var tokenMeta = document.querySelector('meta[name="nightcoke-token"]');
  var actionToken = tokenMeta ? tokenMeta.getAttribute("content") || "" : "";
  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function card(label, value) {
    var node = el("div", "card");
    node.appendChild(el("div", "label", label));
    node.appendChild(el("div", "value mono", value));
    return node;
  }
  function statusPill(status) {
    var cls = "pill";
    if (status === "verified") cls += " ok";
    else if (status === "running") cls += " running";
    else if (status === "stopping") cls += " stopping";
    else if (status === "needs_attention" || status === "blocked" || status === "failed") cls += " bad";
    else if (status === "pending" || status === "verifying" || status === "fixing") cls += " warn";
    return cls;
  }
  function formatEvent(ev) {
    var parts = [ev.type || "event"];
    ["task", "kind", "label", "status", "message", "error", "gate", "analysisId", "candidateSha", "branch", "attempt", "discovered", "added", "pr", "sha", "headSha", "method", "autoMerge", "issueKey", "rule", "file", "checkCommand", "mode", "id", "pid"].forEach(function (key) {
      if (ev[key] !== undefined && ev[key] !== null && ev[key] !== "") {
        var value = typeof ev[key] === "object" ? JSON.stringify(ev[key]) : String(ev[key]);
        parts.push(key + "=" + value.slice(0, 220));
      }
    });
    return parts.join(" | ");
  }
  function matchesFilter(ev) {
    if (state.filter === "all") return true;
    var type = String(ev.type || "");
    var message = String(ev.message || "");
    if (state.filter === "attempts") return /fixer|repair\\.(baseline|checkpointed|task|started|triaged)/.test(type);
    if (state.filter === "failures") return /failed|crash|handoff|error|blocked/i.test(type + " " + message + " " + String(ev.status || ""));
    if (state.filter === "restarts") return /resume|resumed/i.test(type + " " + message);
    if (state.filter === "verification") return /^verifier\\./.test(type);
    if (state.filter === "github") return /^github\\./.test(type);
    return true;
  }
  function eventForTask(ev, taskId) {
    return ev && ev.task === taskId;
  }
  function taskStack(task, events) {
    return events.filter(function (ev) { return ev.task === task.id; }).slice(-60);
  }
  function renderSummary(data) {
    var root = document.getElementById("summary");
    root.replaceChildren();
    var st = data.state;
    if (!st) { root.appendChild(el("div", "empty", "No run checkpoint found.")); return; }
    var tasks = st.tasks || [];
    var needs = tasks.filter(function (t) { return t.status === "needs_attention"; }).length;
    var verified = tasks.filter(function (t) { return t.status === "verified"; }).length;
    var failed = tasks.filter(function (t) { return t.status === "failed"; }).length;
    var pending = tasks.filter(function (t) { return t.status === "pending"; }).length;
    root.appendChild(card("Run", st.runId));
    root.appendChild(card("Started", st.startedAt));
    root.appendChild(card("Heartbeat", st.heartbeatAt));
    root.appendChild(card("Target", st.targetDir));
    root.appendChild(card("Cycle", st.cycle));
    root.appendChild(card("Verified", verified));
    root.appendChild(card("Failed", failed));
    root.appendChild(card("Needs attention", needs));
    root.appendChild(card("Queued", pending));
    if (data.control) root.appendChild(card("Auto-merge", data.control.autoMerge));
    if (data.github) {
      root.appendChild(card("GitHub watch", data.github.enabled ? "enabled" : "disabled"));
      if (data.github.repo) root.appendChild(card("GitHub repo", data.github.repo));
    }
  }
  function renderControls(data) {
    if (!interactive || !data.control) return;
    var mode = data.control.autoMerge === "green" ? "green" : "off";
    document.getElementById("autoMergeOff").classList.toggle("active", mode === "off");
    document.getElementById("autoMergeGreen").classList.toggle("active", mode === "green");
    document.getElementById("autoMergeState").textContent = mode;
    document.getElementById("autoMergeState").className = "pill " + (mode === "green" ? "warn" : "");
  }
  function renderCrewProcesses(data) {
    var root = document.getElementById("crewProcesses");
    if (!root) return;
    root.replaceChildren();
    var procs = data.crew || [];
    if (!procs.length) { root.appendChild(el("div", "empty", "No detached crew processes running.")); return; }
    procs.forEach(function (proc) {
      var card = el("div", "proc-card");
      var row = el("div", "row");
      row.appendChild(el("strong", "", proc.mode + " crew"));
      row.appendChild(el("span", statusPill(proc.status), proc.status));
      if (proc.pid) row.appendChild(el("span", "muted mono", "pid " + proc.pid));
      row.appendChild(el("span", "muted mono", "since " + proc.startedAt));
      if (proc.hours !== undefined && proc.hours !== null) row.appendChild(el("span", "muted mono", proc.hours + "h"));
      if (proc.stoppedAt) row.appendChild(el("span", "muted mono", "stopped " + proc.stoppedAt));
      if (proc.exitCode !== undefined && proc.exitCode !== null) row.appendChild(el("span", "pill", "exit " + proc.exitCode));
      if (proc.exitError) row.appendChild(el("span", "pill bad", proc.exitError));
      if (interactive && proc.status !== "stopped") {
        var stopButton = el("button", "actions", "Stop");
        stopButton.type = "button";
        stopButton.dataset.crewStop = proc.id;
        row.appendChild(stopButton);
      }
      card.appendChild(row);
      if (proc.command && proc.command.length) {
        card.appendChild(el("div", "detail mono", "cmd: " + proc.command.join(" ")));
      }
      var pre = el("pre", "proc-log", "");
      pre.dataset.crewLog = proc.id;
      card.appendChild(pre);
      root.appendChild(card);
    });
    if (state.crewId) {
      var pre = document.querySelector('[data-crew-log="' + state.crewId + '"]');
      if (pre && pre.dataset.logDirty !== "1") {
        var current = document.querySelector('#crewProcesses [data-crew-log]');
        // filled by the /api/crew log fetch below
      }
    }
  }
  function renderPullRequests(data) {
    var root = document.getElementById("pullRequests");
    root.replaceChildren();
    var st = data.state;
    var prs = st && st.pullRequests ? st.pullRequests : [];
    if (!prs.length) { root.appendChild(el("div", "empty", "No watched pull requests yet.")); return; }
    prs.forEach(function (pr) {
      var item = el("div", "item");
      var row = el("div", "row");
      row.appendChild(el("strong", "", "#" + pr.number + " " + (pr.title || "")));
      row.appendChild(el("span", statusPill(pr.state || "open"), pr.state || "open"));
      row.appendChild(el("span", "pill", pr.checksState || "unknown"));
      var decision = String(pr.mergeDecision || "");
      var decisionClass = /^blocked|^draft|^not watched/.test(decision) ? "pill bad" : (/^merged/.test(decision) ? "pill ok" : "pill warn");
      row.appendChild(el("span", decisionClass, decision || "observed"));
      if (interactive && pr.state === "open" && decision.indexOf("ready") === 0) {
        var mergeButton = el("button", "actions", "Merge PR #" + pr.number);
        mergeButton.type = "button";
        mergeButton.dataset.merge = String(pr.number);
        row.appendChild(mergeButton);
      }
      item.appendChild(row);
      var details = [];
      details.push("author: @" + (pr.author || "unknown") + " · branch: " + (pr.headRef || "?") + " @ " + String(pr.headSha || "").slice(0, 12));
      details.push("base: " + (pr.baseRef || "?") + " · mergeable: " + String(pr.mergeable) + " (" + (pr.mergeableState || "unknown") + ")");
      if (pr.failedChecks && pr.failedChecks.length) {
        details.push("failing checks: " + pr.failedChecks.map(function (check) { return check.name + " (" + check.conclusion + ")"; }).join(", "));
        pr.failedChecks.slice(0, 2).forEach(function (check) {
          if (check.excerpt) details.push("check " + check.name + " excerpt: " + String(check.excerpt).slice(0, 320));
        });
      }
      if (pr.verification) {
        var pv = pr.verification;
        details.push("SonarQube verification: checks=" + (pv.testsPassed ? "passed" : "failed") + " · gate=" + (pv.qualityGatePassed ? "passed" : "blocked") + " (" + pv.qualityGateStatus + ")" + (pv.analysisId ? " · analysis=" + pv.analysisId : "") + (pv.projectKey ? " · project=" + pv.projectKey : ""));
      }
      if (pr.repairTaskId) details.push("repair task: " + pr.repairTaskId);
      if (pr.mergedAt) details.push("merged at: " + pr.mergedAt);
      details.forEach(function (line) { item.appendChild(el("div", "detail", line)); });
      if (pr.url) {
        var link = el("a", "detail mono", pr.url);
        link.href = pr.url;
        link.target = "_blank";
        link.rel = "noreferrer";
        item.appendChild(link);
      }
      root.appendChild(item);
    });
  }
  function renderHandoffs(data) {
    var root = document.getElementById("handoffs");
    root.replaceChildren();
    var st = data.state;
    var tasks = st && st.tasks ? st.tasks : [];
    var handoffs = tasks.filter(function (t) { return t.status === "needs_attention"; });
    if (!handoffs.length) { root.appendChild(el("div", "empty", "No handoffs needing review.")); return; }
    handoffs.forEach(function (task) {
      var item = el("div", "item");
      var row = el("div", "row");
      row.appendChild(el("strong", "", task.name));
      row.appendChild(el("span", statusPill(task.status), task.status));
      if (interactive) {
        var requeueButton = el("button", "actions", "Requeue");
        requeueButton.type = "button";
        requeueButton.dataset.requeue = task.id;
        row.appendChild(requeueButton);
      }
      item.appendChild(row);
      if (task.handoff) {
        var h = task.handoff;
        item.appendChild(el("div", "detail", "reason: " + h.reason));
        if (h.failedStep) item.appendChild(el("div", "detail", "failed step: " + h.failedStep + (h.command ? " · " + h.command : "") + (h.exitCode !== undefined && h.exitCode !== null ? " · exit " + h.exitCode : "")));
        if (h.excerpt) item.appendChild(el("div", "detail", "excerpt: " + String(h.excerpt).slice(0, 400)));
        item.appendChild(el("div", "detail", "next action: " + h.nextAction));
        if (h.worktree) item.appendChild(el("div", "detail mono", "worktree: " + h.worktree));
        if (h.candidateSha) item.appendChild(el("div", "detail mono", "candidate: " + h.candidateSha.slice(0, 12)));
      }
      root.appendChild(item);
    });
  }
  function renderChanges(data) {
    var root = document.getElementById("changes");
    root.replaceChildren();
    var st = data.state;
    var tasks = st && st.tasks ? st.tasks : [];
    if (!tasks.length) { root.appendChild(el("div", "empty", "No tasks yet.")); return; }
    tasks.forEach(function (task) {
      var item = el("div", "item " + String(task.status || ""));
      var row = el("div", "row");
      row.appendChild(el("strong", "", task.name));
      var kind = task.kind || "dependency";
      row.appendChild(el("span", "pill", kind));
      row.appendChild(el("span", statusPill(task.status), task.status));
      row.appendChild(el("span", "muted mono", task.current + " -> " + task.latest));
      row.appendChild(el("span", "muted mono", "attempts=" + task.attempts));
      item.appendChild(row);
      var details = [];
      if (task.reason) details.push("reason: " + task.reason);
      if (task.sonarIssue) {
        var issue = task.sonarIssue;
        details.push("sonar issue: " + issue.issueKey + " · " + issue.rule + " · " + issue.severity + " · " + issue.file + (issue.line ? ":" + issue.line : ""));
        if (issue.message) details.push("issue message: " + issue.message);
      }
      if (task.prContext) {
        var context = task.prContext;
        details.push("PR context: #" + context.number + " " + context.title + " · " + context.headRef + " @ " + String(context.headSha || "").slice(0, 12) + " · checks=" + context.checkState);
      }
      if (task.repair) {
        details.push("check: " + task.repair.checkCommand + " (exit " + task.repair.exitCode + ")");
        if (task.repair.summary) details.push("triage: " + task.repair.summary);
      }
      if (task.candidate) details.push("candidate: " + task.candidate.candidateSha + " (" + task.candidate.candidateRef + ")");
      if (task.candidate && task.candidate.files && task.candidate.files.length) details.push("files: " + task.candidate.files.join(", "));
      if (task.branch) details.push("review branch: " + task.branch);
      if (task.worktree) details.push("worktree: " + task.worktree);
      if (task.verification) {
        var v = task.verification;
        details.push("checks: " + (v.testsPassed ? "passed" : "failed") + "; gate: " + (v.qualityGatePassed ? "passed" : "blocked") + " (" + v.qualityGateStatus + ")");
        if (v.projectKey) details.push("sonar project: " + v.projectKey);
        if (v.branch) details.push("sonar branch: " + v.branch);
        if (v.ceTaskId) details.push("ce task: " + v.ceTaskId);
        if (v.analysisId) details.push("analysis: " + v.analysisId);
        if (v.dashboardUrl) details.push("sonar link: " + v.dashboardUrl);
      }
      if (task.prNumber) details.push("github PR: #" + task.prNumber + (task.prUrl ? " · " + task.prUrl : "") + (task.publishedAt ? " · published " + task.publishedAt : ""));
      if (task.publishError) details.push("publish error: " + task.publishError);
      if (task.error && task.status !== "needs_attention") details.push("error: " + task.error);
      details.forEach(function (line) { item.appendChild(el("div", "detail", line)); });
      if (task.handoff) {
        var h = task.handoff;
        item.appendChild(el("div", "detail", "handoff reason: " + h.reason));
        item.appendChild(el("div", "detail", "failed step: " + h.failedStep + (h.command ? " · command: " + h.command : "") + (h.exitCode !== undefined && h.exitCode !== null ? " · exit: " + h.exitCode : "")));
        if (h.excerpt) item.appendChild(el("div", "detail", "excerpt: " + String(h.excerpt).slice(0, 400)));
        item.appendChild(el("div", "detail", "next action: " + h.nextAction + (h.branch ? " · branch: " + h.branch : "") + (h.worktree ? " · worktree: " + h.worktree : "")));
      }
      root.appendChild(item);
    });
  }
  function renderTimeline(data) {
    var root = document.getElementById("timeline");
    root.replaceChildren();
    var events = (data.events || []).filter(matchesFilter);
    if (!events.length) { root.appendChild(el("div", "empty", "No matching events.")); return; }
    events.slice(-500).forEach(function (ev) {
      var row = el("div", "event");
      row.appendChild(el("span", "ts mono", ev.ts || ""));
      row.appendChild(el("span", "type", ev.type || "event"));
      row.appendChild(el("span", "mono", formatEvent(ev)));
      root.appendChild(row);
    });
  }
  function renderTracer(data) {
    var st = data.state;
    var tasks = st && st.tasks ? st.tasks : [];
    var events = data.events || [];
    var issueSelect = document.getElementById("issueSelect");
    var depSelect = document.getElementById("depSelect");
    var issueTasks = tasks.filter(function (t) { return t.kind === "sonar" || (t.sonarIssue && t.sonarIssue.issueKey); });
    var depTasks = tasks.filter(function (t) { return (t.kind || "dependency") === "dependency"; });
    var issueSignature = issueTasks.map(function (t) { return t.id + ":" + t.status; }).join("|");
    if (issueSelect.dataset.signature !== issueSignature) {
      issueSelect.replaceChildren();
      issueSelect.appendChild(new Option("Select an issue…", ""));
      issueTasks.forEach(function (t) {
        issueSelect.appendChild(new Option(t.name + " [" + t.status + "]", t.id));
      });
      issueSelect.dataset.signature = issueSignature;
    }
    var depSignature = depTasks.map(function (t) { return t.id + ":" + t.status; }).join("|");
    if (depSelect.dataset.signature !== depSignature) {
      depSelect.replaceChildren();
      depSelect.appendChild(new Option("Select a dependency…", ""));
      depTasks.forEach(function (t) {
        depSelect.appendChild(new Option(t.name + " [" + t.status + "]", t.id));
      });
      depSelect.dataset.signature = depSignature;
    }
    var issueId = issueSelect.value;
    var depId = depSelect.value;
    var issueStack = document.getElementById("issueStack");
    var depStack = document.getElementById("depStack");
    if (issueId) {
      var task = issueTasks.find(function (t) { return t.id === issueId; });
      if (task) renderTaskStack(issueStack, task, events);
    } else {
      issueStack.replaceChildren();
      issueStack.appendChild(el("div", "empty", "Select an issue to trace its lifecycle."));
    }
    if (depId) {
      var dep = depTasks.find(function (t) { return t.id === depId; });
      if (dep) renderTaskStack(depStack, dep, events);
    } else {
      depStack.replaceChildren();
      depStack.appendChild(el("div", "empty", "Select a dependency to trace its upgrade lifecycle."));
    }
  }
  function renderTaskStack(root, task, events) {
    root.replaceChildren();
    var head = el("div", "row");
    head.appendChild(el("strong", "", task.name));
    head.appendChild(el("span", statusPill(task.status), task.status));
    root.appendChild(head);
    var chain = taskStack(task, events);
    if (!chain.length) {
      root.appendChild(el("div", "detail", "No events recorded for this task yet."));
    }
    chain.forEach(function (ev) {
      var row = el("div", "row");
      row.appendChild(el("span", "ts mono", ev.ts || ""));
      row.appendChild(el("span", "type", ev.type || "event"));
      row.appendChild(el("span", "mono", formatEvent(ev)));
      root.appendChild(row);
    });
  }
  function render() {
    var data = state.data;
    if (!data) return;
    renderSummary(data);
    renderControls(data);
    renderCrewProcesses(data);
    renderPullRequests(data);
    renderHandoffs(data);
    renderTracer(data);
    renderChanges(data);
    renderTimeline(data);
    document.getElementById("report").textContent = data.report || "No morning report yet.";
    document.getElementById("live").textContent = "updated " + new Date().toLocaleTimeString();
    var select = document.getElementById("runSelect");
    var options = data.runs || [];
    var current = data.selected || "";
    var signature = options.map(function (run) {
      return [run.runId, run.label, run.startedAt, run.cycle, run.handoffs, run.pullRequests].join("|");
    }).join("\\n");
    if (select.dataset.signature !== signature) {
      select.replaceChildren();
      options.forEach(function (run) {
        var option = document.createElement("option");
        option.value = run.runId;
        option.textContent = (run.label || run.runId) + " · " + run.startedAt + " · cycle " + run.cycle + (run.handoffs ? " · " + run.handoffs + " handoff" : "") + (run.pullRequests ? " · " + run.pullRequests + " PR" : "");
        select.appendChild(option);
      });
      select.dataset.signature = signature;
    }
    select.value = current;
  }
  async function refresh() {
    try {
      var query = state.selected ? "?run=" + encodeURIComponent(state.selected) : "";
      var response = await fetch("/api/run" + query);
      if (!response.ok) throw new Error("HTTP " + response.status);
      state.data = await response.json();
      render();
      if (state.crewId) refreshCrewLog(state.crewId);
    } catch (error) {
      document.getElementById("live").textContent = "refresh failed: " + String(error.message || error);
    }
  }
  async function refreshCrewLog(id) {
    try {
      var response = await fetch("/api/crew?id=" + encodeURIComponent(id));
      if (!response.ok) return;
      var view = await response.json();
      var pre = document.querySelector('[data-crew-log="' + id + '"]');
      if (pre && view.log !== pre.dataset.rendered) {
        pre.textContent = view.log || "(no log output yet)";
        pre.dataset.rendered = view.log || "";
        pre.scrollTop = pre.scrollHeight;
      }
    } catch (error) {
      // ignore log refresh failures
    }
  }
  function setActionStatus(message, isError) {
    var node = document.getElementById("actionStatus");
    if (!node) return;
    node.textContent = message;
    node.className = isError ? "detail error" : "detail";
  }
  async function postAction(path, payload, successMessage) {
    if (state.busy) return;
    state.busy = true;
    setActionStatus("Working…", false);
    try {
      var response = await fetch(path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "X-NightCoke-Token": actionToken
        },
        body: JSON.stringify(payload)
      });
      var body = await response.json().catch(function () { return {}; });
      if (!response.ok) throw new Error(body.error || ("HTTP " + response.status));
      setActionStatus(successMessage, false);
      if (body.process && body.process.id) state.crewId = body.process.id;
      await refresh();
    } catch (error) {
      setActionStatus(String(error.message || error), true);
    } finally {
      state.busy = false;
    }
  }
  document.getElementById("runSelect").addEventListener("change", function (event) {
    state.selected = event.target.value;
    refresh();
  });
  var crewMode = document.getElementById("crewMode");
  if (crewMode) {
    crewMode.addEventListener("change", function () {
      var mode = crewMode.value;
      document.getElementById("hoursLabel").style.display = mode === "shift" ? "" : "none";
      document.getElementById("crewHours").style.display = mode === "shift" ? "" : "none";
      document.getElementById("checkLabel").style.display = mode === "repair" ? "" : "none";
      document.getElementById("crewCheck").style.display = mode === "repair" ? "" : "none";
    });
    document.getElementById("crewStart").addEventListener("click", function () {
      var payload = { mode: crewMode.value };
      if (crewMode.value === "shift") {
        var hours = Number(document.getElementById("crewHours").value);
        payload.hours = Number.isFinite(hours) ? hours : 6;
      }
      var target = document.getElementById("crewTarget").value.trim();
      if (target) payload.target = target;
      if (crewMode.value === "repair") {
        var check = document.getElementById("crewCheck").value.trim();
        payload.check = check || undefined;
      }
      if (document.getElementById("crewDryRun").checked) payload.dryRun = true;
      postAction("/api/crew/start", payload, "Crew started.");
    });
    document.getElementById("crewProcesses").addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.dataset || !target.dataset.crewStop) return;
      postAction("/api/crew/stop", { id: target.dataset.crewStop }, "Stopping crew " + target.dataset.crewStop + ".");
    });
    document.getElementById("crewProcesses").addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.dataset || !target.dataset.crewLog) return;
      // select the log card to stream
      state.crewId = target.dataset.crewLog;
      refreshCrewLog(state.crewId);
    });
  }
  var controls = document.getElementById("controlsSection");
  if (controls) {
    controls.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.dataset || !target.dataset.autoMerge) return;
      var mode = target.dataset.autoMerge;
      postAction("/api/control/auto-merge", { mode: mode }, "Auto-merge set to " + mode + ".");
    });
  }
  document.getElementById("handoffs").addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.dataset || !target.dataset.requeue) return;
    var run = state.data && state.data.selected ? state.data.selected : null;
    postAction("/api/requeue", { task: target.dataset.requeue, run: run }, "Requeued " + target.dataset.requeue + ".");
  });
  document.getElementById("changes").addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.dataset || !target.dataset.requeue) return;
    var run = state.data && state.data.selected ? state.data.selected : null;
    postAction("/api/requeue", { task: target.dataset.requeue, run: run }, "Requeued " + target.dataset.requeue + ".");
  });
  document.getElementById("pullRequests").addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.dataset || !target.dataset.merge) return;
    var run = state.data && state.data.selected ? state.data.selected : null;
    postAction("/api/merge", { pr: Number(target.dataset.merge), run: run }, "Merged PR #" + target.dataset.merge + ".");
  });
  var issueRefresh = document.getElementById("issueRefresh");
  if (issueRefresh) {
    issueRefresh.addEventListener("click", function () { renderTracer(state.data); });
    issueSelectChange("issueSelect", "issueStack");
    issueSelectChange("depSelect", "depStack");
  }
  function issueSelectChange(id, stackId) {
    document.getElementById(id).addEventListener("change", function () {
      if (state.data) renderTracer(state.data);
    });
  }
  document.getElementById("filters").addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.dataset || !target.dataset.filter) return;
    state.filter = target.dataset.filter;
    Array.prototype.forEach.call(document.querySelectorAll("#filters button"), function (button) {
      button.classList.toggle("active", button === target);
    });
    if (state.data) renderTimeline(state.data);
  });
  refresh();
  if (interactive) setInterval(refresh, 3000);
})();
</script>
</body>
</html>`;
}
