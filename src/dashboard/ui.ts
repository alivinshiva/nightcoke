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

/**
 * Rendering + polling script shared by both modes. Read-only mode ships only
 * this part; interactive mode appends the control wiring below it.
 */
const BASE_SCRIPT = `
  var state = { selected: null, filter: "all", data: null, busy: false, crewId: null, refreshMs: 3000, timer: null, expanded: {} };
  var interactive = __INTERACTIVE__;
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
  function taskStack(task, events) {
    return events.filter(function (ev) { return ev.task === task.id; }).slice(-60);
  }
  function renderSummary(data) {
    var root = document.getElementById("summary");
    if (!root) return;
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
        var mergeButton = el("button", "btn actions", "Merge PR #" + pr.number);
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
        var requeueButton = el("button", "btn actions", "Requeue");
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
  function renderTaskItem(task, events) {
    var item = el("div", "item " + String(task.status || ""));
    var head = el("div", "item-head");
    if (interactive) {
      var toggle = el("button", "toggle", "▸");
      toggle.type = "button";
      toggle.dataset.toggle = task.id;
      head.appendChild(toggle);
    }
    head.appendChild(el("strong", "", task.name));
    var kind = task.kind || "dependency";
    head.appendChild(el("span", "pill", kind));
    head.appendChild(el("span", statusPill(task.status), task.status));
    head.appendChild(el("span", "muted mono", task.current + " -> " + task.latest));
    head.appendChild(el("span", "muted mono", "attempts=" + task.attempts));
    if (interactive && task.status === "needs_attention") {
      var requeueButton = el("button", "btn", "Requeue");
      requeueButton.type = "button";
      requeueButton.dataset.requeue = task.id;
      head.appendChild(requeueButton);
    }
    item.appendChild(head);
    var detailsBox = el("div", "item-details collapsed");
    detailsBox.dataset.details = task.id;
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
    var sonarDashboardUrl = "";
    if (task.verification) {
      var v = task.verification;
      details.push("checks: " + (v.testsPassed ? "passed" : "failed") + "; gate: " + (v.qualityGatePassed ? "passed" : "blocked") + " (" + v.qualityGateStatus + ")");
      if (v.projectKey) details.push("sonar project: " + v.projectKey);
      if (v.branch) details.push("sonar branch: " + v.branch);
      if (v.ceTaskId) details.push("ce task: " + v.ceTaskId);
      if (v.analysisId) details.push("analysis: " + v.analysisId);
      if (v.dashboardUrl) sonarDashboardUrl = v.dashboardUrl;
    }
    if (task.prNumber) details.push("github PR: #" + task.prNumber + (task.prUrl ? " · " + task.prUrl : "") + (task.publishedAt ? " · published " + task.publishedAt : ""));
    if (task.publishError) details.push("publish error: " + task.publishError);
    if (task.error && task.status !== "needs_attention") details.push("error: " + task.error);
    details.forEach(function (line) { detailsBox.appendChild(el("div", "detail", line)); });
    if (task.handoff) {
      var h = task.handoff;
      detailsBox.appendChild(el("div", "detail", "handoff reason: " + h.reason));
      detailsBox.appendChild(el("div", "detail", "failed step: " + h.failedStep + (h.command ? " · command: " + h.command : "") + (h.exitCode !== undefined && h.exitCode !== null ? " · exit: " + h.exitCode : "")));
      if (h.excerpt) detailsBox.appendChild(el("div", "detail", "excerpt: " + String(h.excerpt).slice(0, 400)));
      detailsBox.appendChild(el("div", "detail", "next action: " + h.nextAction + (h.branch ? " · branch: " + h.branch : "") + (h.worktree ? " · worktree: " + h.worktree : "")));
    }
    var chain = taskStack(task, events);
    if (chain.length) {
      detailsBox.appendChild(el("div", "detail", ""));
      detailsBox.appendChild(el("div", "detail", "lifecycle:"));
      chain.slice(-12).forEach(function (ev) {
        var r = el("div", "row");
        r.appendChild(el("span", "ts mono", ev.ts || ""));
        r.appendChild(el("span", "type", ev.type || "event"));
        r.appendChild(el("span", "mono", formatEvent(ev)));
        detailsBox.appendChild(r);
      });
    }
    if (sonarDashboardUrl) {
      var embed = el("div", "sonar-embed");
      var bar = el("div", "embed-bar");
      bar.appendChild(el("span", "", "SonarQube dashboard"));
      var open = el("a", "", "open ↗");
      open.href = sonarDashboardUrl;
      open.target = "_blank";
      open.rel = "noreferrer";
      bar.appendChild(open);
      embed.appendChild(bar);
      var iframe = document.createElement("iframe");
      iframe.src = sonarDashboardUrl;
      iframe.title = "SonarQube dashboard";
      iframe.loading = "lazy";
      embed.appendChild(iframe);
      detailsBox.appendChild(embed);
    }
    item.appendChild(detailsBox);
    return item;
  }
  function renderChanges(data) {
    var root = document.getElementById("changes");
    root.replaceChildren();
    var st = data.state;
    var tasks = st && st.tasks ? st.tasks : [];
    var events = data.events || [];
    if (!tasks.length) { root.appendChild(el("div", "empty", "No tasks yet.")); return; }
    tasks.forEach(function (task) {
      root.appendChild(renderTaskItem(task, events));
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
    if (!issueSelect || !depSelect) return;
    var issueTasks = tasks.filter(function (t) { return t.kind === "sonar" || (t.sonarIssue && t.sonarIssue.issueKey); });
    var depTasks = tasks.filter(function (t) { return (t.kind || "dependency") === "dependency"; });
    var issueSignature = issueTasks.map(function (t) { return t.id + ":" + t.status; }).join("|");
    if (issueSelect.dataset.signature !== issueSignature) {
      issueSelect.replaceChildren();
      issueSelect.appendChild(new Option("Select an issue…", ""));
      issueTasks.forEach(function (t) { issueSelect.appendChild(new Option(t.name + " [" + t.status + "]", t.id)); });
      issueSelect.dataset.signature = issueSignature;
    }
    var depSignature = depTasks.map(function (t) { return t.id + ":" + t.status; }).join("|");
    if (depSelect.dataset.signature !== depSignature) {
      depSelect.replaceChildren();
      depSelect.appendChild(new Option("Select a dependency…", ""));
      depTasks.forEach(function (t) { depSelect.appendChild(new Option(t.name + " [" + t.status + "]", t.id)); });
      depSelect.dataset.signature = depSignature;
    }
    var issueStack = document.getElementById("issueStack");
    var depStack = document.getElementById("depStack");
    if (issueSelect.value) {
      var task = issueTasks.find(function (t) { return t.id === issueSelect.value; });
      if (task) renderTaskStack(issueStack, task, events);
    } else {
      issueStack.replaceChildren();
      issueStack.appendChild(el("div", "empty", "Select an issue to trace its lifecycle."));
    }
    if (depSelect.value) {
      var dep = depTasks.find(function (t) { return t.id === depSelect.value; });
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
    if (!chain.length) { root.appendChild(el("div", "detail", "No events recorded for this task yet.")); }
    chain.forEach(function (ev) {
      var row = el("div", "row");
      row.appendChild(el("span", "ts mono", ev.ts || ""));
      row.appendChild(el("span", "type", ev.type || "event"));
      row.appendChild(el("span", "mono", formatEvent(ev)));
      root.appendChild(row);
    });
  }
  function renderHome(data) {
    var st = data.state;
    var hero = document.getElementById("hero");
    var glance = document.getElementById("glance");
    var homeHandoffs = document.getElementById("homeHandoffs");
    var homeReady = document.getElementById("homeReady");
    var homeActivity = document.getElementById("homeActivity");
    if (hero) {
      hero.replaceChildren();
      if (!st) { hero.appendChild(el("div", "empty", "No run checkpoint yet — start a crew to begin.")); }
      else {
        var runEl = el("div", "hero-run", st.runId);
        var meta = el("div", "hero-meta");
        var metaText = "started " + (st.startedAt || "?") + " · heartbeat " + (st.heartbeatAt || "?") + " · cycle " + (st.cycle ?? "?") + " · target " + (st.targetDir || "?");
        meta.appendChild(el("span", "", metaText));
        if (data.control) {
          var am = el("span", "", "auto-merge: " + data.control.autoMerge);
          meta.appendChild(am);
        }
        hero.appendChild(runEl);
        hero.appendChild(meta);
      }
    }
    if (glance) {
      glance.replaceChildren();
      if (!st) { glance.appendChild(el("div", "empty", "No data yet.")); }
      else {
        var tasks = st.tasks || [];
        var verified = tasks.filter(function (t) { return t.status === "verified"; }).length;
        var failed = tasks.filter(function (t) { return t.status === "failed"; }).length;
        var needs = tasks.filter(function (t) { return t.status === "needs_attention"; }).length;
        var queued = tasks.filter(function (t) { return t.status === "pending"; }).length;
        var prs = st.pullRequests || [];
        var readyPrs = prs.filter(function (p) { return p.state === "open" && String(p.mergeDecision || "").indexOf("ready") === 0; });
        var runningCrews = (data.crew || []).filter(function (c) { return c.status !== "stopped"; }).length;

        var cVerified = card("Verified", verified); cVerified.className = "card clickable tone-ok"; cVerified.dataset.view = "changes";
        var cFailed = card("Failed", failed); cFailed.className = "card clickable " + (failed > 0 ? "tone-bad" : ""); cFailed.dataset.view = "changes";
        var cNeeds = card("Needs a human", needs); cNeeds.className = "card clickable " + (needs > 0 ? "tone-bad" : ""); cNeeds.dataset.view = "handoffs";
        var cQueued = card("Queued", queued); cQueued.className = "card clickable"; cQueued.dataset.view = "changes";
        var cCrew = card("Crews running", runningCrews); cCrew.className = "card clickable " + (runningCrews > 0 ? "tone-ok" : ""); cCrew.dataset.view = "crew";
        var cPrs = card("Open PRs", prs.filter(function (p) { return p.state === "open"; }).length); cPrs.className = "card clickable"; cPrs.dataset.view = "prs";
        var cReady = card("Ready to merge", readyPrs.length); cReady.className = "card clickable " + (readyPrs.length > 0 ? "tone-ok" : ""); cReady.dataset.view = "prs";
        glance.appendChild(cVerified);
        glance.appendChild(cFailed);
        glance.appendChild(cNeeds);
        glance.appendChild(cQueued);
        glance.appendChild(cCrew);
        glance.appendChild(cPrs);
        glance.appendChild(cReady);
        if (data.github && data.github.repo) {
          var cRepo = card("GitHub", data.github.repo); cRepo.className = "card clickable"; cRepo.dataset.view = "prs";
          glance.appendChild(cRepo);
        }
      }
    }
    if (homeHandoffs) {
      homeHandoffs.replaceChildren();
      if (st) {
        var handoffs = (st.tasks || []).filter(function (t) { return t.status === "needs_attention"; });
        if (!handoffs.length) homeHandoffs.appendChild(el("div", "empty", "No handoffs needing review."));
        handoffs.slice(0, 4).forEach(function (task) {
          var row = el("div", "home-list-item");
          row.appendChild(el("span", statusPill(task.status), "⚠"));
          row.appendChild(el("span", "", task.name));
          var reason = task.handoff && task.handoff.reason ? task.handoff.reason : (task.error || "");
          row.appendChild(el("span", "detail", String(reason).slice(0, 90)));
          homeHandoffs.appendChild(row);
        });
      }
    }
    if (homeReady) {
      homeReady.replaceChildren();
      if (st) {
        var ready = (st.pullRequests || []).filter(function (p) { return p.state === "open" && String(p.mergeDecision || "").indexOf("ready") === 0; });
        if (!ready.length) homeReady.appendChild(el("div", "empty", "No PRs ready to merge."));
        ready.slice(0, 4).forEach(function (pr) {
          var row = el("div", "home-list-item");
          row.appendChild(el("span", "pill ok", "ready"));
          row.appendChild(el("span", "", "#" + pr.number + " " + (pr.title || "")));
          homeReady.appendChild(row);
        });
      }
    }
    if (homeActivity) {
      homeActivity.replaceChildren();
      var events = (data.events || []).slice(-8);
      if (!events.length) homeActivity.appendChild(el("div", "empty", "No events yet."));
      events.forEach(function (ev) {
        var row = el("div", "row");
        row.appendChild(el("span", "ts mono", ev.ts || ""));
        row.appendChild(el("span", "type", ev.type || "event"));
        row.appendChild(el("span", "mono", formatEvent(ev).slice(0, 140)));
        homeActivity.appendChild(row);
      });
    }
  }
  function render() {
    var data = state.data;
    if (!data) return;
    renderHome(data);
    renderSummary(data);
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
    } catch (error) {}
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
        headers: { "Content-Type": "application/json", "X-NightCoke-Token": actionToken },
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
`;

/**
 * Interactive-only wiring: theme, refresh speed, sidebar nav, crew launcher,
 * auto-merge, requeue, merge, expand/collapse, tracer refresh.
 */
const INTERACTIVE_SCRIPT = `
  function applyTheme() {
    var saved = localStorage.getItem("nightcoke-theme") || "dark";
    document.documentElement.setAttribute("data-theme", saved === "light" ? "light" : "dark");
    var btn = document.getElementById("themeToggle");
    if (btn) btn.textContent = saved === "light" ? "🌙" : "🌓";
  }
  applyTheme();
  var themeToggle = document.getElementById("themeToggle");
  if (themeToggle) {
    themeToggle.addEventListener("click", function () {
      var current = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
      var next = current === "light" ? "dark" : "light";
      localStorage.setItem("nightcoke-theme", next);
      applyTheme();
    });
  }

  function activateView(name) {
    Array.prototype.forEach.call(document.querySelectorAll(".nav-btn"), function (btn) {
      btn.classList.toggle("active", btn.dataset.view === name);
    });
    Array.prototype.forEach.call(document.querySelectorAll(".content section"), function (sec) {
      sec.classList.toggle("active", sec.id === "view-" + name);
    });
  }
  Array.prototype.forEach.call(document.querySelectorAll(".nav-btn"), function (btn) {
    btn.addEventListener("click", function () { activateView(btn.dataset.view); });
  });
  // Clickable home glance cards navigate to their section.
  Array.prototype.forEach.call(document.querySelectorAll("#glance .card.clickable"), function (card) {
    card.addEventListener("click", function () { if (card.dataset.view) activateView(card.dataset.view); });
  });

  function restartRefresh() {
    if (state.timer) { clearInterval(state.timer); state.timer = null; }
    if (state.refreshMs > 0) {
      state.timer = setInterval(refresh, state.refreshMs);
    }
  }
  var refreshSelect = document.getElementById("refreshSelect");
  if (refreshSelect) {
    refreshSelect.addEventListener("change", function () {
      state.refreshMs = Number(refreshSelect.value) || 0;
      restartRefresh();
    });
  }

  function renderControls(data) {
    if (!data.control) return;
    var mode = data.control.autoMerge === "green" ? "green" : "off";
    var off = document.getElementById("autoMergeOff");
    var green = document.getElementById("autoMergeGreen");
    if (off && green) {
      off.classList.toggle("active", mode === "off");
      green.classList.toggle("active", mode === "green");
      document.getElementById("autoMergeState").textContent = mode;
      document.getElementById("autoMergeState").className = "pill " + (mode === "green" ? "warn" : "");
    }
  }
  function renderCrewProcesses(data) {
    var root = document.getElementById("crewProcesses");
    if (!root) return;
    root.replaceChildren();
    var procs = data.crew || [];
    var countEl = document.getElementById("crewCount");
    if (countEl) countEl.textContent = procs.filter(function (p) { return p.status !== "stopped"; }).length + " running";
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
      if (proc.status !== "stopped") {
        var stopButton = el("button", "btn actions", "Stop");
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
  }

  var crewMode = document.getElementById("crewMode");
  if (crewMode) {
    crewMode.addEventListener("change", function () {
      var mode = crewMode.value;
      document.getElementById("hoursField").style.display = mode === "shift" ? "" : "none";
      document.getElementById("checkField").style.display = mode === "repair" ? "" : "none";
    });
    document.getElementById("crewHoursPreset").addEventListener("change", function () {
      var preset = document.getElementById("crewHoursPreset").value;
      document.getElementById("crewHours").style.display = preset === "custom" ? "" : "none";
    });
    document.getElementById("crewStart").addEventListener("click", function () {
      var payload = { mode: crewMode.value };
      if (crewMode.value === "shift") {
        var preset = document.getElementById("crewHoursPreset").value;
        var hours = preset === "custom"
          ? Number(document.getElementById("crewHours").value)
          : Number(preset);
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
    var crewList = document.getElementById("crewProcesses");
    if (crewList) {
      crewList.addEventListener("click", function (event) {
        var target = event.target;
        if (!target || !target.dataset) return;
        if (target.dataset.crewStop) postAction("/api/crew/stop", { id: target.dataset.crewStop }, "Stopping crew " + target.dataset.crewStop + ".");
        if (target.dataset.crewLog) { state.crewId = target.dataset.crewLog; refreshCrewLog(state.crewId); }
      });
    }
  }
  var controls = document.getElementById("controlsSection");
  if (controls) {
    controls.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.dataset || !target.dataset.autoMerge) return;
      postAction("/api/control/auto-merge", { mode: target.dataset.autoMerge }, "Auto-merge set to " + target.dataset.autoMerge + ".");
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
    if (!target || !target.dataset) return;
    if (target.dataset.toggle) {
      var open = !state.expanded[target.dataset.toggle];
      state.expanded[target.dataset.toggle] = open;
      var details = document.querySelector('[data-details="' + target.dataset.toggle + '"]');
      if (details) details.classList.toggle("collapsed", !open);
      target.textContent = open ? "▾" : "▸";
      return;
    }
    if (target.dataset.requeue) {
      var run = state.data && state.data.selected ? state.data.selected : null;
      postAction("/api/requeue", { task: target.dataset.requeue, run: run }, "Requeued " + target.dataset.requeue + ".");
    }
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
    document.getElementById("issueSelect").addEventListener("change", function () { if (state.data) renderTracer(state.data); });
    document.getElementById("depSelect").addEventListener("change", function () { if (state.data) renderTracer(state.data); });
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
  // Interactive render hooks: crew list + auto-merge state refresh each poll.
  var __renderInteractive = render;
  render = function () {
    __renderInteractive();
    if (state.data) {
      renderControls(state.data);
      renderCrewProcesses(state.data);
    }
  };
`;

export function dashboardHtml(options: DashboardHtmlOptions = {}): string {
  const interactive = Boolean(options.interactive && options.token);
  const tokenMeta = interactive
    ? `<meta name="nightcoke-token" content="${escapeAttribute(options.token ?? "")}">`
    : "";
  const modeLabel = interactive ? "crew control room" : "read-only";

  const launcher = interactive
    ? `  <section id="controlsSection">
    <div class="section-head"><h2>Crew launcher</h2><span class="muted hint">Detached — keeps running even if you close this page</span></div>
    <div class="launcher">
      <div class="launcher-row">
        <div class="field"><label for="crewMode">Mode</label>
        <select id="crewMode">
          <option value="shift">Night shift (loop)</option>
          <option value="once">One cycle</option>
          <option value="repair">Repair a check</option>
        </select></div>
        <div class="field" id="hoursField"><label for="crewHoursPreset">Hours</label>
        <select id="crewHoursPreset">
          <option value="2">2h</option>
          <option value="4">4h</option>
          <option value="6" selected>6h</option>
          <option value="8">8h</option>
          <option value="12">12h</option>
          <option value="24">24h</option>
          <option value="custom">custom…</option>
        </select>
        <input id="crewHours" type="number" min="1" max="24" value="6" class="custom-hours" style="display:none"></div>
        <div class="field"><label for="crewTarget">Target</label>
        <input id="crewTarget" type="text" placeholder="(default config target)"></div>
        <div class="field" id="checkField" style="display:none"><label for="crewCheck">Check command</label>
        <input id="crewCheck" type="text" placeholder="npm test"></div>
        <div class="field inline"><label for="crewDryRun">Dry run</label>
        <input id="crewDryRun" type="checkbox"></div>
        <button id="crewStart" class="btn primary">Start crew</button>
      </div>
      <div class="launcher-row muted note">Shift runs until its hours expire or you stop it. One-cycle and repair processes finish on their own.</div>
    </div>
    <div class="row controls-row">
      <span class="control-label">Auto-merge green PRs:</span>
      <button id="autoMergeOff" class="btn seg" data-auto-merge="off">Off</button>
      <button id="autoMergeGreen" class="btn seg" data-auto-merge="green">Green only</button>
      <span id="autoMergeState" class="pill">off</span>
      <span class="muted">Manual merge always re-checks conflicts, CI, and candidate-bound SonarQube verification.</span>
    </div>
    <div id="actionStatus" class="detail" role="status" aria-live="polite"></div>
  </section>
`
    : "";

  const crewSection = interactive
    ? `  <section id="view-crew">
    <div class="section-head"><h2>Crew processes</h2><span id="crewCount" class="muted"></span></div>
    <div id="crewProcesses"><div class="empty">No detached crew processes running.</div></div>
  </section>
`
    : "";

  const prSection = `  <section id="view-prs">
    <div class="section-head"><h2>Pull requests</h2></div>
    <div id="pullRequests"><div class="empty">No watched pull requests yet.</div></div>
  </section>
`;

  const handoffSection = `  <section id="view-handoffs">
    <div class="section-head"><h2>Needs a human</h2></div>
    <div id="handoffs"><div class="empty">No handoffs needing review.</div></div>
  </section>
`;

  const tracersSection = `  <section id="view-tracers">
    <div class="section-head"><h2>Work tracers</h2><span class="muted">Pick an issue or dependency to trace its lifecycle</span></div>
    <div class="two-col">
      <div>
        <div id="issueTracer" class="tracer">
          <select id="issueSelect"><option value="">Select an issue…</option></select>
          <button id="issueRefresh" class="btn">Refresh</button>
        </div>
        <div id="issueStack" class="stack"><div class="empty">Select an issue to trace its lifecycle.</div></div>
      </div>
      <div>
        <div id="depTracer" class="tracer">
          <select id="depSelect"><option value="">Select a dependency…</option></select>
          <button id="depRefresh" class="btn">Refresh</button>
        </div>
        <div id="depStack" class="stack"><div class="empty">Select a dependency to trace its upgrade lifecycle.</div></div>
      </div>
    </div>
  </section>
`;

  const changesSection = `  <section id="view-changes">
    <div class="section-head"><h2>Changes to review</h2><span id="taskCount" class="muted"></span></div>
    <div id="changes"><div class="empty">No tasks yet.</div></div>
  </section>
`;

  const timelineSection = `  <section id="view-timeline">
    <div class="section-head"><h2>Timeline</h2></div>
    <div id="filters" class="filters">
      <button data-filter="all" class="active btn seg">All</button>
      <button data-filter="attempts" class="btn seg">Attempts</button>
      <button data-filter="failures" class="btn seg">Failures</button>
      <button data-filter="restarts" class="btn seg">Restarts</button>
      <button data-filter="verification" class="btn seg">Verification</button>
      <button data-filter="github" class="btn seg">GitHub</button>
    </div>
    <div id="timeline" class="timeline"><div class="empty">No events yet.</div></div>
  </section>
`;

  const reportSection = `  <section id="view-report">
    <div class="section-head"><h2>Morning report</h2></div>
    <pre id="report" class="pre">No morning report yet.</pre>
  </section>
`;

  const nav = interactive
    ? `  <nav class="sidebar">
    <div class="brand"><span class="logo">☕</span><span><span class="brand-text">NightCoke</span><span class="brand-sub">crew control room</span></span></div>
    <div class="nav-group">
      <div class="nav-group-title">Overview</div>
      <button class="nav-btn active" data-view="overview"><span class="ic">◈</span>Home</button>
      <button class="nav-btn" data-view="timeline"><span class="ic">≣</span>Timeline</button>
      <button class="nav-btn" data-view="report"><span class="ic">☰</span>Report</button>
    </div>
    <div class="nav-group">
      <div class="nav-group-title">Work</div>
      <button class="nav-btn" data-view="changes"><span class="ic">▤</span>Changes <span id="navTasks" class="nav-badge" style="display:none"></span></button>
      <button class="nav-btn" data-view="prs"><span class="ic">⇅</span>Pull requests <span id="navPrs" class="nav-badge" style="display:none"></span></button>
      <button class="nav-btn" data-view="handoffs"><span class="ic">⚠</span>Needs a human <span id="navHandoffs" class="nav-badge" style="display:none"></span></button>
      <button class="nav-btn" data-view="tracers"><span class="ic">⌖</span>Tracers</button>
    </div>
    <div class="nav-group">
      <div class="nav-group-title">Run</div>
      <button class="nav-btn" data-view="crew"><span class="ic">⚙</span>Crew <span id="navCrew" class="nav-badge ok" style="display:none"></span></button>
    </div>
    <div class="sidebar-foot">Bound to 127.0.0.1 · actions are token-authenticated</div>
  </nav>
`
    : "";

  const sidebarLayout = interactive
    ? `<div class="layout">
  ${nav}
  <div class="main">
    <div class="content">
      <section id="view-overview" class="active">
        ${launcher}
        <div class="section-head"><h2>Home · at a glance</h2></div>
        <div id="hero" class="hero"><div class="empty">Loading…</div></div>
        <div id="glance" class="cards"><div class="empty">Loading…</div></div>
        <div class="home-grid">
          <div>
            <div class="section-head"><h2>Needs a human</h2></div>
            <div id="homeHandoffs"><div class="empty">No handoffs needing review.</div></div>
          </div>
          <div>
            <div class="section-head"><h2>Ready to merge</h2></div>
            <div id="homeReady"><div class="empty">No PRs ready to merge.</div></div>
          </div>
        </div>
        <div class="section-head"><h2>Latest activity</h2></div>
        <div id="homeActivity" class="home-activity"><div class="empty">No events yet.</div></div>
      </section>
      ${crewSection}
      ${prSection}
      ${handoffSection}
      ${tracersSection}
      ${changesSection}
      ${timelineSection}
      ${reportSection}
    </div>
  </div>
</div>`
    : `<div class="content">
      <section id="view-overview" class="active">
        <div class="section-head"><h2>Home · at a glance</h2></div>
        <div id="hero" class="hero"><div class="empty">Loading…</div></div>
        <div id="glance" class="cards"><div class="empty">Loading…</div></div>
        <div class="home-grid">
          <div>
            <div class="section-head"><h2>Needs a human</h2></div>
            <div id="homeHandoffs"><div class="empty">No handoffs needing review.</div></div>
          </div>
          <div>
            <div class="section-head"><h2>Ready to merge</h2></div>
            <div id="homeReady"><div class="empty">No PRs ready to merge.</div></div>
          </div>
        </div>
        <div class="section-head"><h2>Latest activity</h2></div>
        <div id="homeActivity" class="home-activity"><div class="empty">No events yet.</div></div>
      </section>
      ${prSection}
      ${handoffSection}
      ${tracersSection}
      ${changesSection}
      ${timelineSection}
      ${reportSection}
    </div>`;

  const script = BASE_SCRIPT.replace("__INTERACTIVE__", interactive ? "true" : "false")
    + (interactive ? INTERACTIVE_SCRIPT : "");

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
${tokenMeta}
<title>NightCoke ${interactive ? "crew control room" : "dashboard"}</title>
<style>
  :root {
    color-scheme: dark;
    --bg:#0a0e14; --bg-soft:#0f141b; --panel:#121821; --panel-2:#171f2a;
    --line:#232c39; --line-soft:#1b2430;
    --text:#e7edf5; --muted:#8b98a9; --faint:#5d6b7d;
    --ok:#34d399; --warn:#fbbf24; --bad:#f87171;
    --accent:#38bdf8; --accent-2:#a78bfa; --accent-soft:rgba(56,189,248,.10);
    --success-soft:rgba(52,211,153,.12); --danger-soft:rgba(248,113,113,.12); --warn-soft:rgba(251,191,36,.12);
    --shadow:0 4px 14px rgba(0,0,0,.35);
    --radius:12px;
    --mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
  }
  :root[data-theme="light"] {
    color-scheme: light;
    --bg:#f4f6f9; --bg-soft:#ffffff; --panel:#ffffff; --panel-2:#f2f4f8;
    --line:#d6dbe3; --line-soft:#e4e8ee;
    --text:#1c2430; --muted:#5b6b7c; --faint:#8494a6;
    --ok:#16a34a; --warn:#b45309; --bad:#dc2626;
    --accent:#0284c7; --accent-2:#7c3aed; --accent-soft:rgba(2,132,199,.08);
    --success-soft:rgba(22,163,74,.1); --danger-soft:rgba(220,38,38,.08); --warn-soft:rgba(180,83,9,.1);
    --shadow:0 1px 4px rgba(20,30,45,.08);
    --radius:12px;
  }
  * { box-sizing:border-box; }
  html,body { height:100%; }
  body { margin:0; font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Inter,Roboto,sans-serif; background:var(--bg); color:var(--text); line-height:1.5; -webkit-font-smoothing:antialiased; }
  a { color:var(--accent); text-decoration:none; }
  a:hover { text-decoration:underline; }
  .layout { display:flex; min-height:100vh; }
  /* ---- sidebar ---- */
  .sidebar { width:232px; flex-shrink:0; background:var(--bg-soft); border-right:1px solid var(--line); padding:16px 12px; display:flex; flex-direction:column; gap:2px; overflow-y:auto; position:sticky; top:0; height:100vh; }
  .sidebar .brand { display:flex; align-items:center; gap:10px; padding:4px 8px 18px; }
  .sidebar .brand .logo { width:30px; height:30px; border-radius:8px; background:linear-gradient(135deg,var(--accent),var(--accent-2)); display:flex; align-items:center; justify-content:center; font-size:15px; color:#fff; box-shadow:0 2px 8px rgba(56,189,248,.35); }
  .sidebar .brand .brand-text { font-weight:700; font-size:15px; letter-spacing:.2px; }
  .sidebar .brand .brand-sub { font-size:10.5px; color:var(--faint); display:block; font-weight:500; }
  .nav-group { margin-top:6px; }
  .nav-group-title { font-size:10px; text-transform:uppercase; letter-spacing:.1em; color:var(--faint); padding:6px 8px; }
  .sidebar .nav-btn { display:flex; align-items:center; gap:10px; padding:8px 10px; border:0; background:transparent; color:var(--muted); font:inherit; font-size:13px; border-radius:8px; cursor:pointer; text-align:left; width:100%; transition:background .12s,color .12s; }
  .sidebar .nav-btn:hover { background:var(--accent-soft); color:var(--text); }
  .sidebar .nav-btn.active { background:var(--accent-soft); color:var(--accent); font-weight:600; }
  .sidebar .nav-btn .ic { width:18px; text-align:center; flex-shrink:0; font-size:14px; }
  .sidebar .nav-badge { margin-left:auto; font-size:10.5px; padding:1px 7px; border-radius:999px; background:var(--danger-soft); color:var(--bad); font-weight:600; }
  .sidebar .nav-badge.warn { background:var(--warn-soft); color:var(--warn); }
  .sidebar .nav-badge.ok { background:var(--success-soft); color:var(--ok); }
  .sidebar-foot { margin-top:auto; padding:10px 8px; font-size:11px; color:var(--faint); border-top:1px solid var(--line-soft); }
  .main { flex:1; display:flex; flex-direction:column; min-width:0; }
  /* ---- topbar ---- */
  .topbar { display:flex; flex-wrap:wrap; align-items:center; gap:10px; padding:12px 22px; border-bottom:1px solid var(--line); background:var(--bg-soft); position:sticky; top:0; z-index:10; backdrop-filter:blur(8px); }
  .topbar h1 { font-size:17px; margin:0; font-weight:650; }
  .topbar .spacer { flex:1; }
  .topbar .live { font-size:11px; color:var(--faint); font-family:var(--mono); }
  .topbar label { display:inline; margin:0; color:var(--faint); font-size:11px; }
  .content { flex:1; overflow-y:auto; padding:20px 22px; max-width:1400px; width:100%; margin:0 auto; }
  .content section { display:none; background:var(--panel); border:1px solid var(--line); border-radius:var(--radius); padding:18px; margin-bottom:18px; box-shadow:var(--shadow); }
  .content section.active { display:block; }
  .section-head { display:flex; align-items:center; gap:10px; flex-wrap:wrap; margin-bottom:14px; }
  .section-head h2 { font-size:12px; margin:0; text-transform:uppercase; letter-spacing:.08em; color:var(--muted); font-weight:650; }
  .section-head .hint { font-size:11.5px; color:var(--faint); }
  h1 { font-size:17px; margin:0; }
  label { color:var(--muted); font-size:11.5px; margin-bottom:4px; display:block; }
  select, button, input { background:var(--panel-2); color:var(--text); border:1px solid var(--line); border-radius:8px; padding:6px 10px; font:inherit; font-size:13px; }
  select:focus, button:focus, input:focus { outline:2px solid var(--accent-soft); outline-offset:1px; border-color:var(--accent); }
  button { cursor:pointer; transition:background .12s,border-color .12s; }
  button:hover { border-color:var(--accent); }
  button:disabled { opacity:.45; cursor:not-allowed; }
  .btn { border:1px solid var(--line); background:var(--panel-2); }
  .btn.primary { background:linear-gradient(135deg,var(--accent),var(--accent-2)); border-color:transparent; color:#fff; font-weight:600; box-shadow:0 2px 10px rgba(56,189,248,.3); }
  .btn.primary:hover { filter:brightness(1.08); }
  .btn.seg.active { border-color:var(--accent); color:var(--accent); background:var(--accent-soft); }
  input[type="checkbox"] { width:auto; }
  /* ---- launcher ---- */
  .launcher { display:grid; gap:10px; }
  .launcher-row { display:flex; flex-wrap:wrap; gap:10px; align-items:flex-end; }
  .launcher-row .field { display:flex; flex-direction:column; }
  .launcher-row .field.inline { flex-direction:row; align-items:center; gap:6px; }
  .launcher-row .field.inline label { margin:0; }
  .launcher-row input[type="text"], .launcher-row input[type="number"] { min-width:150px; }
  .launcher-row input.custom-hours { width:80px; min-width:0; }
  .controls-row { gap:10px; margin-top:14px; align-items:center; }
  .control-label { font-size:12.5px; color:var(--muted); }
  .note { font-size:11.5px; color:var(--faint); }
  .muted { color:var(--muted); }
  /* ---- cards / glance ---- */
  .cards { display:grid; grid-template-columns:repeat(auto-fit,minmax(150px,1fr)); gap:12px; }
  .card { background:var(--panel-2); border:1px solid var(--line); border-radius:10px; padding:12px 14px; }
  .card .label { color:var(--muted); font-size:10px; text-transform:uppercase; letter-spacing:.08em; font-weight:600; }
  .card .value { font-size:20px; margin-top:4px; word-break:break-word; font-weight:700; font-family:var(--mono); }
  .card.clickable { cursor:pointer; transition:border-color .12s, transform .12s, box-shadow .12s; }
  .card.clickable:hover { border-color:var(--accent); transform:translateY(-2px); box-shadow:0 4px 12px rgba(56,189,248,.15); }
  .card .value.big { font-size:26px; }
  .card .sub { font-size:11px; color:var(--faint); margin-top:2px; }
  .card.tone-ok { border-color:color-mix(in srgb,var(--ok) 35%,var(--line)); }
  .card.tone-bad { border-color:color-mix(in srgb,var(--bad) 45%,var(--line)); }
  .card.tone-ok .value { color:var(--ok); }
  .card.tone-bad .value { color:var(--bad); }
  .card .value::before { content:""; display:inline-block; width:7px; height:7px; border-radius:50%; margin-right:6px; vertical-align:middle; background:var(--faint); }
  .card.tone-ok .value::before { background:var(--ok); box-shadow:0 0 6px var(--ok); }
  .card.tone-bad .value::before { background:var(--bad); box-shadow:0 0 6px var(--bad); }
  .hero { background:linear-gradient(135deg,var(--accent-soft),transparent 70%),var(--panel); border:1px solid var(--line); border-radius:var(--radius); padding:16px 18px; margin-bottom:14px; display:flex; flex-wrap:wrap; gap:18px; align-items:center; }
  .hero .hero-run { font-size:16px; font-weight:650; font-family:var(--mono); }
  .hero .hero-meta { color:var(--muted); font-size:12px; }
  .hero .hero-meta span { margin-right:16px; }
  .home-grid { display:grid; grid-template-columns:1fr 1fr; gap:18px; margin-top:16px; }
  .home-grid .section-head { margin-bottom:8px; }
  .home-activity { margin-top:8px; }
  .home-activity .row { padding:6px 0; border-top:1px solid var(--line-soft); font-size:12px; align-items:baseline; }
  .home-activity .row:first-child { border-top:0; }
  .home-list-item { display:flex; gap:8px; align-items:center; padding:7px 0; border-top:1px solid var(--line-soft); font-size:12.5px; }
  .home-list-item:first-child { border-top:0; }
  /* ---- items / lists ---- */
  .item { border-top:1px solid var(--line-soft); padding:10px 0; }
  .item:first-child { border-top:0; }
  .item-head { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .item-head .toggle { border:0; background:transparent; color:var(--faint); padding:0 2px; font-size:13px; line-height:1; }
  .item-head .toggle:hover { color:var(--text); }
  .item-details { overflow:hidden; padding-top:8px; }
  .item-details.collapsed { display:none; }
  .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  /* ---- pills / status ---- */
  .pill { font-size:10.5px; padding:2px 9px; border-radius:999px; border:1px solid var(--line); color:var(--muted); white-space:nowrap; font-weight:600; }
  .pill.ok { border-color:transparent; color:var(--ok); background:var(--success-soft); }
  .pill.bad { border-color:transparent; color:var(--bad); background:var(--danger-soft); }
  .pill.warn { border-color:transparent; color:var(--warn); background:var(--warn-soft); }
  .pill.running { border-color:transparent; color:var(--ok); background:var(--success-soft); }
  .pill.running::before, .pill.ok::before { content:""; display:inline-block; width:6px; height:6px; border-radius:50%; background:currentColor; margin-right:5px; vertical-align:middle; }
  .pill.stopping { border-color:transparent; color:var(--warn); background:var(--warn-soft); }
  .detail { color:var(--muted); font-size:12px; margin-top:4px; word-break:break-word; }
  .detail.error { color:var(--bad); }
  .mono { font-family:var(--mono); font-size:12px; }
  /* ---- timeline ---- */
  .timeline { max-height:520px; overflow:auto; }
  .event { display:grid; grid-template-columns:200px 180px 1fr; gap:8px; padding:6px 0; border-top:1px solid var(--line-soft); font-size:12px; align-items:baseline; }
  .event:first-child { border-top:0; }
  .event .ts { color:var(--faint); }
  .event .type { color:var(--accent-2); font-weight:600; }
  .pre { white-space:pre-wrap; font-family:var(--mono); font-size:12px; color:var(--muted); max-height:560px; overflow:auto; background:var(--panel-2); border:1px solid var(--line); border-radius:8px; padding:12px; }
  .filters { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:12px; }
  .empty { color:var(--faint); padding:10px 0; font-size:12.5px; }
  /* ---- crew processes ---- */
  .proc-card { border:1px solid var(--line); border-radius:10px; padding:12px; margin-bottom:10px; background:var(--panel-2); }
  .proc-log { max-height:180px; overflow:auto; white-space:pre-wrap; font-family:var(--mono); font-size:11px; color:var(--muted); margin-top:8px; background:var(--bg); border:1px solid var(--line); border-radius:8px; padding:8px; }
  .tracer { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .tracer select { flex:1; min-width:180px; }
  .stack { margin-top:10px; }
  .stack .row { padding:6px 0; border-top:1px solid var(--line-soft); align-items:baseline; }
  .stack .row:first-child { border-top:0; }
  .two-col { display:grid; grid-template-columns:1fr 1fr; gap:18px; }
  .sonar-embed { margin-top:10px; border:1px solid var(--line); border-radius:10px; overflow:hidden; }
  .sonar-embed .embed-bar { display:flex; align-items:center; gap:8px; padding:7px 10px; font-size:11px; color:var(--muted); background:var(--panel-2); border-bottom:1px solid var(--line); }
  .sonar-embed iframe { width:100%; height:400px; border:0; display:block; background:#fff; }
  .stack .row .ts { color:var(--faint); }
  .stack .row .type { color:var(--accent-2); }
  /* ---- scrollbar ---- */
  ::-webkit-scrollbar { width:9px; height:9px; }
  ::-webkit-scrollbar-thumb { background:var(--line); border-radius:6px; }
  ::-webkit-scrollbar-track { background:transparent; }
  @media (max-width:900px) {
    .layout { flex-direction:column; }
    .sidebar { width:100%; height:auto; position:static; flex-direction:row; overflow-x:auto; border-right:0; border-bottom:1px solid var(--line); padding:8px; }
    .sidebar .brand, .sidebar-foot, .nav-group-title { display:none; }
    .two-col { grid-template-columns:1fr; }
  }
  @media (max-width:760px) { .event { grid-template-columns:1fr; } }
</style>
</head>
<body>
<header class="topbar">
  <h1>NightCoke <span class="muted" style="font-weight:400;font-size:14px">· ${modeLabel}</span></h1>
  <div class="spacer"></div>
  <label for="runSelect" style="display:inline;margin:0 4px 0 0">Run</label>
  <select id="runSelect"></select>
  ${interactive ? `
  <label for="refreshSelect" style="display:inline;margin:0 4px 0 8px">Refresh</label>
  <select id="refreshSelect">
    <option value="1000">1s</option>
    <option value="3000" selected>3s</option>
    <option value="5000">5s</option>
    <option value="10000">10s</option>
    <option value="30000">30s</option>
    <option value="0">off</option>
  </select>
  <button id="themeToggle" class="btn" title="Toggle light/dark theme">🌓</button>` : ""}
  <span id="live" class="live mono"></span>
</header>
${sidebarLayout}
<script>
(function () {
${script}
  refresh();
  if (interactive) restartRefresh();
  else setInterval(refresh, 3000);
})();
</script>
</body>
</html>`;
}
