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
  const modeLabel = interactive ? "local control room" : "read-only";
  const controlsSection = interactive
    ? `  <section id="controlsSection">
    <h2>Control room</h2>
    <div class="row controls-row">
      <span>Auto-merge green PRs:</span>
      <button id="autoMergeOff" data-auto-merge="off">Off</button>
      <button id="autoMergeGreen" data-auto-merge="green">Green only</button>
      <span id="autoMergeState" class="pill">off</span>
      <span class="muted">Manual merge always re-checks conflicts, CI checks, and candidate-bound SonarQube verification.</span>
    </div>
    <div id="actionStatus" class="detail" role="status" aria-live="polite"></div>
  </section>
`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${tokenMeta}
<title>NightCoke dashboard</title>
<style>
  :root { color-scheme: dark; --bg:#111418; --panel:#181d24; --line:#2a323d; --text:#e7edf4; --muted:#9aa8ba; --ok:#4ec9b0; --warn:#e0b45c; --bad:#ef6f6c; }
  * { box-sizing: border-box; }
  body { margin:0; font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); }
  header { padding:16px 22px; border-bottom:1px solid var(--line); display:flex; flex-wrap:wrap; gap:12px; align-items:center; justify-content:space-between; }
  h1 { font-size:18px; margin:0; letter-spacing:.2px; }
  h2 { font-size:14px; margin:0 0 10px; color:var(--muted); text-transform:uppercase; letter-spacing:.08em; }
  main { padding:18px 22px 40px; max-width:1200px; margin:0 auto; display:grid; gap:18px; }
  section { background:var(--panel); border:1px solid var(--line); border-radius:10px; padding:16px; }
  label { color:var(--muted); font-size:12px; margin-right:6px; }
  select, button { background:#0f1318; color:var(--text); border:1px solid var(--line); border-radius:6px; padding:6px 9px; font:inherit; }
  button { cursor:pointer; }
  button:disabled { opacity:.45; cursor:not-allowed; }
  button.active { border-color:var(--ok); color:var(--ok); }
  .muted { color:var(--muted); }
  .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:10px; }
  .card { background:#12171d; border:1px solid var(--line); border-radius:8px; padding:10px; }
  .card .label { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.06em; }
  .card .value { font-size:18px; margin-top:4px; word-break:break-word; }
  .item { border-top:1px solid var(--line); padding:10px 0; }
  .item:first-child { border-top:0; }
  .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .controls-row { gap:10px; }
  .pill { font-size:11px; padding:2px 7px; border-radius:999px; border:1px solid var(--line); color:var(--muted); }
  .verified .pill, .pill.ok { border-color:var(--ok); color:var(--ok); }
  .needs_attention .pill, .blocked .pill, .failed .pill { border-color:var(--bad); color:var(--bad); }
  .pending .pill, .verifying .pill, .fixing .pill, .pill.warn { border-color:var(--warn); color:var(--warn); }
  .detail { color:var(--muted); font-size:12px; margin-top:4px; word-break:break-word; }
  .detail.error { color:var(--bad); }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; }
  .timeline { max-height:460px; overflow:auto; }
  .event { display:grid; grid-template-columns:210px 170px 1fr; gap:8px; padding:5px 0; border-top:1px solid #212832; font-size:12px; }
  .event:first-child { border-top:0; }
  .event .ts { color:var(--muted); }
  .event .type { color:var(--ok); }
  .pre { white-space:pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; color:var(--muted); max-height:260px; overflow:auto; }
  .filters { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:10px; }
  .empty { color:var(--muted); padding:8px 0; }
  .actions { margin-left:auto; }
  @media (max-width:760px) { .event { grid-template-columns:1fr; } }
</style>
</head>
<body>
<header>
  <h1>NightCoke dashboard <span class="muted">· ${modeLabel}</span></h1>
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
  <section>
    <h2>Pull requests</h2>
    <div id="pullRequests"><div class="empty">No watched pull requests yet.</div></div>
  </section>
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
  var state = { selected: null, filter: "all", data: null, busy: false };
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
  function formatEvent(ev) {
    var parts = [ev.type || "event"];
    ["task", "kind", "label", "status", "message", "error", "gate", "analysisId", "candidateSha", "branch", "attempt", "discovered", "added", "pr", "sha", "headSha", "method", "autoMerge"].forEach(function (key) {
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
      row.appendChild(el("span", "pill", pr.state || "open"));
      row.appendChild(el("span", "pill", pr.checksState || "unknown"));
      var decision = String(pr.mergeDecision || "");
      var decisionClass = /^blocked|^draft|^not watched/.test(decision) ? "pill" : (/^merged/.test(decision) ? "pill ok" : "pill warn");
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
      row.appendChild(el("span", "pill", task.status));
      row.appendChild(el("span", "muted mono", task.current + " -> " + task.latest));
      row.appendChild(el("span", "muted mono", "attempts=" + task.attempts));
      if (interactive && task.status === "needs_attention") {
        var requeueButton = el("button", "actions", "Requeue");
        requeueButton.type = "button";
        requeueButton.dataset.requeue = task.id;
        row.appendChild(requeueButton);
      }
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
  function render() {
    var data = state.data;
    if (!data) return;
    renderSummary(data);
    renderControls(data);
    renderPullRequests(data);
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
    } catch (error) {
      document.getElementById("live").textContent = "refresh failed: " + String(error.message || error);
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
  var controls = document.getElementById("controlsSection");
  if (controls) {
    controls.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.dataset || !target.dataset.autoMerge) return;
      var mode = target.dataset.autoMerge;
      postAction("/api/control/auto-merge", { mode: mode }, "Auto-merge set to " + mode + ".");
    });
  }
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
