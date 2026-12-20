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
  var state = { selected: null, project: null, filter: "all", prFilter: "all", data: null, busy: false, busyAction: null, toastTimer: null, crewId: null, refreshMs: 3000, timer: null, expanded: {} };
  var interactive = __INTERACTIVE__;
  var tokenMeta = document.querySelector('meta[name="nightcoke-token"]');
  var actionToken = tokenMeta ? tokenMeta.getAttribute("content") || "" : "";

  function el(tag, className, text) {
    var node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function kpi(label, value, icon, tone, view) {
    var node = el("div", "kpi" + (tone ? " tone-" + tone : "") + (view ? " clickable" : ""));
    if (view) node.dataset.view = view;
    node.appendChild(el("div", "kpi-ic", icon));
    var body = el("div", "kpi-body");
    body.appendChild(el("div", "kpi-label", label));
    body.appendChild(el("div", "kpi-value mono", value));
    node.appendChild(body);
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
  function activateView(name) {
    if (!document.getElementById("view-" + name)) return;
    Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (tab) {
      tab.classList.toggle("active", tab.dataset.view === name);
    });
    Array.prototype.forEach.call(document.querySelectorAll(".view"), function (sec) {
      sec.classList.toggle("active", sec.id === "view-" + name);
    });
    try { localStorage.setItem("nightcoke-view", name); } catch (error) {}
  }
  Array.prototype.forEach.call(document.querySelectorAll(".tab"), function (tab) {
    tab.addEventListener("click", function () { activateView(tab.dataset.view); });
  });
  try {
    var savedView = localStorage.getItem("nightcoke-view");
    if (savedView && document.getElementById("view-" + savedView)) activateView(savedView);
  } catch (error) {}
  var prFilterBar = document.getElementById("prFilters");
  if (prFilterBar) {
    prFilterBar.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var filterButton = target.closest("[data-pr-filter]");
      if (!filterButton) return;
      state.prFilter = filterButton.dataset.prFilter || "all";
      Array.prototype.forEach.call(prFilterBar.querySelectorAll("[data-pr-filter]"), function (button) {
        button.classList.toggle("active", button === filterButton);
      });
      if (state.data) renderPullRequests(state.data);
    });
  }
  var glanceRoot = document.getElementById("glance");
  if (glanceRoot) {
    glanceRoot.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.closest) return;
      var node = target.closest("[data-view]");
      if (node && glanceRoot.contains(node)) activateView(node.dataset.view);
    });
  }
  function appendInline(parent, text) {
    var value = String(text === undefined || text === null ? "" : text);
    var pattern = /(\\*\\*[^*]+\\*\\*|\`[^\`]+\`|\\[[^\\]]+\\]\\([^)]+\\)|https?:\\/\\/[^\\s)]+)/g;
    var last = 0;
    var match;
    while ((match = pattern.exec(value)) !== null) {
      if (match.index > last) parent.appendChild(document.createTextNode(value.slice(last, match.index)));
      var token = match[0];
      if (token.indexOf("**") === 0) {
        parent.appendChild(el("strong", "", token.slice(2, -2)));
      } else if (token.charAt(0) === "\`") {
        parent.appendChild(el("code", "", token.slice(1, -1)));
      } else if (token.charAt(0) === "[") {
        var md = token.match(/^\\[([^\\]]+)\\]\\(([^)]+)\\)$/);
        if (md && /^https?:\\/\\//i.test(md[2])) {
          var anchor = el("a", "", md[1]);
          anchor.href = md[2];
          anchor.target = "_blank";
          anchor.rel = "noreferrer";
          parent.appendChild(anchor);
        } else if (md) {
          parent.appendChild(document.createTextNode(md[1]));
        }
      } else {
        var url = token.replace(/[.,;:]+$/, "");
        var trail = token.slice(url.length);
        var link = el("a", "md-url", url);
        link.href = url;
        link.target = "_blank";
        link.rel = "noreferrer";
        parent.appendChild(link);
        if (trail) parent.appendChild(document.createTextNode(trail));
      }
      last = match.index + token.length;
    }
    if (last < value.length) parent.appendChild(document.createTextNode(value.slice(last)));
  }
  function renderMarkdown(root, source) {
    root.replaceChildren();
    var lines = String(source || "").replace(/\\r\\n?/g, "\\n").split("\\n");
    var i = 0;
    var currentList = null;
    function closeList() { currentList = null; }
    while (i < lines.length) {
      var line = lines[i];
      if (/^\\s*\`\`\`/.test(line)) {
        closeList();
        var codeLines = [];
        i += 1;
        while (i < lines.length && !/^\\s*\`\`\`/.test(lines[i])) { codeLines.push(lines[i]); i += 1; }
        i += 1;
        root.appendChild(el("pre", "md-code", codeLines.join("\\n")));
        continue;
      }
      if (/^\\s*\\|/.test(line) && i + 1 < lines.length && /^\\s*\\|?\\s*:?-{2,}/.test(lines[i + 1])) {
        closeList();
        var table = el("table", "md-table");
        var headers = line.trim().replace(/^\\|/, "").replace(/\\|$/, "").split("|").map(function (cell) { return cell.trim(); });
        var thead = el("thead");
        var headRow = el("tr");
        headers.forEach(function (cell) {
          var th = el("th");
          appendInline(th, cell);
          headRow.appendChild(th);
        });
        thead.appendChild(headRow);
        table.appendChild(thead);
        var tbody = el("tbody");
        i += 2;
        while (i < lines.length && /^\\s*\\|/.test(lines[i])) {
          var cells = lines[i].trim().replace(/^\\|/, "").replace(/\\|$/, "").split("|").map(function (cell) { return cell.trim(); });
          var row = el("tr");
          cells.forEach(function (cell) {
            var td = el("td");
            appendInline(td, cell);
            row.appendChild(td);
          });
          tbody.appendChild(row);
          i += 1;
        }
        table.appendChild(tbody);
        root.appendChild(table);
        continue;
      }
      var heading = line.match(/^(#{1,4})\\s+(.*)$/);
      if (heading) {
        closeList();
        var level = heading[1].length;
        var headingEl = document.createElement("h" + level);
        headingEl.className = "md-h md-h" + level;
        appendInline(headingEl, heading[2].trim());
        root.appendChild(headingEl);
        i += 1;
        continue;
      }
      var listItem = line.match(/^(\\s*)[-*]\\s+(.*)$/);
      if (listItem) {
        if (!currentList) {
          currentList = el("ul", "md-list");
          root.appendChild(currentList);
        }
        var item = el("li", listItem[1].length >= 2 ? "md-sub" : "");
        appendInline(item, listItem[2]);
        currentList.appendChild(item);
        i += 1;
        continue;
      }
      if (!line.trim()) { closeList(); i += 1; continue; }
      if (/^\\s*-{3,}\\s*$/.test(line)) {
        closeList();
        root.appendChild(el("hr", "md-hr"));
        i += 1;
        continue;
      }
      closeList();
      var paraLines = [line];
      i += 1;
      while (i < lines.length && lines[i].trim() && !/^(#{1,4})\\s+/.test(lines[i]) && !/^(\\s*)[-*]\\s+/.test(lines[i]) && !/^\\s*\\|/.test(lines[i]) && !/^\\s*\`\`\`/.test(lines[i])) {
        paraLines.push(lines[i]);
        i += 1;
      }
      var para = el("p", "md-p");
      appendInline(para, paraLines.join(" "));
      root.appendChild(para);
    }
    if (!root.childNodes.length) root.appendChild(el("div", "empty", "No morning report yet."));
  }
  function prMatchesFilter(pr, filter) {
    if (!filter || filter === "all") return true;
    var decision = String(pr.mergeDecision || "");
    var isOpen = (pr.state || "open") === "open";
    if (filter === "ready") return isOpen && decision.indexOf("ready") === 0;
    if (filter === "merged") return pr.state === "merged" || decision.indexOf("merged") === 0;
    if (filter === "waiting") return decision.indexOf("waiting") === 0;
    if (filter === "blocked") return /^(blocked|not watched|draft)/.test(decision);
    if (filter === "closed") return pr.state === "closed" && decision.indexOf("merged") !== 0;
    return true;
  }
  function renderPullRequests(data) {
    var root = document.getElementById("pullRequests");
    root.replaceChildren();
    var st = data.state;
    var allPrs = st && st.pullRequests ? st.pullRequests : [];
    var prs = allPrs.filter(function (pr) { return prMatchesFilter(pr, state.prFilter); });
    var countEl = document.getElementById("prFilterCount");
    if (countEl) countEl.textContent = allPrs.length ? prs.length + " of " + allPrs.length : "";
    if (!allPrs.length) { root.appendChild(el("div", "empty", "No watched pull requests yet.")); return; }
    if (!prs.length) { root.appendChild(el("div", "empty", "No pull requests match this filter.")); return; }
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
        var merging = state.busyAction === "merge:" + pr.number;
        var mergeButton = el("button", "btn actions" + (merging ? " busy" : ""), merging ? "⏳ Merging…" : "Merge PR #" + pr.number);
        mergeButton.type = "button";
        mergeButton.dataset.merge = String(pr.number);
        mergeButton.disabled = state.busy;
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
        var requeuing = state.busyAction === "requeue:" + task.id;
        var requeueButton = el("button", "btn actions" + (requeuing ? " busy" : ""), requeuing ? "⏳ Requeue…" : "Requeue");
        requeueButton.type = "button";
        requeueButton.dataset.requeue = task.id;
        requeueButton.disabled = state.busy;
        requeueButton.title = "Requeue: clear this handoff and retry the task from the current codebase with fresh attempts.";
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
    var intaskOpen = Boolean(state.expanded[task.id]);
    var head = el("div", "item-head");
    if (interactive) {
      var toggle = el("button", "toggle", intaskOpen ? "▾" : "▸");
      toggle.type = "button";
      toggle.dataset.toggle = task.id;
      toggle.title = intaskOpen ? "Collapse details" : "Expand details";
      head.appendChild(toggle);
    }
    head.appendChild(el("strong", "", task.name));
    var kind = task.kind || "dependency";
    head.appendChild(el("span", "pill", kind));
    head.appendChild(el("span", statusPill(task.status), task.status));
    head.appendChild(el("span", "muted mono", task.current + " -> " + task.latest));
    head.appendChild(el("span", "muted mono", "attempts=" + task.attempts));
    if (interactive && task.status === "needs_attention") {
      var requeuing = state.busyAction === "requeue:" + task.id;
      var requeueButton = el("button", "btn" + (requeuing ? " busy" : ""), requeuing ? "⏳ Requeue…" : "Requeue");
      requeueButton.type = "button";
      requeueButton.dataset.requeue = task.id;
      requeueButton.disabled = state.busy;
      requeueButton.title = "Requeue: clear this handoff and retry the task from the current codebase with fresh attempts.";
      head.appendChild(requeueButton);
    }
    item.appendChild(head);
    var detailsBox = el("div", state.expanded[task.id] ? "item-details" : "item-details collapsed");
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
      detailsBox.appendChild(el("div", "detail", "failed step: " + h.failedStep + (h.command ? " · command: " + h.command : "") + (h.exitCode !== undefined && h.exitCode !== null ? " · exit " + h.exitCode : "")));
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
    var countEl = document.getElementById("taskCount");
    if (countEl) countEl.textContent = tasks.length + " task(s)";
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
    if (hero) {
      hero.replaceChildren();
      var blob = el("div", "hero-blob");
      blob.setAttribute("aria-hidden", "true");
      hero.appendChild(blob);
      if (!st) {
        hero.appendChild(el("span", "chip chip-idle", "No active checkpoint"));
        hero.appendChild(el("div", "hero-title", "Start a crew to begin"));
        hero.appendChild(el("div", "hero-meta", "Use the crew launcher or run pnpm night-shift."));
      } else {
        var runningCrews = (data.crew || []).filter(function (c) { return c.status !== "stopped"; }).length;
        var top = el("div", "hero-top");
        top.appendChild(el("span", "chip " + (runningCrews ? "chip-run" : "chip-idle"), runningCrews ? "● Crew running" : "○ Crew idle"));
        if (data.control) top.appendChild(el("span", "chip", "auto-merge " + data.control.autoMerge));
        hero.appendChild(top);
        hero.appendChild(el("div", "hero-title mono", st.runId));
        var meta = el("div", "hero-meta");
        var pairs = [
          ["cycle", String(st.cycle !== undefined && st.cycle !== null ? st.cycle : "?")],
          ["started", st.startedAt || "?"],
          ["heartbeat", st.heartbeatAt || "?"],
          ["target", st.targetDir || "?"]
        ];
        pairs.forEach(function (pair) {
          var item = el("div", "hero-meta-item");
          item.appendChild(el("span", "hero-meta-k", pair[0]));
          item.appendChild(el("span", "hero-meta-v mono", pair[1]));
          meta.appendChild(item);
        });
        hero.appendChild(meta);
      }
    }
    var glance = document.getElementById("glance");
    if (glance) {
      glance.replaceChildren();
      if (!st) {
        glance.appendChild(el("div", "empty", "No data yet."));
      } else {
        var tasks = st.tasks || [];
        var verified = tasks.filter(function (t) { return t.status === "verified"; }).length;
        var failed = tasks.filter(function (t) { return t.status === "failed"; }).length;
        var needs = tasks.filter(function (t) { return t.status === "needs_attention"; }).length;
        var queued = tasks.filter(function (t) { return t.status === "pending"; }).length;
        var prs = st.pullRequests || [];
        var openPrs = prs.filter(function (p) { return p.state === "open"; }).length;
        var readyPrs = prs.filter(function (p) { return p.state === "open" && String(p.mergeDecision || "").indexOf("ready") === 0; }).length;
        var activeCrews = (data.crew || []).filter(function (c) { return c.status !== "stopped"; }).length;
        glance.appendChild(kpi("Verified", verified, "✓", "ok", "changes"));
        glance.appendChild(kpi("Failed", failed, "✕", failed > 0 ? "bad" : "", "changes"));
        glance.appendChild(kpi("Needs a human", needs, "⚠", needs > 0 ? "warn" : "", "handoffs"));
        glance.appendChild(kpi("Queued", queued, "◔", "", "changes"));
        glance.appendChild(kpi("Crews running", activeCrews, "⚙", activeCrews > 0 ? "ok" : "", interactive ? "crew" : ""));
        glance.appendChild(kpi("Open PRs", openPrs, "⇅", "", "prs"));
        glance.appendChild(kpi("Ready to merge", readyPrs, "⚡", readyPrs > 0 ? "ok" : "", "prs"));
        if (data.github && data.github.repo) glance.appendChild(kpi("GitHub", data.github.repo, "◈", "", "prs"));
      }
    }
    var homeHandoffs = document.getElementById("homeHandoffs");
    if (homeHandoffs) {
      homeHandoffs.replaceChildren();
      if (st) {
        var handoffs = (st.tasks || []).filter(function (t) { return t.status === "needs_attention"; });
        if (!handoffs.length) homeHandoffs.appendChild(el("div", "empty", "No handoffs needing review."));
        handoffs.slice(0, 4).forEach(function (task) {
          var row = el("div", "home-list-item");
          row.appendChild(el("span", statusPill(task.status), "⚠"));
          row.appendChild(el("strong", "", task.name));
          var reason = task.handoff && task.handoff.reason ? task.handoff.reason : (task.error || "");
          row.appendChild(el("span", "detail", String(reason).slice(0, 90)));
          homeHandoffs.appendChild(row);
        });
      }
    }
    var homeReady = document.getElementById("homeReady");
    if (homeReady) {
      homeReady.replaceChildren();
      if (st) {
        var ready = (st.pullRequests || []).filter(function (p) { return p.state === "open" && String(p.mergeDecision || "").indexOf("ready") === 0; });
        if (!ready.length) homeReady.appendChild(el("div", "empty", "No PRs ready to merge."));
        ready.slice(0, 4).forEach(function (pr) {
          var row = el("div", "home-list-item");
          row.appendChild(el("span", "pill ok", "ready"));
          row.appendChild(el("strong", "", "#" + pr.number + " " + (pr.title || "")));
          homeReady.appendChild(row);
        });
      }
    }
    var homeActivity = document.getElementById("homeActivity");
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
    renderPullRequests(data);
    renderHandoffs(data);
    renderTracer(data);
    renderChanges(data);
    renderTimeline(data);
    var reportNode = document.getElementById("report");
    if (reportNode) {
      if (data.report) {
        renderMarkdown(reportNode, data.report);
      } else {
        document.getElementById("report").textContent = "No morning report yet.";
      }
    }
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
    var projectSelect = document.getElementById("projectSelect");
    if (projectSelect && data.projects) {
      var projectSignature = data.projects.map(function (p) {
        return [p.id, p.name, p.targetDir || "", p.stack || ""].join("|");
      }).join("\\n");
      if (projectSelect.dataset.signature !== projectSignature) {
        projectSelect.replaceChildren();
        data.projects.forEach(function (project) {
          var option = document.createElement("option");
          option.value = project.id;
          option.textContent = project.name + (project.stack ? " · " + project.stack : "");
          projectSelect.appendChild(option);
        });
        projectSelect.dataset.signature = projectSignature;
      }
      if (data.project && data.project.id) {
        state.project = data.project.id;
        try { localStorage.setItem("nightcoke-project", state.project); } catch (error) {}
      }
      projectSelect.value = state.project || "";
    }
    var targetInput = document.getElementById("crewTarget");
    if (targetInput && data.project && data.project.targetDir && !targetInput.value) {
      targetInput.placeholder = data.project.targetDir;
    }
  }
  async function refresh() {
    try {
      var params = [];
      if (state.selected) params.push("run=" + encodeURIComponent(state.selected));
      if (state.project) params.push("project=" + encodeURIComponent(state.project));
      var response = await fetch("/api/run" + (params.length ? "?" + params.join("&") : ""));
      if (response.status === 404 && state.project) {
        state.project = null;
        try { localStorage.removeItem("nightcoke-project"); } catch (error) {}
        return refresh();
      }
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
      var query = "?id=" + encodeURIComponent(id);
      if (state.project) query += "&project=" + encodeURIComponent(state.project);
      var response = await fetch("/api/crew" + query);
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
  function setBusyIndicator(active, label) {
    var indicator = document.getElementById("busyIndicator");
    if (indicator) {
      indicator.style.display = active ? "inline-flex" : "none";
      var labelNode = document.getElementById("busyLabel");
      if (labelNode) labelNode.textContent = label || "Working…";
    }
    var startButton = document.getElementById("crewStart");
    if (startButton) {
      startButton.disabled = Boolean(state.busy);
      startButton.textContent = state.busyAction === "crew-start" ? "⏳ Starting…" : "Start crew";
    }
  }
  function busyLabelFor(actionKey) {
    if (actionKey === "crew-start") return "Starting crew…";
    if (actionKey === "auto-merge") return "Updating auto-merge…";
    if (actionKey && actionKey.indexOf("requeue:") === 0) return "Requeueing task…";
    if (actionKey && actionKey.indexOf("merge:") === 0) return "Merging pull request…";
    if (actionKey && actionKey.indexOf("crew-stop:") === 0) return "Stopping crew…";
    return "Working…";
  }
  function setActionStatus(message, isError) {
    var node = document.getElementById("actionStatus");
    if (node) {
      node.textContent = message;
      node.className = isError ? "detail error" : "detail";
    }
    var toast = document.getElementById("toast");
    if (toast) {
      toast.textContent = message;
      toast.className = "toast show" + (isError ? " error" : "");
      if (state.toastTimer) clearTimeout(state.toastTimer);
      state.toastTimer = setTimeout(function () { toast.className = "toast"; }, 4500);
    }
  }
  async function postAction(path, payload, successMessage, actionKey) {
    if (state.busy) return;
    if (payload && typeof payload === "object" && state.project && !payload.project) {
      payload.project = state.project;
    }
    state.busy = true;
    state.busyAction = actionKey || "action";
    setBusyIndicator(true, busyLabelFor(state.busyAction));
    if (state.data) render();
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
      state.busyAction = null;
      setBusyIndicator(false);
      if (state.data) render();
    }
  }
  document.getElementById("runSelect").addEventListener("change", function (event) {
    state.selected = event.target.value;
    refresh();
  });
`;

/**
 * Interactive-only wiring: theme, refresh speed, crew launcher, auto-merge,
 * requeue, merge, expand/collapse, tracer refresh and tab badges.
 */
const INTERACTIVE_SCRIPT = `
  try {
    var savedProject = localStorage.getItem("nightcoke-project");
    if (savedProject) state.project = savedProject;
  } catch (error) {}
  var projectSelectEl = document.getElementById("projectSelect");
  if (projectSelectEl) {
    projectSelectEl.addEventListener("change", function () {
      state.project = projectSelectEl.value || null;
      try {
        if (state.project) localStorage.setItem("nightcoke-project", state.project);
      } catch (error) {}
      state.selected = null;
      state.expanded = {};
      refresh();
    });
  }
  var projectModalEl = document.getElementById("projectModal");
  if (projectModalEl) {
    var projectKeyInputIds = ["keyZai", "keyGroq", "keyOpenrouter", "keyDashscope", "keyTokenhub", "keySonar", "keyGithub"];
    function projectField(id) {
      var node = document.getElementById(id);
      return node ? node.value.trim() : "";
    }
    function setProjectAddStatus(message, isError) {
      var node = document.getElementById("projectAddStatus");
      if (!node) return;
      node.textContent = message || "";
      node.className = "detail" + (isError ? " error" : "");
    }
    function setProjectDetectStatus(message, isError) {
      var node = document.getElementById("projectDetectStatus");
      if (!node) return;
      node.textContent = message || "";
      node.className = "hint" + (isError ? " error" : "");
    }
    function clearProjectKeyInputs() {
      projectKeyInputIds.forEach(function (id) {
        var node = document.getElementById(id);
        if (node) node.value = "";
      });
    }
    function fillProjectField(id, value) {
      if (!value) return;
      var node = document.getElementById(id);
      if (!node) return;
      state.projectDetectDefaults = state.projectDetectDefaults || {};
      var previous = state.projectDetectDefaults[id];
      if (!node.value || node.value === previous) node.value = value;
      state.projectDetectDefaults[id] = value;
    }
    function closeProjectModal() {
      projectModalEl.hidden = true;
      clearProjectKeyInputs();
      var guideNode = document.getElementById("projectGuide");
      if (guideNode) guideNode.hidden = true;
      var forceNode = document.getElementById("projectForce");
      if (forceNode) forceNode.checked = false;
      setProjectAddStatus("", false);
      setProjectDetectStatus("", false);
    }
    var addProjectBtn = document.getElementById("addProjectBtn");
    if (addProjectBtn) {
      addProjectBtn.addEventListener("click", function () {
        projectModalEl.hidden = false;
        setProjectAddStatus("", false);
        var pathNode = document.getElementById("projectPath");
        if (pathNode) pathNode.focus();
      });
    }
    ["projectModalClose", "projectAddCancel"].forEach(function (id) {
      var node = document.getElementById(id);
      if (node) node.addEventListener("click", closeProjectModal);
    });
    projectModalEl.addEventListener("click", function (event) {
      if (event.target === projectModalEl) closeProjectModal();
    });
    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && !projectModalEl.hidden) closeProjectModal();
    });
    var detectBtn = document.getElementById("projectDetectBtn");
    if (detectBtn) {
      detectBtn.addEventListener("click", async function () {
        var path = projectField("projectPath");
        if (!path) {
          setProjectDetectStatus("Enter a local repository path first.", true);
          return;
        }
        detectBtn.disabled = true;
        setProjectDetectStatus("Scanning stack and requirements…", false);
        setProjectAddStatus("", false);
        try {
          var response = await fetch("/api/projects/detect", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-NightCoke-Token": actionToken },
            body: JSON.stringify({ target: path })
          });
          var data = await response.json().catch(function () { return {}; });
          if (!response.ok) throw new Error(data.error || ("HTTP " + response.status));
          var defaults = data.defaults || {};
          state.projectDetectDefaults = state.projectDetectDefaults || {};
          fillProjectField("projectId", defaults.id || data.suggestedId);
          fillProjectField("projectName", defaults.name || data.suggestedName);
          fillProjectField("projectTestCommand", defaults.testCommand);
          fillProjectField("projectTypecheckCommand", defaults.typecheckCommand);
          fillProjectField("projectCoverageCommand", defaults.coverageCommand);
          fillProjectField("projectRepairCheck", defaults.repairCheckCommand);
          fillProjectField("projectSonarProject", defaults.sonarProjectKey);
          fillProjectField("projectSonarOrg", defaults.sonarOrganization);
          fillProjectField("projectSonarHost", defaults.sonarHostUrl);
          fillProjectField("projectGithubRepo", defaults.githubRepo);
          fillProjectField("projectGithubBase", defaults.githubBaseBranch);
          var guide = document.getElementById("projectGuide");
          if (guide) {
            guide.textContent = data.guide || "";
            guide.hidden = !data.guide;
          }
          setProjectDetectStatus("Detected " + (data.summary || "stack") + " — review the guide, fill any gaps, then add the project.", false);
        } catch (error) {
          setProjectDetectStatus(String(error.message || error), true);
        } finally {
          detectBtn.disabled = false;
        }
      });
    }
    var projectSubmitBtn = document.getElementById("projectAddSubmit");
    if (projectSubmitBtn) {
      projectSubmitBtn.addEventListener("click", async function () {
        var target = projectField("projectPath");
        if (!target) {
          setProjectAddStatus("Repository path is required.", true);
          return;
        }
        var payload = { target: target };
        var fields = {
          id: "projectId",
          name: "projectName",
          testCommand: "projectTestCommand",
          typecheckCommand: "projectTypecheckCommand",
          coverageCommand: "projectCoverageCommand",
          repairCheck: "projectRepairCheck",
          sonarProject: "projectSonarProject",
          sonarOrg: "projectSonarOrg",
          sonarHost: "projectSonarHost",
          sonarCandidateKey: "projectSonarCandidate",
          githubRepo: "projectGithubRepo",
          githubBaseBranch: "projectGithubBase",
          zaiApiKey: "keyZai",
          groqApiKey: "keyGroq",
          openrouterApiKey: "keyOpenrouter",
          dashscopeApiKey: "keyDashscope",
          tokenhubApiKey: "keyTokenhub",
          sonarToken: "keySonar",
          githubToken: "keyGithub"
        };
        Object.keys(fields).forEach(function (key) {
          var value = projectField(fields[key]);
          if (value) payload[key] = value;
        });
        var githubEnabledNode = document.getElementById("projectGithubEnabled");
        payload.githubEnabled = Boolean(githubEnabledNode && githubEnabledNode.checked);
        var branchAnalysisNode = document.getElementById("projectBranchAnalysis");
        payload.noBranchAnalysis = Boolean(branchAnalysisNode && !branchAnalysisNode.checked);
        var forceNode = document.getElementById("projectForce");
        payload.force = Boolean(forceNode && forceNode.checked);
        projectSubmitBtn.disabled = true;
        setProjectAddStatus("Adding project and saving local keys…", false);
        try {
          var response = await fetch("/api/projects/add", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-NightCoke-Token": actionToken },
            body: JSON.stringify(payload)
          });
          var data = await response.json().catch(function () { return {}; });
          if (!response.ok) throw new Error(data.error || ("HTTP " + response.status));
          var project = data.project || {};
          closeProjectModal();
          state.project = project.id || null;
          state.selected = null;
          state.expanded = {};
          try {
            if (state.project) localStorage.setItem("nightcoke-project", state.project);
          } catch (error) {}
          setActionStatus("Added project " + (project.name || project.id || "") + ".", false);
          await refresh();
        } catch (error) {
          setProjectAddStatus(String(error.message || error), true);
        } finally {
          projectSubmitBtn.disabled = false;
        }
      });
    }
  }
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
      off.disabled = state.busy;
      green.disabled = state.busy;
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
      row.appendChild(el("strong", "", (proc.projectId ? proc.projectId + " · " : "") + proc.mode + " crew"));
      row.appendChild(el("span", statusPill(proc.status), proc.status));
      if (proc.pid) row.appendChild(el("span", "muted mono", "pid " + proc.pid));
      row.appendChild(el("span", "muted mono", "since " + proc.startedAt));
      if (proc.hours !== undefined && proc.hours !== null) row.appendChild(el("span", "muted mono", proc.hours + "h"));
      if (proc.stoppedAt) row.appendChild(el("span", "muted mono", "stopped " + proc.stoppedAt));
      if (proc.exitCode !== undefined && proc.exitCode !== null) row.appendChild(el("span", "pill", "exit " + proc.exitCode));
      if (proc.exitError) row.appendChild(el("span", "pill bad", proc.exitError));
      if (proc.status !== "stopped") {
        var stopping = state.busyAction === "crew-stop:" + proc.id;
        var stopButton = el("button", "btn actions" + (stopping ? " busy" : ""), stopping ? "⏳ Stopping…" : "Stop");
        stopButton.type = "button";
        stopButton.dataset.crewStop = proc.id;
        stopButton.disabled = state.busy;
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
  function setBadge(id, count, tone) {
    var node = document.getElementById(id);
    if (!node) return;
    if (!count) { node.style.display = "none"; return; }
    node.style.display = "";
    node.textContent = String(count);
    node.className = "tab-badge" + (tone ? " " + tone : "");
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
      postAction("/api/crew/start", payload, "Crew started.", "crew-start");
    });
    var crewList = document.getElementById("crewProcesses");
    if (crewList) {
      crewList.addEventListener("click", function (event) {
        var target = event.target;
        if (!target || !target.dataset) return;
        if (target.dataset.crewStop) postAction("/api/crew/stop", { id: target.dataset.crewStop }, "Stopped crew " + target.dataset.crewStop + ".", "crew-stop:" + target.dataset.crewStop);
        if (target.dataset.crewLog) { state.crewId = target.dataset.crewLog; refreshCrewLog(state.crewId); }
      });
    }
  }
  var controls = document.getElementById("controlsSection");
  if (controls) {
    controls.addEventListener("click", function (event) {
      var target = event.target;
      if (!target || !target.dataset || !target.dataset.autoMerge) return;
      postAction("/api/control/auto-merge", { mode: target.dataset.autoMerge }, "Auto-merge set to " + target.dataset.autoMerge + ".", "auto-merge");
    });
  }
  document.getElementById("handoffs").addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.dataset || !target.dataset.requeue) return;
    var run = state.data && state.data.selected ? state.data.selected : null;
    postAction("/api/requeue", { task: target.dataset.requeue, run: run }, "Requeued " + target.dataset.requeue + ".", "requeue:" + target.dataset.requeue);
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
      postAction("/api/requeue", { task: target.dataset.requeue, run: run }, "Requeued " + target.dataset.requeue + ".", "requeue:" + target.dataset.requeue);
    }
  });
  document.getElementById("pullRequests").addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.dataset || !target.dataset.merge) return;
    var run = state.data && state.data.selected ? state.data.selected : null;
    postAction("/api/merge", { pr: Number(target.dataset.merge), run: run }, "Merged PR #" + target.dataset.merge + ".", "merge:" + target.dataset.merge);
  });
  ["issueRefresh", "depRefresh"].forEach(function (id) {
    var node = document.getElementById(id);
    if (node) node.addEventListener("click", function () { renderTracer(state.data); });
  });
  var issueSelectEl = document.getElementById("issueSelect");
  if (issueSelectEl) issueSelectEl.addEventListener("change", function () { if (state.data) renderTracer(state.data); });
  var depSelectEl = document.getElementById("depSelect");
  if (depSelectEl) depSelectEl.addEventListener("change", function () { if (state.data) renderTracer(state.data); });
  document.getElementById("filters").addEventListener("click", function (event) {
    var target = event.target;
    if (!target || !target.dataset || !target.dataset.filter) return;
    state.filter = target.dataset.filter;
    Array.prototype.forEach.call(document.querySelectorAll("#filters button"), function (button) {
      button.classList.toggle("active", button === target);
    });
    if (state.data) renderTimeline(state.data);
  });
  // Interactive render hooks: crew list, auto-merge state, tab badges.
  var __renderInteractive = render;
  render = function () {
    __renderInteractive();
    if (state.data) {
      renderControls(state.data);
      renderCrewProcesses(state.data);
      var st = state.data.state;
      var tasks = st && st.tasks ? st.tasks : [];
      var activeCrews = (state.data.crew || []).filter(function (c) { return c.status !== "stopped"; }).length;
      var openPrs = st && st.pullRequests ? st.pullRequests.filter(function (p) { return p.state === "open"; }).length : 0;
      setBadge("navCrew", activeCrews, "ok");
      setBadge("navHandoffs", tasks.filter(function (t) { return t.status === "needs_attention"; }).length, "warn");
      setBadge("navPrs", openPrs, "");
      setBadge("navTasks", tasks.filter(function (t) { return t.status !== "verified"; }).length, "warn");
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
    ? `  <section id="controlsSection" class="panel launcher-panel">
    <div class="panel-head"><h3>Crew launcher</h3><span class="hint">Detached — keeps running even if you close this page</span></div>
    <div class="launcher">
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
        <input id="crewHours" type="number" min="1" max="24" value="6" class="custom-hours" style="display:none">
      </div>
      <div class="field"><label for="crewTarget">Target</label>
        <input id="crewTarget" type="text" placeholder="(default config target)"></div>
      <div class="field" id="checkField" style="display:none"><label for="crewCheck">Check command</label>
        <input id="crewCheck" type="text" placeholder="npm test"></div>
      <div class="field field-inline"><label class="check" for="crewDryRun"><input id="crewDryRun" type="checkbox"> Dry run</label></div>
      <button id="crewStart" class="btn primary" type="button">Start crew</button>
    </div>
    <div class="row controls-row">
      <span class="control-label">Auto-merge green PRs</span>
      <div class="segmented" role="group" aria-label="Auto-merge mode">
        <button id="autoMergeOff" class="seg active" data-auto-merge="off" type="button">Off</button>
        <button id="autoMergeGreen" class="seg" data-auto-merge="green" type="button">Green only</button>
      </div>
      <span id="autoMergeState" class="pill">off</span>
      <span class="hint">Manual merge always re-checks conflicts, CI, and candidate-bound SonarQube verification.</span>
    </div>
    <div id="actionStatus" class="detail" role="status" aria-live="polite"></div>
  </section>
`
    : "";

  const projectModal = interactive
    ? `<div id="projectModal" class="modal-backdrop" hidden>
  <section class="modal panel" role="dialog" aria-modal="true" aria-labelledby="projectModalTitle">
    <div class="panel-head">
      <h3 id="projectModalTitle">Add a project</h3>
      <span class="hint">Local git checkout · keys stay on this machine</span>
      <button id="projectModalClose" class="icon-btn actions" type="button" aria-label="Close add project dialog">✕</button>
    </div>
    <div class="modal-scroll">
      <div class="field"><label for="projectPath">Repository path</label>
        <input id="projectPath" type="text" placeholder="/path/to/your/repo or ~/code/repo" autocomplete="off"></div>
      <div class="row" style="margin-top:8px">
        <button id="projectDetectBtn" class="btn" type="button">Detect stack &amp; show setup guide</button>
        <span id="projectDetectStatus" class="hint" role="status" aria-live="polite"></span>
      </div>
      <pre id="projectGuide" class="pre modal-guide" hidden></pre>
      <h4 class="form-section-title">Project basics</h4>
      <div class="form-grid">
        <div class="field"><label for="projectId">Project ID (optional)</label>
          <input id="projectId" type="text" placeholder="auto from folder name" autocomplete="off"></div>
        <div class="field"><label for="projectName">Display name</label>
          <input id="projectName" type="text" placeholder="My app" autocomplete="off"></div>
        <div class="field"><label for="projectTestCommand">Test command</label>
          <input id="projectTestCommand" type="text" placeholder="pnpm test"></div>
        <div class="field"><label for="projectTypecheckCommand">Typecheck command</label>
          <input id="projectTypecheckCommand" type="text" placeholder="optional"></div>
        <div class="field"><label for="projectCoverageCommand">Coverage command</label>
          <input id="projectCoverageCommand" type="text" placeholder="optional"></div>
        <div class="field"><label for="projectRepairCheck">Repair acceptance check</label>
          <input id="projectRepairCheck" type="text" placeholder="defaults to test command"></div>
      </div>
      <h4 class="form-section-title">SonarQube</h4>
      <div class="form-grid">
        <div class="field"><label for="projectSonarProject">Project key</label>
          <input id="projectSonarProject" type="text" placeholder="my_project" autocomplete="off"></div>
        <div class="field"><label for="projectSonarOrg">Organization</label>
          <input id="projectSonarOrg" type="text" placeholder="my-org" autocomplete="off"></div>
        <div class="field"><label for="projectSonarHost">Host URL</label>
          <input id="projectSonarHost" type="text" placeholder="https://sonarcloud.io" autocomplete="off"></div>
        <div class="field"><label for="projectSonarCandidate">Candidate project key (optional)</label>
          <input id="projectSonarCandidate" type="text" placeholder="SonarCloud Free candidate key" autocomplete="off"></div>
      </div>
      <label class="check" for="projectBranchAnalysis"><input id="projectBranchAnalysis" type="checkbox" checked> Enable Sonar branch analysis</label>
      <h4 class="form-section-title">GitHub <span class="hint">(optional)</span></h4>
      <div class="form-grid">
        <div class="field"><label for="projectGithubRepo">Repo (owner/name)</label>
          <input id="projectGithubRepo" type="text" placeholder="owner/repo" autocomplete="off"></div>
        <div class="field"><label for="projectGithubBase">Base branch</label>
          <input id="projectGithubBase" type="text" placeholder="main" autocomplete="off"></div>
      </div>
      <label class="check" for="projectGithubEnabled"><input id="projectGithubEnabled" type="checkbox"> Enable GitHub PR watching, publishing and merging</label>
      <h4 class="form-section-title">Local keys <span class="hint">(optional — stored locally in a 0600 file, hidden and never shown again)</span></h4>
      <div class="form-grid">
        <div class="field"><label for="keyZai">ZAI_API_KEY</label>
          <input id="keyZai" type="password" autocomplete="off" spellcheck="false" placeholder="leave blank to use env fallback"></div>
        <div class="field"><label for="keyGroq">GROQ_API_KEY</label>
          <input id="keyGroq" type="password" autocomplete="off" spellcheck="false" placeholder="leave blank to use env fallback"></div>
        <div class="field"><label for="keyOpenrouter">OPENROUTER_API_KEY</label>
          <input id="keyOpenrouter" type="password" autocomplete="off" spellcheck="false" placeholder="leave blank to use env fallback"></div>
        <div class="field"><label for="keyDashscope">DASHSCOPE_API_KEY</label>
          <input id="keyDashscope" type="password" autocomplete="off" spellcheck="false" placeholder="leave blank to use env fallback"></div>
        <div class="field"><label for="keyTokenhub">TOKENHUB_API_KEY</label>
          <input id="keyTokenhub" type="password" autocomplete="off" spellcheck="false" placeholder="leave blank to use env fallback"></div>
        <div class="field"><label for="keySonar">SONAR_TOKEN</label>
          <input id="keySonar" type="password" autocomplete="off" spellcheck="false" placeholder="required for gate-backed verification"></div>
        <div class="field"><label for="keyGithub">GITHUB_TOKEN</label>
          <input id="keyGithub" type="password" autocomplete="off" spellcheck="false" placeholder="needed for GitHub integration"></div>
      </div>
      <label class="check" for="projectForce"><input id="projectForce" type="checkbox"> Update existing profile with this ID</label>
      <div id="projectAddStatus" class="detail" role="status" aria-live="polite"></div>
    </div>
    <div class="modal-actions">
      <button id="projectAddCancel" class="btn" type="button">Cancel</button>
      <button id="projectAddSubmit" class="btn primary" type="button">Add project</button>
    </div>
  </section>
</div>`
    : "";

  const crewSection = interactive
    ? `  <section id="view-crew" class="view panel">
    <div class="panel-head"><h3>Crew processes</h3><span id="crewCount" class="hint"></span></div>
    <div id="crewProcesses"><div class="empty">No detached crew processes running.</div></div>
  </section>
`
    : "";

  const prSection = `  <section id="view-prs" class="view panel">
    <div class="panel-head"><h3>Pull requests</h3><span id="prFilterCount" class="hint"></span></div>
    <div id="prFilters" class="filters">
      <button data-pr-filter="all" class="seg active" type="button">All</button>
      <button data-pr-filter="ready" class="seg" type="button">Ready to merge</button>
      <button data-pr-filter="merged" class="seg" type="button">Merged</button>
      <button data-pr-filter="waiting" class="seg" type="button">Waiting</button>
      <button data-pr-filter="blocked" class="seg" type="button">Blocked</button>
      <button data-pr-filter="closed" class="seg" type="button">Closed</button>
    </div>
    <div id="pullRequests"><div class="empty">No watched pull requests yet.</div></div>
  </section>
`;

  const handoffSection = `  <section id="view-handoffs" class="view panel">
    <div class="panel-head"><h3>Needs a human</h3><span class="hint">Requeue clears the handoff and retries the task from the current codebase with fresh attempts.</span></div>
    <div id="handoffs"><div class="empty">No handoffs needing review.</div></div>
  </section>
`;

  const tracersSection = `  <section id="view-tracers" class="view panel">
    <div class="panel-head"><h3>Work tracers</h3><span class="hint">Pick an issue or dependency to trace its lifecycle</span></div>
    <div class="two-col">
      <div>
        <div id="issueTracer" class="tracer">
          <select id="issueSelect"><option value="">Select an issue…</option></select>
          <button id="issueRefresh" class="btn" type="button">Refresh</button>
        </div>
        <div id="issueStack" class="stack"><div class="empty">Select an issue to trace its lifecycle.</div></div>
      </div>
      <div>
        <div id="depTracer" class="tracer">
          <select id="depSelect"><option value="">Select a dependency…</option></select>
          <button id="depRefresh" class="btn" type="button">Refresh</button>
        </div>
        <div id="depStack" class="stack"><div class="empty">Select a dependency to trace its upgrade lifecycle.</div></div>
      </div>
    </div>
  </section>
`;

  const changesSection = `  <section id="view-changes" class="view panel">
    <div class="panel-head"><h3>Changes to review</h3><span id="taskCount" class="hint"></span></div>
    <div id="changes"><div class="empty">No tasks yet.</div></div>
  </section>
`;

  const timelineSection = `  <section id="view-timeline" class="view panel">
    <div class="panel-head"><h3>Timeline</h3></div>
    <div id="filters" class="filters">
      <button data-filter="all" class="seg active" type="button">All</button>
      <button data-filter="attempts" class="seg" type="button">Attempts</button>
      <button data-filter="failures" class="seg" type="button">Failures</button>
      <button data-filter="restarts" class="seg" type="button">Restarts</button>
      <button data-filter="verification" class="seg" type="button">Verification</button>
      <button data-filter="github" class="seg" type="button">GitHub</button>
    </div>
    <div id="timeline" class="timeline"><div class="empty">No events yet.</div></div>
  </section>
`;

  const reportSection = `  <section id="view-report" class="view panel">
    <div class="panel-head"><h3>Morning report</h3></div>
    <div id="report" class="report-md"><div class="empty">No morning report yet.</div></div>
  </section>
`;

  const tabs = `  <nav class="tabs" role="tablist" aria-label="Sections">
    <button class="tab active" data-view="overview" type="button"><span class="tab-ic" aria-hidden="true">◈</span>Home</button>
    ${interactive ? `<button class="tab" data-view="crew" type="button"><span class="tab-ic" aria-hidden="true">⚙</span>Crew <span id="navCrew" class="tab-badge ok" style="display:none"></span></button>
    ` : ""}<button class="tab" data-view="changes" type="button"><span class="tab-ic" aria-hidden="true">▤</span>Changes${interactive ? ` <span id="navTasks" class="tab-badge" style="display:none"></span>` : ""}</button>
    <button class="tab" data-view="prs" type="button"><span class="tab-ic" aria-hidden="true">⇅</span>Pull requests${interactive ? ` <span id="navPrs" class="tab-badge" style="display:none"></span>` : ""}</button>
    <button class="tab" data-view="handoffs" type="button"><span class="tab-ic" aria-hidden="true">⚠</span>Needs a human${interactive ? ` <span id="navHandoffs" class="tab-badge warn" style="display:none"></span>` : ""}</button>
    <button class="tab" data-view="tracers" type="button"><span class="tab-ic" aria-hidden="true">⌖</span>Tracers</button>
    <button class="tab" data-view="timeline" type="button"><span class="tab-ic" aria-hidden="true">≣</span>Timeline</button>
    <button class="tab" data-view="report" type="button"><span class="tab-ic" aria-hidden="true">☰</span>Report</button>
  </nav>`;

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
  /* Material Design 3 color roles — tonal palette generated from a teal source color. */
  :root {
    color-scheme: dark;
    --md-primary:#4fd8d6; --md-on-primary:#003737;
    --md-primary-container:#004f4f; --md-on-primary-container:#9cf1ef;
    --md-secondary:#b0cccb; --md-secondary-container:#334b4b; --md-on-secondary-container:#cce8e7;
    --md-tertiary:#b3c7e6; --md-tertiary-container:#334a63; --md-on-tertiary-container:#d3e4ff;
    --md-error:#ffb4ab; --md-error-container:#93000a; --md-on-error-container:#ffdad6;
    --md-success:#7cdb8a; --md-success-container:#1f4a2a; --md-on-success-container:#b6f0c0;
    --md-warning:#f3c36b; --md-warning-container:#4d3a10; --md-on-warning-container:#ffe2a8;
    --md-surface:#0e1514;
    --md-surface-lowest:#090f0f;
    --md-surface-low:#161d1d;
    --md-surface-container:#1a2121;
    --md-surface-high:#252b2b;
    --md-surface-highest:#303636;
    --md-on-surface:#dde4e3;
    --md-on-surface-variant:#bec8c8;
    --md-outline:#889392;
    --md-outline-variant:#3f4949;
    --md-shadow-1:0 1px 2px rgba(0,0,0,.35), 0 1px 3px 1px rgba(0,0,0,.15);
    --md-shadow-2:0 2px 6px rgba(0,0,0,.4), 0 4px 12px rgba(0,0,0,.25);
    --md-r-xs:4px; --md-r-s:8px; --md-r-m:12px; --md-r-l:16px; --md-r-xl:28px; --md-r-full:999px;
    --md-mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
    --md-sans:"Roboto",ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
  }
  :root[data-theme="light"] {
    color-scheme: light;
    --md-primary:#006a6a; --md-on-primary:#ffffff;
    --md-primary-container:#9cf1ef; --md-on-primary-container:#002020;
    --md-secondary:#4a6363; --md-secondary-container:#cce8e7; --md-on-secondary-container:#051f1f;
    --md-tertiary:#4b607c; --md-tertiary-container:#d3e4ff; --md-on-tertiary-container:#041c35;
    --md-error:#ba1a1a; --md-error-container:#ffdad6; --md-on-error-container:#410002;
    --md-success:#2e6b34; --md-success-container:#b7f1c0; --md-on-success-container:#00210a;
    --md-warning:#7d5700; --md-warning-container:#ffe2a8; --md-on-warning-container:#271900;
    --md-surface:#f4fbf9;
    --md-surface-lowest:#ffffff;
    --md-surface-low:#eef5f3;
    --md-surface-container:#e8f0ee;
    --md-surface-high:#e2eae8;
    --md-surface-highest:#dce4e2;
    --md-on-surface:#161d1d;
    --md-on-surface-variant:#3f4949;
    --md-outline:#6f7979;
    --md-outline-variant:#bec8c8;
    --md-shadow-1:0 1px 2px rgba(20,30,30,.12), 0 1px 3px 1px rgba(20,30,30,.06);
    --md-shadow-2:0 2px 6px rgba(20,30,30,.14), 0 4px 12px rgba(20,30,30,.08);
  }
  * { box-sizing:border-box; }
  html { scroll-behavior:smooth; }
  body {
    margin:0; min-height:100vh;
    font-family:var(--md-sans); color:var(--md-on-surface); line-height:1.5;
    background:
      radial-gradient(1100px 420px at 12% -8%, color-mix(in srgb, var(--md-primary) 14%, transparent), transparent 60%),
      radial-gradient(900px 420px at 92% -12%, color-mix(in srgb, var(--md-tertiary) 12%, transparent), transparent 60%),
      var(--md-surface);
    -webkit-font-smoothing:antialiased;
  }
  a { color:var(--md-primary); text-decoration:none; }
  a:hover { text-decoration:underline; }
  /* ---- Top app bar (translucent "liquid glass" surface) ---- */
  .topbar {
    position:sticky; top:0; z-index:30;
    background:color-mix(in srgb, var(--md-surface) 78%, transparent);
    backdrop-filter:blur(18px) saturate(1.4);
    -webkit-backdrop-filter:blur(18px) saturate(1.4);
    border-bottom:1px solid var(--md-outline-variant);
  }
  .topbar-row { display:flex; align-items:center; gap:16px; flex-wrap:wrap; padding:10px 20px; }
  .brand { display:flex; align-items:center; gap:11px; min-width:0; }
  .brand-mark {
    width:40px; height:40px; border-radius:var(--md-r-m); flex-shrink:0;
    background:var(--md-primary-container); color:var(--md-on-primary-container);
    display:flex; align-items:center; justify-content:center; font-size:19px;
    box-shadow:var(--md-shadow-1);
  }
  .brand-name { font-weight:700; font-size:18px; letter-spacing:-.01em; }
  .brand-sub { color:var(--md-on-surface-variant); font-size:12px; margin-left:6px; }
  .topbar-tools { margin-left:auto; display:flex; align-items:center; gap:10px; flex-wrap:wrap; }
  .tool { display:flex; align-items:center; gap:6px; }
  .tool label { color:var(--md-on-surface-variant); font-size:11.5px; font-weight:600; }
  .live { color:var(--md-on-surface-variant); font-size:11px; }
  .icon-btn {
    width:40px; height:40px; border-radius:50%; padding:0;
    display:inline-flex; align-items:center; justify-content:center;
    background:transparent; color:var(--md-on-surface-variant);
    border:1px solid var(--md-outline-variant); font-size:16px;
  }
  .icon-btn:hover { background:color-mix(in srgb, var(--md-on-surface) 8%, transparent); }
  /* ---- Pill tabs (horizontal navigation, no sidebar) ---- */
  .tabs {
    display:flex; gap:6px; padding:0 20px 10px; overflow-x:auto;
    scrollbar-width:none;
  }
  .tabs::-webkit-scrollbar { display:none; }
  .tab {
    display:inline-flex; align-items:center; gap:7px; white-space:nowrap;
    padding:8px 14px; border:0; border-radius:var(--md-r-full);
    background:transparent; color:var(--md-on-surface-variant);
    font-size:13px; font-weight:600; cursor:pointer;
    transition:background .15s, color .15s;
  }
  .tab:hover { background:color-mix(in srgb, var(--md-on-surface) 8%, transparent); color:var(--md-on-surface); }
  .tab.active { background:var(--md-primary-container); color:var(--md-on-primary-container); }
  .tab-ic { font-size:13px; line-height:1; }
  .tab-badge {
    display:inline-flex; align-items:center; justify-content:center;
    min-width:18px; height:18px; padding:0 5px; border-radius:var(--md-r-full);
    font-size:10.5px; font-weight:700;
    background:var(--md-secondary-container); color:var(--md-on-secondary-container);
  }
  .tab-badge.ok { background:var(--md-success-container); color:var(--md-on-success-container); }
  .tab-badge.warn { background:var(--md-warning-container); color:var(--md-on-warning-container); }
  .tab-badge.bad { background:var(--md-error-container); color:var(--md-on-error-container); }
  /* ---- Layout ---- */
  .page { max-width:1400px; margin:0 auto; padding:20px; }
  .view { display:none; }
  .view.active { display:block; }
  .bento { display:grid; grid-template-columns:repeat(12, minmax(0,1fr)); gap:16px; }
  .span-12 { grid-column:span 12; }
  .span-8 { grid-column:span 8; }
  .span-6 { grid-column:span 6; }
  .span-4 { grid-column:span 4; }
  .panel {
    background:var(--md-surface-low);
    border:1px solid var(--md-outline-variant);
    border-radius:var(--md-r-l);
    box-shadow:var(--md-shadow-1);
    padding:18px;
    margin-bottom:16px;
  }
  .bento .panel { margin-bottom:0; }
  .panel-head { display:flex; align-items:baseline; gap:10px; flex-wrap:wrap; margin-bottom:12px; }
  .panel-head h3 { margin:0; font-size:14px; font-weight:700; color:var(--md-on-surface); letter-spacing:.01em; }
  .hint { color:var(--md-on-surface-variant); font-size:12px; }
  .hint.error { color:var(--md-error); }
  .muted { color:var(--md-on-surface-variant); }
  .mono { font-family:var(--md-mono); font-size:12px; }
  .detail { color:var(--md-on-surface-variant); font-size:12.5px; margin-top:5px; word-break:break-word; }
  .detail.error { color:var(--md-error); }
  .empty { color:var(--md-on-surface-variant); padding:14px 0; font-size:13px; text-align:center; opacity:.9; }
  .row { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .actions { margin-left:auto; }
  [hidden] { display:none !important; }
  /* ---- Material controls ---- */
  select, input[type="text"], input[type="number"], input[type="password"] {
    background:var(--md-surface-lowest); color:var(--md-on-surface);
    border:1px solid var(--md-outline); border-radius:var(--md-r-s);
    padding:8px 12px; font:inherit; font-size:13px;
  }
  select { padding-right:28px; }
  select:focus, input:focus, button:focus-visible, .tab:focus-visible {
    outline:2px solid var(--md-primary); outline-offset:2px;
  }
  button { font:inherit; cursor:pointer; }
  .btn {
    background:transparent; color:var(--md-primary);
    border:1px solid var(--md-outline); border-radius:var(--md-r-full);
    padding:8px 16px; font-size:13px; font-weight:600;
    transition:background .15s, border-color .15s;
  }
  .btn:hover { background:color-mix(in srgb, var(--md-primary) 10%, transparent); border-color:var(--md-primary); }
  .btn.primary {
    background:var(--md-primary); color:var(--md-on-primary);
    border-color:transparent; box-shadow:var(--md-shadow-1);
  }
  .btn.primary:hover { filter:brightness(1.06); }
  .seg {
    background:transparent; color:var(--md-on-surface-variant);
    border:1px solid var(--md-outline); border-radius:var(--md-r-full);
    padding:7px 14px; font-size:12.5px; font-weight:600;
    transition:background .15s, color .15s;
  }
  .seg:hover { background:color-mix(in srgb, var(--md-on-surface) 8%, transparent); }
  .seg.active { background:var(--md-secondary-container); color:var(--md-on-secondary-container); border-color:transparent; }
  .segmented { display:inline-flex; border:1px solid var(--md-outline); border-radius:var(--md-r-full); overflow:hidden; }
  .segmented .seg { border:0; border-radius:0; }
  .segmented .seg + .seg { border-left:1px solid var(--md-outline); }
  label { color:var(--md-on-surface-variant); font-size:11.5px; font-weight:600; }
  input[type="checkbox"] { width:auto; accent-color:var(--md-primary); }
  /* ---- Launcher ---- */
  .launcher-panel { margin-bottom:16px; }
  .launcher { display:flex; flex-wrap:wrap; gap:12px; align-items:flex-end; }
  .field { display:flex; flex-direction:column; gap:4px; min-width:140px; }
  .field label { display:block; }
  .field input[type="text"], .field input[type="password"] { min-width:190px; }
  .field .custom-hours { width:100px; }
  .field-inline { justify-content:center; }
  .field-inline .check { display:inline-flex; align-items:center; gap:6px; margin-bottom:8px; font-size:12.5px; cursor:pointer; }
  .controls-row { margin-top:12px; gap:10px; }
  .control-label { font-size:12.5px; font-weight:600; color:var(--md-on-surface-variant); }
  /* ---- Hero bento card ---- */
  #hero {
    position:relative; overflow:hidden; min-height:230px;
    display:flex; flex-direction:column; justify-content:center; gap:12px;
    padding:24px;
    border-color:transparent; color:var(--md-on-primary-container);
    background:linear-gradient(135deg, var(--md-primary-container) 0%, color-mix(in srgb, var(--md-primary-container) 45%, var(--md-surface-low)) 60%, var(--md-surface-low) 100%);
  }
  .hero-blob {
    position:absolute; right:-70px; top:-90px; width:290px; height:290px; border-radius:50%;
    background:radial-gradient(circle at 32% 32%, color-mix(in srgb, var(--md-tertiary) 55%, transparent), transparent 70%);
    opacity:.6; pointer-events:none;
  }
  .hero-top { display:flex; gap:8px; flex-wrap:wrap; position:relative; z-index:1; }
  .chip {
    display:inline-flex; align-items:center; gap:6px;
    font-size:11.5px; font-weight:700; padding:5px 12px; border-radius:var(--md-r-full);
    background:color-mix(in srgb, var(--md-surface) 72%, transparent);
    color:var(--md-on-surface);
    backdrop-filter:blur(8px);
  }
  .chip-run { background:var(--md-success-container); color:var(--md-on-success-container); }
  .chip-idle { background:color-mix(in srgb, var(--md-surface) 72%, transparent); color:var(--md-on-surface); }
  .hero-title {
    position:relative; z-index:1;
    font-size:clamp(20px, 2.2vw, 28px); font-weight:700; letter-spacing:-.02em;
    word-break:break-all; line-height:1.2;
  }
  .hero-meta { position:relative; z-index:1; display:flex; flex-wrap:wrap; gap:18px; margin-top:4px; }
  .hero-meta-item { display:flex; flex-direction:column; gap:1px; min-width:0; }
  .hero-meta-k { font-size:10px; font-weight:700; text-transform:uppercase; letter-spacing:.08em; opacity:.7; }
  .hero-meta-v { font-size:12.5px; word-break:break-word; }
  /* ---- KPI bento tiles ---- */
  .bento-glance { display:grid; grid-template-columns:repeat(4, minmax(0,1fr)); gap:12px; align-content:start; }
  .kpi {
    display:flex; align-items:center; gap:12px; min-width:0;
    padding:14px; border-radius:var(--md-r-l);
    background:var(--md-surface-container);
    border:1px solid transparent;
    box-shadow:var(--md-shadow-1);
    transition:transform .15s, border-color .15s, background .15s;
  }
  .kpi.clickable { cursor:pointer; }
  .kpi.clickable:hover { transform:translateY(-2px); border-color:var(--md-primary); background:var(--md-surface-high); }
  .kpi-ic {
    width:42px; height:42px; flex-shrink:0; border-radius:50%;
    display:flex; align-items:center; justify-content:center; font-size:18px;
    background:var(--md-secondary-container); color:var(--md-on-secondary-container);
  }
  .kpi-body { min-width:0; }
  .kpi-label { font-size:11px; font-weight:600; text-transform:uppercase; letter-spacing:.05em; color:var(--md-on-surface-variant); }
  .kpi-value { font-size:22px; font-weight:700; line-height:1.25; color:var(--md-on-surface); font-family:var(--md-mono); word-break:break-word; }
  .kpi.tone-ok .kpi-ic { background:var(--md-success-container); color:var(--md-on-success-container); }
  .kpi.tone-bad .kpi-ic { background:var(--md-error-container); color:var(--md-on-error-container); }
  .kpi.tone-warn .kpi-ic { background:var(--md-warning-container); color:var(--md-on-warning-container); }
  .kpi.tone-ok .kpi-value { color:var(--md-success); }
  .kpi.tone-bad .kpi-value { color:var(--md-error); }
  .kpi.tone-warn .kpi-value { color:var(--md-warning); }
  /* ---- Lists / chips ---- */
  .item { border-top:1px solid var(--md-outline-variant); padding:12px 0; }
  .item:first-child { border-top:0; padding-top:0; }
  .item-head { display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
  .item-head strong { font-size:14px; color:var(--md-on-surface); }
  .item-details { padding-top:10px; }
  .item-details.collapsed { display:none; }
  .item-head .toggle { border:0; background:transparent; color:var(--md-on-surface-variant); padding:0 4px; font-size:13px; line-height:1; }
  .item-head .toggle:hover { color:var(--md-on-surface); }
  .pill {
    display:inline-flex; align-items:center; gap:4px;
    font-size:11px; font-weight:600; padding:3px 10px; border-radius:var(--md-r-full);
    background:var(--md-surface-high); color:var(--md-on-surface-variant);
    border:1px solid var(--md-outline-variant); white-space:nowrap;
  }
  .pill.ok { background:var(--md-success-container); color:var(--md-on-success-container); border-color:transparent; }
  .pill.bad { background:var(--md-error-container); color:var(--md-on-error-container); border-color:transparent; }
  .pill.warn { background:var(--md-warning-container); color:var(--md-on-warning-container); border-color:transparent; }
  .pill.running { background:var(--md-success-container); color:var(--md-on-success-container); border-color:transparent; }
  .pill.running::before { content:""; display:inline-block; width:6px; height:6px; border-radius:50%; background:currentColor; }
  .pill.stopping { background:var(--md-warning-container); color:var(--md-on-warning-container); border-color:transparent; }
  .home-list-item { display:flex; gap:10px; align-items:center; padding:9px 0; border-top:1px solid var(--md-outline-variant); font-size:13px; }
  .home-list-item:first-child { border-top:0; }
  .home-list-item strong { font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }
  .home-list-item .detail { margin:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  /* ---- Add project modal ---- */
  .modal-backdrop {
    position:fixed; inset:0; z-index:50; padding:20px;
    display:flex; align-items:center; justify-content:center;
    background:rgba(0,0,0,.58); backdrop-filter:blur(4px);
  }
  .modal {
    width:min(780px, 100%); max-height:calc(100vh - 40px); margin:0;
    display:flex; flex-direction:column; background:var(--md-surface-low);
    box-shadow:var(--md-shadow-2);
  }
  .modal .panel-head { margin-bottom:8px; }
  .modal .panel-head .actions { margin-left:auto; }
  .modal-scroll { overflow:auto; padding:4px 4px 4px 0; }
  .form-grid { display:grid; grid-template-columns:repeat(2, minmax(0,1fr)); gap:10px 12px; margin-bottom:10px; }
  .form-grid .field input { min-width:0; width:100%; box-sizing:border-box; }
  .form-section-title {
    display:flex; align-items:baseline; gap:8px; flex-wrap:wrap;
    margin:16px 0 8px; font-size:11.5px; font-weight:700;
    text-transform:uppercase; letter-spacing:.07em; color:var(--md-primary);
  }
  .form-section-title .hint { text-transform:none; letter-spacing:0; font-weight:500; }
  .check { display:inline-flex; align-items:center; gap:6px; font-size:12.5px; cursor:pointer; margin:4px 0; }
  .modal-guide { max-height:260px; margin:10px 0 4px; }
  .modal-actions {
    display:flex; justify-content:flex-end; gap:8px;
    padding-top:12px; margin-top:12px; border-top:1px solid var(--md-outline-variant);
  }
  /* ---- Timeline / report / logs ---- */
  .timeline { max-height:520px; overflow:auto; }
  .event { display:grid; grid-template-columns:190px 170px 1fr; gap:10px; padding:8px 0; border-top:1px solid var(--md-outline-variant); font-size:12.5px; align-items:baseline; }
  .event:first-child { border-top:0; }
  .event .ts { color:var(--md-on-surface-variant); opacity:.85; }
  .event .type { color:var(--md-primary); font-weight:600; }
  .home-activity .row { padding:7px 0; border-top:1px solid var(--md-outline-variant); font-size:12px; align-items:baseline; }
  .home-activity .row:first-child { border-top:0; }
  .home-activity .ts { color:var(--md-on-surface-variant); opacity:.85; }
  .home-activity .type { color:var(--md-primary); font-weight:600; }
  .pre {
    white-space:pre-wrap; font-family:var(--md-mono); font-size:12px; color:var(--md-on-surface-variant);
    background:var(--md-surface-container); border:1px solid var(--md-outline-variant);
    border-radius:var(--md-r-m); padding:14px; max-height:560px; overflow:auto;
  }
  .filters { display:flex; flex-wrap:wrap; gap:6px; margin-bottom:14px; }
  /* ---- Crew processes ---- */
  .proc-card { background:var(--md-surface-container); border:1px solid var(--md-outline-variant); border-radius:var(--md-r-m); padding:14px; margin-bottom:12px; }
  .proc-log {
    max-height:180px; overflow:auto; white-space:pre-wrap; font-family:var(--md-mono); font-size:11px;
    color:var(--md-on-surface-variant); margin-top:8px; background:var(--md-surface-lowest);
    border:1px solid var(--md-outline-variant); border-radius:var(--md-r-s); padding:10px;
  }
  /* ---- Tracers ---- */
  .two-col { display:grid; grid-template-columns:1fr 1fr; gap:18px; }
  .tracer { display:flex; gap:8px; align-items:center; }
  .tracer select { flex:1; min-width:160px; }
  .stack { margin-top:12px; }
  .stack .row { padding:7px 0; border-top:1px solid var(--md-outline-variant); align-items:baseline; }
  .stack .row:first-child { border-top:0; }
  .stack .row .ts { color:var(--md-on-surface-variant); opacity:.85; }
  .stack .row .type { color:var(--md-primary); font-weight:600; }
  .sonar-embed { margin-top:12px; border:1px solid var(--md-outline-variant); border-radius:var(--md-r-m); overflow:hidden; }
  .sonar-embed .embed-bar { display:flex; align-items:center; gap:8px; padding:8px 12px; font-size:11.5px; color:var(--md-on-surface-variant); background:var(--md-surface-container); border-bottom:1px solid var(--md-outline-variant); }
  .sonar-embed iframe { width:100%; height:400px; border:0; display:block; background:#fff; }
  /* ---- Busy indicator, toast and markdown report ---- */
  .busy-indicator { display:inline-flex; align-items:center; gap:6px; font-size:12px; font-weight:600; color:var(--md-primary); }
  .spinner { width:13px; height:13px; border:2px solid color-mix(in srgb, var(--md-primary) 25%, transparent); border-top-color:var(--md-primary); border-radius:50%; display:inline-block; animation:md-spin .8s linear infinite; }
  @keyframes md-spin { to { transform:rotate(360deg); } }
  .btn.busy { opacity:.78; cursor:progress; }
  .toast { position:fixed; right:20px; bottom:20px; max-width:440px; padding:10px 14px; border-radius:12px; background:var(--md-surface-high); color:var(--md-on-surface); border:1px solid var(--md-outline-variant); box-shadow:var(--md-shadow-2); font-size:13px; opacity:0; transform:translateY(8px); pointer-events:none; transition:opacity .15s, transform .15s; z-index:60; }
  .toast.show { opacity:1; transform:none; }
  .toast.error { border-color:var(--md-error); color:var(--md-error); }
  .report-md { color:var(--md-on-surface); font-size:13px; line-height:1.6; max-height:640px; overflow:auto; padding:4px 2px; }
  .report-md .md-h { margin:18px 0 8px; line-height:1.3; color:var(--md-on-surface); }
  .report-md .md-h1 { font-size:20px; }
  .report-md .md-h2 { font-size:15px; border-bottom:1px solid var(--md-outline-variant); padding-bottom:6px; }
  .report-md .md-h3, .report-md .md-h4 { font-size:13px; color:var(--md-primary); text-transform:uppercase; letter-spacing:.04em; }
  .report-md .md-p { margin:8px 0; }
  .report-md .md-list { margin:6px 0 10px; padding-left:20px; }
  .report-md .md-list li { margin:4px 0; }
  .report-md .md-list li.md-sub { margin-left:18px; color:var(--md-on-surface-variant); list-style-type:circle; }
  .report-md code { font-family:var(--md-mono); font-size:12px; background:var(--md-surface-high); padding:1px 5px; border-radius:4px; }
  .report-md .md-code { background:var(--md-surface-container); border:1px solid var(--md-outline-variant); border-radius:8px; padding:10px; overflow:auto; font-family:var(--md-mono); font-size:12px; white-space:pre-wrap; }
  .report-md .md-table { border-collapse:collapse; width:100%; margin:10px 0; font-size:12.5px; }
  .report-md .md-table th, .report-md .md-table td { border:1px solid var(--md-outline-variant); padding:6px 10px; text-align:left; vertical-align:top; }
  .report-md .md-table th { background:var(--md-surface-container); font-weight:600; }
  .report-md a { word-break:break-word; }
  .report-md .md-hr { border:0; border-top:1px solid var(--md-outline-variant); margin:14px 0; }
  /* ---- Scrollbars ---- */
  ::-webkit-scrollbar { width:9px; height:9px; }
  ::-webkit-scrollbar-thumb { background:var(--md-outline-variant); border-radius:6px; }
  ::-webkit-scrollbar-track { background:transparent; }
  @media (max-width:1080px) {
    .span-8, .span-4, .span-6 { grid-column:span 12; }
    .bento-glance { grid-template-columns:repeat(3, minmax(0,1fr)); }
    #hero { min-height:190px; }
  }
  @media (max-width:760px) {
    .page { padding:14px; }
    .topbar-row { padding:10px 14px; }
    .tabs { padding:0 14px 10px; }
    .two-col { grid-template-columns:1fr; }
    .bento-glance { grid-template-columns:repeat(2, minmax(0,1fr)); }
    .event { grid-template-columns:1fr; gap:2px; }
    .brand-sub { display:none; }
  }
  @media (max-width:460px) {
    .bento-glance { grid-template-columns:1fr; }
  }
  @media (prefers-reduced-motion:reduce) {
    *, *::before, *::after { transition:none !important; animation:none !important; }
  }
</style>
</head>
<body>
<header class="topbar">
  <div class="topbar-row">
    <div class="brand">
      <span class="brand-mark" aria-hidden="true">☕</span>
      <span class="brand-name">NightCoke</span>
      <span class="brand-sub">· ${modeLabel}</span>
    </div>
    <div class="topbar-tools">
      ${interactive ? `<span class="tool" id="projectTool"><label for="projectSelect">Project</label><select id="projectSelect"></select><button id="addProjectBtn" class="btn" type="button" title="Add a local project" aria-haspopup="dialog">＋ Add project</button></span>` : ""}
      <span class="tool"><label for="runSelect">Run</label><select id="runSelect"></select></span>
      ${interactive ? `<span class="tool"><label for="refreshSelect">Refresh</label>
      <select id="refreshSelect">
        <option value="1000">1s</option>
        <option value="3000" selected>3s</option>
        <option value="5000">5s</option>
        <option value="10000">10s</option>
        <option value="30000">30s</option>
        <option value="0">off</option>
      </select></span>
      <button id="themeToggle" class="icon-btn" title="Toggle light/dark theme" aria-label="Toggle light/dark theme" type="button">🌓</button>` : ""}
      <span id="busyIndicator" class="busy-indicator" style="display:none" role="status" aria-live="polite"><span class="spinner" aria-hidden="true"></span><span id="busyLabel">Working…</span></span>
      <span id="live" class="live mono"></span>
    </div>
  </div>
${tabs}
</header>
<div class="page">
  <section id="view-overview" class="view active">
    ${launcher}
    <div class="bento">
      <div id="hero" class="panel span-8"><div class="empty">Loading…</div></div>
      <div class="panel span-4">
        <div class="panel-head"><h3>Needs a human</h3></div>
        <div id="homeHandoffs"><div class="empty">No handoffs needing review.</div></div>
      </div>
      <div id="glance" class="bento-glance span-8"><div class="empty">Loading…</div></div>
      <div class="panel span-4">
        <div class="panel-head"><h3>Ready to merge</h3></div>
        <div id="homeReady"><div class="empty">No PRs ready to merge.</div></div>
      </div>
      <div class="panel span-12">
        <div class="panel-head"><h3>Latest activity</h3></div>
        <div id="homeActivity" class="home-activity"><div class="empty">No events yet.</div></div>
      </div>
    </div>
  </section>
  ${crewSection}
  ${prSection}
  ${handoffSection}
  ${tracersSection}
  ${changesSection}
  ${timelineSection}
  ${reportSection}
</div>
${projectModal}
<div id="toast" class="toast" role="status" aria-live="polite"></div>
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
