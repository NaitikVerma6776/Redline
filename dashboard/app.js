const overviewEl = document.getElementById("overview");
const liveEl = document.getElementById("live");
const historyEl = document.getElementById("history");
const recoveryEl = document.getElementById("recovery");
const recoveryEventsEl = document.getElementById("recovery-events");
const safetyEl = document.getElementById("safety");
const refreshLabel = document.getElementById("refresh-label");
const demoBanner = document.getElementById("demo-banner");
const demoMode = new URLSearchParams(window.location.search).get("demo") === "1";
demoBanner.hidden = !demoMode;

function metricText(metric) {
  return metric?.available ? String(metric.value) : "Unavailable";
}

function text(value) {
  return value === null || value === undefined || value === "" ? "Unavailable" : String(value);
}

function row(label, value, status) {
  const item = document.createElement("div");
  const term = document.createElement("dt");
  const detail = document.createElement("dd");
  term.textContent = label;
  if (status) {
    const badge = document.createElement("span");
    badge.className = `status ${status}`;
    badge.textContent = value;
    detail.append(badge);
  } else {
    detail.textContent = value;
  }
  item.append(term, detail);
  return item;
}

function renderOverview(snapshot) {
  overviewEl.replaceChildren(
    row("Workflow status", snapshot.overview.workflowStatus, snapshot.overview.workflowStatus),
    row("Total scans", metricText(snapshot.overview.totalScans)),
    row("Issues discovered", metricText(snapshot.overview.issuesDiscovered)),
    row("Fixes attempted", metricText(snapshot.overview.fixesAttempted)),
    row("Fixes completed", metricText(snapshot.overview.fixesCompleted)),
    row("Successful validations", metricText(snapshot.overview.validationsSucceeded)),
    row("Failed validations", metricText(snapshot.overview.validationsFailed)),
    row("Pull requests created", metricText(snapshot.overview.pullRequestsCreated)),
  );
}

function renderLive(snapshot) {
  liveEl.replaceChildren(
    row("Stage", snapshot.live.stage, snapshot.live.stage),
    row("Workflow ID", text(snapshot.live.workflowId)),
    row("Last activity", text(snapshot.live.lastActivityAt)),
    row("Progress", snapshot.live.progress),
    row("Error", snapshot.live.error ? snapshot.live.error : "None"),
  );
}

function renderHistory(snapshot) {
  historyEl.replaceChildren();
  if (!snapshot.history.available) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = snapshot.history.reason ?? "Unavailable";
    historyEl.append(empty);
    return;
  }
  if (snapshot.history.items.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "No issues are recorded in the latest successful scan.";
    historyEl.append(empty);
    return;
  }
  const table = document.createElement("table");
  table.innerHTML = "<thead><tr><th>Issue</th><th>Severity</th><th>Fix</th><th>Files changed</th><th>Tests</th><th>Validation</th><th>Quality gate</th><th>PR outcome</th><th>Pull request</th></tr></thead>";
  const body = document.createElement("tbody");
  for (const item of snapshot.history.items) {
    const tr = document.createElement("tr");
    const cells = [
      item.issueKey,
      text(item.severity),
      text(item.fixStatus),
      Array.isArray(item.filesChanged) ? item.filesChanged.join(", ") || "None" : "Unavailable",
      item.testResult,
      text(item.validationStatus),
      text(item.qualityGate),
      text(item.pullRequestStatus),
      text(item.pullRequestUrl),
    ];
    for (const cell of cells) {
      const td = document.createElement("td");
      td.textContent = cell;
      tr.append(td);
    }
    body.append(tr);
  }
  table.append(body);
  historyEl.append(table);
}

function renderRecovery(snapshot) {
  recoveryEl.replaceChildren(
    row("Previous workflow", text(snapshot.recovery.previousWorkflowId)),
    row("Previous status", text(snapshot.recovery.previousStatus)),
    row(
      "Retry attempts",
      snapshot.recovery.retryAttempts
        ? Object.entries(snapshot.recovery.retryAttempts)
            .map(([stage, count]) => `${stage}: ${count}`)
            .join(", ") || "None recorded"
        : "Unavailable",
    ),
    row(
      "Human intervention",
      snapshot.recovery.humanInterventionRequired
        ? snapshot.recovery.humanInterventionReason ?? "Required"
        : "Not required",
    ),
  );
  recoveryEventsEl.replaceChildren();
  if (snapshot.recovery.events.length === 0) {
    const empty = document.createElement("p");
    empty.className = "empty";
    empty.textContent = "No recovery events are recorded.";
    recoveryEventsEl.append(empty);
    return;
  }
  const list = document.createElement("ul");
  for (const event of snapshot.recovery.events) {
    const item = document.createElement("li");
    item.textContent = `${text(event.timestamp)} · ${event.event} · ${event.detail}`;
    list.append(item);
  }
  recoveryEventsEl.append(list);
}

function renderSafety(snapshot) {
  safetyEl.replaceChildren(
    row("Default branch protection", snapshot.safety.defaultBranchProtection),
    row("Auto-merge", snapshot.safety.autoMerge),
    row("Quality-gate enforcement", snapshot.safety.qualityGateEnforcement),
    row("Secret redaction", snapshot.safety.secretRedaction),
  );
}

async function refresh() {
  const endpoint = demoMode ? "/api/snapshot?demo=1" : "/api/snapshot";
  const response = await fetch(endpoint, { cache: "no-store" });
  if (!response.ok) {
    throw new Error(`Snapshot request failed with ${response.status}`);
  }
  const snapshot = await response.json();
  renderOverview(snapshot);
  renderLive(snapshot);
  renderHistory(snapshot);
  renderRecovery(snapshot);
  renderSafety(snapshot);
  refreshLabel.textContent = `Updated ${snapshot.generatedAt}. Refreshing every ${snapshot.refreshMs} ms.`;
  return snapshot.refreshMs;
}

async function start() {
  let refreshMs = 5000;
  try {
    refreshMs = await refresh();
  } catch (error) {
    refreshLabel.textContent = error instanceof Error ? error.message : String(error);
  }
  setInterval(() => {
    refresh().catch((error) => {
      refreshLabel.textContent = error instanceof Error ? error.message : String(error);
    });
  }, refreshMs);
}

void start().catch((error) => {
  refreshLabel.textContent = error instanceof Error ? error.message : String(error);
});
