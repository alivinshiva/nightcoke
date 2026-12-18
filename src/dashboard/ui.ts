export function dashboardHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NightCoke morning dashboard</title>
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
  button.active { border-color:var(--ok); color:var(--ok); }
  .muted { color:var(--muted); }
  .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:10px; }
  .card { background:#12171d; border:1px solid var(--line); border-radius:8px; padding:10px; }
  .card .label { color:var(--muted); font-size:11px; text-transform:uppercase; letter-spacing:.06em; }
  .card .value { font-size:18px; margin-top:4px; word-break:break-word; }
  .item { border-top:1px solid var(--line); padding:10px 0; }
  .item:first-child { border-top:0; }
  .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .pill { font-size:11px; padding:2px 7px; border-radius:999px; border:1px solid var(--line); color:var(--muted); }
  .verified .pill { border-color:var(--ok); color:var(--ok); }
  .needs_attention .pill, .blocked .pill, .failed .pill { border-color:var(--bad); color:var(--bad); }
  .pending .pill, .verifying .pill, .fixing .pill { border-color:var(--warn); color:var(--warn); }
  .detail { color:var(--muted); font-size:12px; margin-top:4px; word-break:break-word; }
  .mono { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; }
  .timeline { max-height:460px; overflow:auto; }
  .event { display:grid; grid-template-columns:210px 170px 1fr; gap:8px; padding:5px 0; border-top:1px solid #212832; font-size:12px; }
  .event:first-child { border-top:0; }
  .event .ts { color:var(--muted); }
  .event .type { color:var(--ok); }
  .pre { white-space:pre-wrap; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size:12px; color:var(--muted); max-height:260px; overflow:auto; }
  .filters { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:10px; }
  .empty { color:var(--muted); padding:8px 0; }
  @media (max-width:760px) { .event { grid-template-columns:1fr; } }
</style>
</head>
<body>
<header>
  <h1>NightCoke morning dashboard <span class="muted">· read-only</span></h1>
  <div>
    <label for="runSelect">Run</label>
    <select id="runSelect"></select>
    <span id="live" class="muted mono"></span>
  </div>
</header>
<main>
  <section>
    <h2>Shift summary</h2>
    <div id="summary" class="cards"><div class="empty">Loading…</div></div>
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
  var state = { selected: null, filter: "all", data: null };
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
    ["task", "kind", "label", "status", "message", "error", "gate", "analysisId", "candidateSha", "branch", "attempt", "discovered", "added"].forEach(function (key) {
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
      if (task.kind === "repair") row.appendChild(el("span", "pill", "repair"));
      row.appendChild(el("span", "pill", task.status));
      row.appendChild(el("span", "muted mono", task.current + " -> " + task.latest));
      row.appendChild(el("span", "muted mono", "attempts=" + task.attempts));
      item.appendChild(row);
      var details = [];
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
    renderChanges(data);
    renderTimeline(data);
    document.getElementById("report").textContent = data.report || "No morning report yet.";
    document.getElementById("live").textContent = "updated " + new Date().toLocaleTimeString();
    var select = document.getElementById("runSelect");
    var options = data.runs || [];
    var current = data.selected || "";
    var signature = options.map(function (run) {
      return [run.runId, run.label, run.startedAt, run.cycle, run.handoffs].join("|");
    }).join("\\n");
    if (select.dataset.signature !== signature) {
      select.replaceChildren();
      options.forEach(function (run) {
        var option = document.createElement("option");
        option.value = run.runId;
        option.textContent = (run.label || run.runId) + " · " + run.startedAt + " · cycle " + run.cycle + (run.handoffs ? " · " + run.handoffs + " handoff" : "");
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
  document.getElementById("runSelect").addEventListener("change", function (event) {
    state.selected = event.target.value;
    refresh();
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
  setInterval(refresh, 3000);
})();
</script>
</body>
</html>`;
}
