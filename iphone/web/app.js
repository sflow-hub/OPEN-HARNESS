(() => {
  "use strict";

  const root = document.getElementById("harness-remote");
  const phone = root.querySelector(".hr-phone");
  const main = root.querySelector("[data-screen]");
  const nav = root.querySelector(".hr-nav");
  const live = root.querySelector(".hr-sr");
  const tabs = { workspace: "Workspace", agents: "Agents", activity: "Activity" };
  const TAB_SCREENS = new Set(["workspace", "agents", "activity"]);
  const PAGE = 500;
  const POLL_MS = 2200;
  const terminalStates = new Set(["completed", "failed", "interrupted", "cancelled"]);

  const stateLabels = {
    idle: "Available",
    queued: "Queued",
    running: "Running",
    waiting_approval: "Needs approval",
    waiting_input: "Needs input",
    completed: "Completed",
    failed: "Failed",
    interrupted: "Interrupted",
    cancelled: "Cancelled",
  };

  const drafts = Object.create(null);
  const reads = new Map();
  let generation = 0;
  const eventCache = new Map();
  const eventCursors = new Map();
  const pendingApprovals = new Map();
  const awaiting = new Map();
  let agents = [];
  let runs = [];
  let connected = false;
  let host = "";
  let mode = "https";
  let pairState = "";
  let fingerprint = "";
  let machines = [];
  let booting = true;
  let pollError = "";
  let mutationError = "";
  let pollTimer = null;
  let pollInFlight = false;
  let returnFromConnection = null;
  let steering = false;
  let creating = false;
  let deciding = false;
  let connecting = false;

  const view = {
    screen: "connect",
    tab: "workspace",
    agentId: "",
    runId: "",
    origin: "workspace",
    approvalId: "",
  };

  const escape = (value) =>
    String(value).replace(/[&<>"']/g, (char) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char],
    );

  const svg = (paths, w = 15, h = 15) =>
    `<svg class="hr-icon" aria-hidden="true" width="${w}" height="${h}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65">${paths}</svg>`;

  const icons = {
    plus: '<path d="M5 12h14"></path><path d="M12 5v14"></path>',
    back: '<path d="m15 18-6-6 6-6"></path>',
    up: '<path d="m18 15-6-6-6 6"></path>',
    diag: '<path d="M7 17 17 7"></path><path d="M7 7h10v10"></path>',
    cpu: '<rect x="4" y="4" width="16" height="16" rx="2"></rect><rect x="9" y="9" width="6" height="6"></rect><path d="M9 2v2"></path><path d="M15 2v2"></path><path d="M9 20v2"></path><path d="M15 20v2"></path><path d="M2 9h2"></path><path d="M2 15h2"></path><path d="M20 9h2"></path><path d="M20 15h2"></path>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2"></rect><path d="M7 11V7a5 5 0 0 1 10 0v4"></path>',
    chev: '<path d="m9 18 6-6-6-6"></path>',
    user: '<path d="M19 21v-2a4 4 0 0 0-4-4H9a4 4 0 0 0-4 4v2"></path><circle cx="12" cy="7" r="4"></circle>',
    route: '<circle cx="6" cy="19" r="3"></circle><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"></path><circle cx="18" cy="5" r="3"></circle>',
    layers: '<path d="m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83z"></path><path d="m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"></path><path d="m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"></path>',
  };

  const icon = (name) => svg(icons[name] || icons.user);

  function isControlFailed(type) {
    return type === "control.failed";
  }

  function mutationsDisabled() {
    return !connected || Boolean(pollError) || creating || steering || deciding;
  }

  async function bridge(action, args = {}) {
    const handler = window.webkit?.messageHandlers?.harness;
    if (!handler) throw new Error("Native bridge is not available.");
    const payload = { action, ...args };
    try {
      const result = handler.postMessage(payload);
      if (result && typeof result.then === "function") return await result;
      return result;
    } catch (error) {
      throw error instanceof Error ? error : new Error(String(error));
    }
  }

  async function acknowledge(result) {
    if (mode === "paired" && result?.deliveryReceipt) {
      await bridge("received", { requestId: result.deliveryReceipt });
    }
  }

  function agentById(id) {
    return agents.find((item) => item.id === id);
  }

  function runById(id) {
    return runs.find((item) => String(item.id) === String(id));
  }

  function isHermes(agentId) {
    const agent = agentById(agentId);
    return String(agent?.profile?.harness || "").toLowerCase() === "hermes";
  }

  function allowed(run, capability) {
    if (!run) return false;
    if (typeof run[capability] === "boolean") return run[capability];
    return mode === "https" && isHermes(run.agent_id);
  }

  function toneClass(id) {
    let hash = 0;
    for (let i = 0; i < id.length; i += 1) hash = (hash + id.charCodeAt(i) * (i + 3)) % 3;
    return hash === 1 ? "tone-b" : hash === 2 ? "tone-c" : "";
  }

  function agentIcon(id) {
    const hash = id.length % 3;
    return hash === 0 ? icons.user : hash === 1 ? icons.layers : icons.route;
  }

  function avatar(agentId) {
    return `<span class="hr-avatar ${toneClass(agentId)}">${svg(agentIcon(agentId), 21, 21)}</span>`;
  }

  function runLabel(id) {
    return `Run ${String(id).slice(0, 8)}`;
  }

  function uiState(state) {
    if (state === "waiting_approval" || state === "waiting_input") return "waiting";
    if (state === "running" || state === "queued") return state;
    if (state === "failed" || state === "interrupted" || state === "cancelled") return "failed";
    return "idle";
  }

  function statusBadge(state) {
    const label = stateLabels[state] || state.replaceAll("_", " ");
    return `<span class="hr-state ${uiState(state)}">${escape(label)}</span>`;
  }

  function workerLabel(id) {
    const worker = machines.find(machine => machine.id === id);
    return worker ? [worker.name || id, worker.status].filter(Boolean).join(" · ") : id || "—";
  }

  function agentName(agentId) {
    return agentById(agentId)?.name || "Agent";
  }

  function agentState(agentId) {
    const owned = runs.filter((run) => run.agent_id === agentId);
    const active = owned.find((run) => ["running", "waiting_approval", "waiting_input"].includes(run.state))
      || owned.find((run) => run.state === "queued");
    return active?.state || "idle";
  }

  function makeButton(action, label, style = "hr-btn", disabled = false) {
    return `<button type="button" class="${style}" data-act="${action}"${disabled ? " disabled" : ""}>${label}</button>`;
  }

  function back(label) {
    return makeButton("back", `${icon("back")}${escape(label)}`, "hr-back");
  }

  function banner(text, kind = "") {
    if (!text) return "";
    return `<div class="hr-banner${kind ? ` ${kind}` : ""}" role="status">${escape(text)}</div>`;
  }

  function syncBanners() {
    return `${banner(pollError, pollError ? "hr-error" : "")}${banner(mutationError, mutationError ? "hr-error" : "")}`;
  }

  function mergeEvents(existing, page) {
    const map = new Map(existing.map((item) => [item.seq, item]));
    for (const item of page) map.set(item.seq, item);
    return [...map.values()].sort((a, b) => a.seq - b.seq);
  }

  function rebuildApprovals(runId, events) {
    const run = runById(runId);
    if (!run) return;
    for (const [key, value] of [...pendingApprovals.entries()]) {
      if (value.runId === runId) pendingApprovals.delete(key);
    }
    if (run.state !== "waiting_approval") return;
    const resolved = new Set();
    for (const item of events) {
      if (item.type === "approval.resolved") {
        resolved.add(String(item.payload?.approvalId || ""));
      }
    }
    for (const item of events) {
      if (item.type !== "approval.request") continue;
      const approvalId = String(item.payload?.approvalId || "");
      if (!approvalId || resolved.has(approvalId)) continue;
      pendingApprovals.set(approvalId, {
        approvalId,
        runId,
        agentId: run.agent_id,
        detail: String(item.payload?.command || item.payload?.description || "Hermes requests approval."),
        payload: item.payload || {},
      });
    }
  }

  function fetchEvents(runId) {
    if (reads.has(runId)) return reads.get(runId);
    const activeGeneration = generation;
    const read = readEventPages(runId, activeGeneration).finally(() => {
      if (reads.get(runId) === read) reads.delete(runId);
    });
    reads.set(runId, read);
    return read;
  }

  async function readEventPages(runId, activeGeneration) {
    let after = eventCursors.get(runId) || 0;
    let collected = eventCache.get(runId) || [];
    while (true) {
      const page = await bridge("events", { id: runId, after });
      if (activeGeneration !== generation) return;
      const batch = Array.isArray(page.events) ? page.events : [];
      collected = mergeEvents(collected, batch);
      if (batch.length) {
        const last = batch[batch.length - 1].seq;
        if (!Number.isSafeInteger(last) || last <= after) throw new Error("Unexpected event sequence.");
        after = last;
      }
      if (page.run && Array.isArray(page.turns)) page.run.turns = page.turns;
      const index = runs.findIndex((item) => String(item.id) === String(runId));
      if (index >= 0 && page.run) runs[index] = page.run;
      else if (page.run && !runById(runId)) runs.push(page.run);
      if (!batch.length || !(page.hasMore ?? (batch.length >= PAGE))) break;
    }
    eventCache.set(runId, collected);
    eventCursors.set(runId, after);
    rebuildApprovals(runId, collected);
    reconcileControl(runId, collected);
    return collected;
  }

  function reconcileControl(runId, events) {
    const job = awaiting.get(runId);
    if (!job) return;
    const receipt = events.find(item => {
      if (item.seq <= job.after) return false;
      const data = item.payload || {};
      if (job.kind === "approval") {
        return data.approvalId === job.approvalId && (item.type === "approval.resolved" || isControlFailed(item.type));
      }
      return data.text === job.text && (item.type === "run.steered" || isControlFailed(item.type));
    });
    if (!receipt && !terminalStates.has(runById(runId)?.state)) return;
    awaiting.delete(runId);
    if (!receipt || isControlFailed(receipt.type)) {
      mutationError = receipt?.payload?.error || "The run ended before the worker confirmed this action.";
      return;
    }
    if (job.kind === "steer") {
      if ((drafts[job.key] || "").trim() === job.text) delete drafts[job.key];
      announce("Follow-up delivered");
    } else if (view.screen === "approval" && view.approvalId === job.approvalId) {
      view.screen = "run";
      if (receipt.payload.decision !== job.decision) {
        mutationError = "This request was resolved with a different decision. Check the run thread.";
      }
      announce(receipt.payload.decision === "deny" ? "Request denied" : "Request approved");
    }
  }

  function timeline(runId) {
    const run = runById(runId);
    const events = eventCache.get(runId) || [];
    const lines = [];
    const prompt = run?.prompt;
    if (prompt) lines.push(["You", prompt]);
    let stream = "";
    let lastAnswer = "";
    const addAnswer = text => {
      lastAnswer = text;
      lines.push([agentName(run?.agent_id), text]);
    };
    let result = run?.result;
    const flush = () => {
      if (!stream) return;
      addAnswer(stream);
      stream = "";
    };
    for (const item of events) {
      const payload = item.payload || {};
      if (item.type === "message.delta") {
        stream += String(payload.text || payload.delta || payload.content || "");
        continue;
      }
      if (item.type === "message.complete") {
        const text = String(payload.text || payload.content || stream);
        stream = "";
        if (text) addAnswer(text);
        continue;
      }
      flush();
      if (item.type === "tool.start" || item.type === "tool.progress" || item.type === "tool.generating") {
        lines.push([
          String(payload.name || payload.tool || "Tool"),
          String(payload.preview || payload.detail || "Running…"),
        ]);
      } else if (item.type === "tool.complete") {
        lines.push([
          String(payload.name || payload.tool || "Tool"),
          String(payload.result || payload.preview || (payload.error ? "Failed." : "Complete.")),
        ]);
      } else if (item.type === "approval.request") {
        lines.push([
          "Approval requested",
          String(payload.command || payload.description || "Action needs approval."),
        ]);
      } else if (item.type === "approval.resolved") {
        lines.push([
          "You",
          payload.decision === "deny" ? "Denied the request." : ["once", "approve", "always", "session"].includes(payload.decision) ? "Approved the request." : "The request was resolved.",
        ]);
      } else if (item.type === "run.steered") {
        lines.push(["You", String(payload.text || "")]);
      } else if (isControlFailed(item.type)) {
        lines.push(["Coordinator", String(payload.error || payload.message || "Control action failed.")]);
      } else if (item.type === "run.completed" && payload.result) {
        result = payload.result;
      } else if (item.type === "run.failed" || item.type === "run.interrupted") {
        const error = String(payload.error || run?.error || "Run stopped.");
        if (error !== run?.error && !lines.some(([author, body]) => author === "Coordinator" && body === error)) {
          lines.push(["Coordinator", error]);
        }
      }
    }
    flush();
    if (result && String(result) !== lastAnswer) {
      addAnswer(String(result));
    }
    return lines;
  }

  function transcript(events) {
    return `<ol class="hr-timeline">${events
      .map(
        ([who, body]) =>
          `<li><div><b>${escape(who)}</b><p>${escape(body)}</p></div></li>`,
      )
      .join("")}</ol>`;
  }

  function draftField(label, key, placeholder) {
    const value = drafts[key] || "";
    const id = `hr-field-${key.replace(/\W/g, "-")}`;
    return `<label for="${id}"><span>${escape(label)}</span><textarea id="${id}" name="message" maxlength="12000" required data-draft="${escape(key)}" placeholder="${escape(placeholder)}">${escape(value)}</textarea></label>`;
  }

  function featuredRun() {
    return (
      runs.find((run) => run.state === "running") ||
      runs.find((run) => run.state === "waiting_approval" || run.state === "waiting_input") ||
      runs.find((run) => run.state === "queued") ||
      null
    );
  }

  function approvalAlert() {
    const pending = [...pendingApprovals.values()].find((item) => {
      const run = runById(item.runId);
      return run?.state === "waiting_approval" && allowed(run, "canDecide");
    });
    if (!pending) return "";
    const name = agentName(pending.agentId);
    return `<button type="button" class="hr-alert" data-act="open-approval" data-approval="${escape(pending.approvalId)}">${
      icon("lock")
    }<span><strong>${escape(name)} needs approval</strong><small>${escape(pending.detail)}</small></span>${
      icon("chev")
    }</button>`;
  }

  function agentsList() {
    if (!agents.length) {
      return '<p class="hr-empty">No agents in this workspace yet.</p>';
    }
    return `<div class="hr-rows">${agents
      .map(
        (agent) =>
          `<button type="button" class="hr-row" data-agent="${escape(agent.id)}">${avatar(agent.id)}<span class="hr-row-copy"><b>${escape(agent.name)}</b><small>${escape(agent.role || "Agent")}</small></span>${statusBadge(agentState(agent.id))}</button>`,
      )
      .join("")}</div>`;
  }

  function runRow(run) {
    const title = run.prompt || "(No prompt)";
    return `<button type="button" class="hr-row hr-runrow" data-run="${escape(run.id)}">${avatar(run.agent_id)}<span class="hr-row-copy"><b>${escape(title)}</b><small>${escape(agentName(run.agent_id))} · ${escape(runLabel(run.id))}</small></span>${statusBadge(run.state)}</button>`;
  }

  function connectView() {
    const paired = mode === "paired";
    const hints = {
      pending: "Compare the phone fingerprint below with the one on your desktop, then confirm the phone in Remote Access.",
      revoked: "This phone’s access was revoked. Forget this desktop to pair again.",
      unknown: "The desktop has no active pairing for this phone. Forget it to scan a new invitation.",
      capacity: "The desktop has reached its phone limit. Revoke an unused phone on the desktop to continue.",
      expired: "This pairing invitation has expired. Forget it, then generate a new code on the desktop.",
      locked: "Unlock the iPhone to reconnect to your desktop.",
      unreadable: "The saved pairing could not be read. Forget this desktop, then scan a new code.",
      offline: "Waiting for the desktop. Keep Open Harness running and Remote Access enabled.",
      unavailable: "Remote Access is unavailable on this desktop."
    };
    const busy = booting ? "Checking session…" : "";
    return `${banner(busy)}${syncBanners()}
      <section class="hr-connect" aria-labelledby="connect-title">
        <div class="hr-connect-mark" aria-hidden="true">
          <span class="hr-logo"><b></b><b></b><b></b></span>
        </div>
        <h1 id="connect-title">${paired ? (pairState === "pending" ? "Confirm this iPhone" : "Paired desktop") : "Connect"}</h1>
        <p>${paired ? escape(hints[pairState] || "Connecting to your desktop…") : "Scan the QR code in Remote Access on your desktop to follow agents across networks."}</p>
        ${paired ? `<p class="hr-sub">${escape(host)}</p>${pairState === "pending" ? `<code style="display:block;overflow-wrap:anywhere">${escape(fingerprint)}</code>` : ""}
          ${makeButton("disconnect","Forget desktop","hr-btn hr-outline",false)}` :
          `${makeButton("pair","Pair with desktop","hr-btn hr-wide",booting)}
          ${makeButton("connect","Connect with HTTPS","hr-btn hr-outline",booting)}`}
      </section>`;
  }

  function workspaceView() {
    const hero = featuredRun();
    const heroBlock = hero
      ? `<button type="button" class="hr-hero" data-run="${escape(hero.id)}" aria-label="Open featured run ${escape(runLabel(hero.id))}">
          <span class="hr-between hr-mono"><span class="hr-runlabel"><span class="hr-pulse" aria-hidden="true"><b></b><b></b><b></b></span>${escape(stateLabels[hero.state] || hero.state)}</span><span>${escape(runLabel(hero.id))}</span></span>
          <span class="hr-hero-body"><span class="hr-hero-title">${escape(hero.prompt || "Active task")}</span></span>
          <span class="hr-hero-foot"><span class="hr-machine">${icon("cpu")}${escape(agentName(hero.agent_id))}${hero.machine_id ? ` · ${escape(hero.machine_id)}` : ""}</span>${icon("diag")}</span>
        </button>`
      : '<p class="hr-empty">No active runs. Queue a task to get started.</p>';
    return `${syncBanners()}
      <div class="hr-heading"><h1>Workspace</h1>${makeButton("new", `${icon("plus")}New run`, "hr-btn hr-outline", mutationsDisabled())}</div>
      ${heroBlock}
      ${approvalAlert()}
      <section class="hr-section"><h2>Your agents</h2>${agentsList()}</section>`;
  }

  function agentsView() {
    return `${syncBanners()}<div class="hr-heading"><h1>Agents</h1>${makeButton("new", `${icon("plus")}New run`, "hr-btn hr-outline", mutationsDisabled())}</div>${agentsList()}`;
  }

  function activityView() {
    const body = runs.length
      ? `<div class="hr-rows">${runs.map(runRow).join("")}</div>`
      : '<p class="hr-empty">No runs yet.</p>';
    return `${syncBanners()}<div class="hr-heading"><h1>Activity</h1></div><h2>Recent runs</h2>${body}`;
  }

  function agentView() {
    const agent = agentById(view.agentId);
    if (!agent) {
      return `${back(tabs[view.tab])}${syncBanners()}${banner("Agent unavailable.", "hr-error")}`;
    }
    const owned = runs.filter((run) => run.agent_id === agent.id);
    const runsBody = owned.length
      ? `<div class="hr-rows">${owned.map(runRow).join("")}</div>`
      : '<p class="hr-empty">No runs for this agent yet.</p>';
    const activity =
      agentState(agent.id) === "idle"
        ? "Available"
        : stateLabels[agentState(agent.id)] || "Active";
    return `${back(tabs[view.tab])}${syncBanners()}
      <div class="hr-between"><h1>${escape(agent.name)}</h1>${avatar(agent.id)}</div>
      <div class="hr-meta">${escape(agent.role || "Agent")}</div>
      <dl class="hr-facts">
        <div><dt>Status</dt><dd>${escape(activity)}</dd></div>
        <div><dt>Harness</dt><dd>${escape(agent.profile?.harness || "—")}</dd></div>
        ${mode === "paired" ? `<div><dt>Worker</dt><dd>${escape(workerLabel(agent.machineId))}</dd></div>` : ""}
        <div><dt>Runs</dt><dd>${escape(String(owned.length))}</dd></div>
      </dl>
      <div class="hr-actions">${makeButton("new", `${icon("plus")}New run`, "hr-btn", mutationsDisabled())}</div>
      <section class="hr-section"><h2>Runs</h2>${runsBody}</section>`;
  }

  function runView() {
    const run = runById(view.runId);
    if (!run) {
      return `${back(tabs[view.origin] || "Workspace")}${syncBanners()}${banner("Run unavailable.", "hr-error")}`;
    }
    const agent = agentById(run.agent_id);

    const lines = timeline(run.id);
    const replyKey = `reply-${run.id}`;
    const canSteer = connected && allowed(run, "canSteer") && (run.state === "running" || run.state === "waiting_input");
    const canApprove = connected && allowed(run, "canDecide") && run.state === "waiting_approval" && [...pendingApprovals.values()].some(item => item.runId === run.id);
    const where =
      view.origin === "agent"
        ? agent?.name || "Agent"
        : tabs[view.origin] || tabs[view.tab] || "Workspace";
    const steerDisabled = mutationsDisabled() || awaiting.has(run.id) || !canSteer || !(drafts[replyKey] || "").trim();
    const turns = run.turns || [];
    const latest = turns.at(-1);
    const history = turns.slice(0, Math.max(0, turns.findIndex(turn => turn.id === run.id))).map(turn =>
      `<article><strong>You</strong><p>${escape(turn.prompt)}</p><strong>Agent</strong><p>${escape(turn.result || stateLabels[turn.state] || turn.state)}</p></article>`
    ).join("");
    const thread =
      lines.length > 0
        ? transcript(lines)
        : '<p class="hr-empty">No events yet for this run.</p>';
    return `${back(where)}${syncBanners()}
      <div class="hr-between"><span class="hr-mono">${escape(runLabel(run.id))}</span>${statusBadge(run.state)}</div>
      <div class="hr-stack"><h1>Conversation</h1></div>
      <div class="hr-meta">${escape(agent?.name || "Agent")}${run.machine_id ? ` · ${escape(run.machine_id)}` : ""}</div>
      ${awaiting.has(run.id) ? banner("Waiting for the worker to confirm.") : ""}
      ${run.error ? banner(run.error, "hr-error") : ""}
      ${canApprove ? `<div class="hr-actions">${makeButton("open-approval", `Review request ${icon("chev")}`, "hr-btn", mutationsDisabled())}</div>` : ""}
      <section class="hr-section">${history}${thread}</section>
      ${
        canSteer
          ? `<form class="hr-form" data-form="reply" novalidate>
              ${draftField(`Message ${agent?.name || "agent"}`, replyKey, `Message ${agent?.name || "agent"}…`)}
              ${makeButton("send", `Send to ${escape(agent?.name || "agent")}${icon("up")}`, "hr-btn", steerDisabled)}
            </form>`
          : ""
      }
      ${latest && latest.id !== run.id ? `<button class="hr-btn" data-run="${escape(latest.id)}">Open latest turn</button>` :
        terminalStates.has(run.state) && latest ? `<form class="hr-form" data-form="continue">${draftField("Reply",replyKey,"Continue the conversation…")}${makeButton("send","Send reply","hr-btn",mutationsDisabled() || !(drafts[replyKey] || "").trim())}</form>` : ""}`;
  }

  function approvalView() {
    const pending = pendingApprovals.get(view.approvalId);
    const run = pending ? runById(pending.runId) : runById(view.runId);
    if (!pending || run?.state !== "waiting_approval" || !allowed(run, "canDecide")) {
      return `${back("Run thread")}${syncBanners()}${banner("No pending approval for this run.", "hr-error")}`;
    }
    const payload = pending.payload || {};
    const action = String(payload.command || payload.description || pending.detail);
    const busy = deciding || awaiting.has(run.id);
    return `${back(view.origin === "run" ? "Run thread" : "Workspace")}${syncBanners()}
      <h1>Review request</h1>
      <div class="hr-meta">${escape(agentName(run.agent_id))} · ${escape(runLabel(run.id))}</div>
      <div class="hr-stack">
        <section class="hr-card hr-approval-card" role="group">
          <span class="hr-mono">Requested action</span>
          <h3>${escape(payload.title || "Approval needed")}</h3>
          <code class="hr-code">${escape(action)}</code>
        </section>
      </div>
      <dl class="hr-facts">
        <div><dt>Run</dt><dd>${escape(run.prompt || "Run")}</dd></div>
        <div><dt>Worker</dt><dd>${escape(run.machine_id ? workerLabel(run.machine_id) : "Unassigned")}</dd></div>
        <div><dt>Permission</dt><dd>This action only</dd></div>
      </dl>
      <div class="hr-actions">
        ${makeButton("allow", busy ? "Waiting…" : "Approve once", "hr-btn", mutationsDisabled() || busy)}
        ${makeButton("deny", busy ? "Waiting…" : "Deny", "hr-btn hr-outline", mutationsDisabled() || busy)}
      </div>`;
  }

  function composeView() {
    const agent = agentById(view.agentId || agents[0]?.id || "");
    const pick = view.agentId || agent?.id || "";
    const key = `new-${pick}`;
    const options = agents
      .map(
        (item) =>
          `<option value="${escape(item.id)}"${item.id === pick ? " selected" : ""}>${escape(item.name)} · ${escape(item.role || "Agent")}</option>`,
      )
      .join("");
    const disabled = mutationsDisabled() || !agents.length || !(drafts[key] || "").trim();
    const label =
      view.origin === "agent"
        ? agent?.name || "Agent"
        : view.origin === "run"
          ? "Run thread"
          : tabs[view.origin] || tabs[view.tab];
    return `${back(label)}${syncBanners()}
      <h1>New run</h1>
      ${
        agents.length
          ? `<form class="hr-form" data-form="new" novalidate>
            <label for="hr-agent-pick"><span>Agent</span><select id="hr-agent-pick" data-pick name="agent"${mutationsDisabled() ? " disabled" : ""}>${options}</select></label>
            ${draftField("Task", key, `What should ${agent?.name || "this agent"} do?`)}
            <p class="hr-sub">The coordinator queues this task when a run slot opens.</p>
            ${makeButton("send", creating ? "Queueing…" : `Queue run ${icon("diag")}`, "hr-btn", disabled)}
          </form>`
          : '<p class="hr-empty">Add an agent on the desktop workspace before queuing a run.</p>'
      }`;
  }

  function connectionView() {
    const previous =
      tabs[returnFromConnection?.screen] ||
      (returnFromConnection?.screen === "run"
        ? "Run thread"
        : returnFromConnection?.screen === "agent"
          ? agentName(returnFromConnection.agentId)
          : "Workspace");
    return `${back(previous || "Workspace")}${syncBanners()}<h1>Connection</h1>
      <div class="hr-meta">${host ? escape(host) : "Not connected"}</div>
      <dl class="hr-facts">
        <div><dt>Coordinator</dt><dd>${connected && !pollError ? "Online" : "Offline"}</dd></div>
        <div><dt>Host</dt><dd>${host ? escape(host) : "—"}</dd></div>
        ${mode === "paired" ? machines.map(machine => `<div><dt>${escape(machine.name || machine.id)}</dt><dd>${escape(machine.status || "Unknown")}${machine.lastSeenAt ? ` · ${escape(machine.lastSeenAt)}` : ""}</dd></div>`).join("") : ""}
        <div><dt>Agents</dt><dd>${agents.length ? escape(String(agents.length)) : "—"}</dd></div>
      </dl>
      <div class="hr-stack">
        <p>${connected ? "Disconnect to clear this session and its drafts." : "Connect from the start screen to resume live runs."}</p>
        ${connected ? makeButton("disconnect", mode === "paired" ? "Forget desktop" : "Disconnect", "hr-btn hr-outline", false) : makeButton("connect", "Connect", "hr-btn hr-outline", booting)}
      </div>`;
  }



  const renderers = {
    connect: connectView,
    workspace: workspaceView,
    agents: agentsView,
    activity: activityView,
    agent: agentView,
    run: runView,
    approval: approvalView,
    new: composeView,
    connection: connectionView,
  };

  function announce(text) {
    live.textContent = text || "";
  }

  function captureFieldFocus() {
    const el = document.activeElement;
    if (!el || !main.contains(el) || !el.matches("textarea, select, input")) return null;
    return {
      draft: el.dataset?.draft || "",
      value: el.value,
    };
  }



  function render({ force = false } = {}) {
    const online = connected && !pollError;
    phone.classList.toggle("hr-off", !online);
    const signal = root.querySelector("[data-signal]");
    signal.textContent = online ? "Online" : "Offline";
    root.querySelector('[data-act="connection"]').setAttribute(
      "aria-label",
      `Connection, ${online ? "online" : "offline"}`,
    );
    nav.classList.toggle("hr-hidden", !connected || view.screen === "connect");
    root.querySelectorAll("[data-tab]").forEach((btn) => {
      if (btn.dataset.tab === view.tab && TAB_SCREENS.has(view.screen)) {
        btn.setAttribute("aria-current", "page");
      } else {
        btn.removeAttribute("aria-current");
      }
    });
    const body = renderers[view.screen]?.() || connectView();
    const focused = !force ? captureFieldFocus() : null;
    if (focused?.draft) drafts[focused.draft] = focused.value;
    if (!focused) {
      main.innerHTML = body;
    } else {
      const submit = main.querySelector('[data-act="send"]');
      if (submit) {
        submit.disabled = sendDisabled(focused.draft, submit.form?.dataset.form);
      }
    }
  }

  function navigate(next, notice, { force = true } = {}) {
    Object.assign(view, next);
    mutationError = "";
    render({ force });
    announce(notice || main.querySelector("h1")?.textContent || "");
    const focus =
      main.querySelector(".hr-back") ||
      root.querySelector(`[data-tab="${view.tab}"]`) ||
      main.querySelector("button, textarea, select");
    focus?.focus({ preventScroll: true });
  }

  function goBack() {
    if (view.screen === "connection") return navigate(returnFromConnection || { screen: view.tab, origin: view.tab });
    if ((view.screen === "run" || view.screen === "new") && view.origin === "agent") {
      return navigate({ screen: "agent" });
    }
    if ((view.screen === "approval" || view.screen === "new") && view.origin === "run") {
      return navigate({ screen: "run" });
    }
    return navigate({ screen: view.tab, origin: view.tab });
  }

  function sendDisabled(draftKey, formKind) {
    return mutationsDisabled() || (formKind === "reply" && (awaiting.has(view.runId) || !allowed(runById(view.runId), "canSteer") || !["running", "waiting_input"].includes(runById(view.runId)?.state))) || !(drafts[draftKey] || "").trim();
  }

  function clearIdentityState() {
    agents = [];
    runs = [];
    machines = [];
    eventCache.clear();
    eventCursors.clear();
    pendingApprovals.clear();
    awaiting.clear();
    reads.clear();
    for (const key of Object.keys(drafts)) delete drafts[key];
    returnFromConnection = null;
    view.agentId = "";
    view.runId = "";
    view.approvalId = "";
    pollError = "";
  }

  async function refreshLists() {
    const activeGeneration = generation;
    const [agentPage, runPage, machinePage] = await Promise.all([bridge("agents"), bridge("runs"), mode === "paired" ? bridge("machines") : null]);
    if (activeGeneration !== generation) return;
    machines = Array.isArray(machinePage?.machines) ? machinePage.machines : [];
    agents = Array.isArray(agentPage.agents) ? agentPage.agents : [];
    const priorTurns = runById(view.runId)?.turns;
    runs = Array.isArray(runPage.runs) ? runPage.runs : [];
    const watched = runById(view.runId);
    if (watched && priorTurns) watched.turns = priorTurns;
    const watch = new Set(runs.filter(run => run.state === "waiting_approval").map(run => run.id));
    if (view.runId && (view.screen === "run" || view.screen === "approval")) watch.add(view.runId);
    for (const runId of awaiting.keys()) watch.add(runId);
    await Promise.all([...watch].map(fetchEvents));
  }

  async function poll() {
    if ((!connected && mode !== "paired") || document.visibilityState !== "visible" || pollInFlight) return;
    const activeGeneration = generation;
    pollInFlight = true;
    try {
      if (mode === "paired") {
        const session = await bridge("session");
        if (activeGeneration !== generation) return;
        if (!session.connected || !connected) { await applySession(session); return; }
      }
      await refreshLists();
      if (activeGeneration === generation) pollError = "";
    } catch (error) {
      if (activeGeneration === generation) pollError = error.message;
    } finally {
      if (activeGeneration === generation) { pollInFlight = false; render(); }
    }
  }

  function startPoll() {
    stopPoll();
    pollTimer = window.setInterval(() => {
      poll().catch(() => {});
    }, POLL_MS);
  }

  function stopPoll() {
    if (pollTimer) window.clearInterval(pollTimer);
    pollTimer = null;
  }

  async function applySession(session) {
    const wasConnected = connected;
    mode = session?.mode || "https";
    pairState = session?.state || "";
    fingerprint = session?.fingerprint || "";
    connected = Boolean(session?.connected);
    host = String(session?.host || "");
    const grantLost = ["unavailable", "revoked", "unknown", "expired"].includes(pairState);
    if (!connected && (wasConnected || grantLost)) {
      generation++;
      pollInFlight = false;
      creating = steering = deciding = false;
      if (grantLost) clearIdentityState();
    }
    if (connected) {
      const activeGeneration = generation;
      view.screen = TAB_SCREENS.has(view.screen) ? view.screen : "workspace";
      view.tab = TAB_SCREENS.has(view.tab) ? view.tab : "workspace";
      try {
        await refreshLists();
        if (generation !== activeGeneration) return;
        pollError = "";
      } catch (error) {
        if (generation !== activeGeneration) return;
        pollError = error.message;
      }
      startPoll();
    } else {
      if (mode === "paired" && !["revoked", "unknown", "expired"].includes(pairState)) startPoll(); else stopPoll();
      view.screen = "connect";
    }
    render({ force: true });
  }

  async function boot() {
    booting = true;
    render({ force: true });
    try {
      const session = await bridge("session");
      await applySession(session);
    } catch (error) {
      connected = false;
      host = "";
      pollError = error instanceof Error ? error.message : String(error);
      view.screen = "connect";
      render({ force: true });
    } finally {
      booting = false;
      render({ force: true });
    }
  }

  async function handleConnect(action = "connect") {
    if (connecting) return;
    connecting = true;
    mutationError = "";
    try {
      const session = await bridge(action);
      await applySession(session);
      if (!connected) return;
      announce("Connected");
      navigate({ screen: "workspace", tab: "workspace", origin: "workspace" }, "Connected");
    } catch (error) {
      mutationError = error instanceof Error ? error.message : String(error);
      render({ force: true });
    } finally { connecting = false; }
  }

  async function handleDisconnect() {
    mutationError = "";
    generation++;
    pollInFlight = false;
    creating = false;
    steering = false;
    deciding = false;
    try {
      const session = await bridge("disconnect");
      clearIdentityState();
      await applySession(session);
      announce("Disconnected");
    } catch (error) {
      mutationError = error instanceof Error ? error.message : String(error);
      render({ force: true });
    }
  }

  function upsertRun(run) {
    const index = runs.findIndex((item) => String(item.id) === String(run.id));
    if (index >= 0) runs[index] = run;
    else runs.push(run);
  }

  async function submitNew(form) {
    const field = form.querySelector("[data-draft]");
    const select = form.querySelector("[data-pick]");
    const previous = form.dataset.form === "continue" ? runById(view.runId) : null;
    if (form.dataset.form === "continue" && !previous) return;
    const agentId = previous?.agent_id || select?.value || view.agentId;
    const prompt = field?.value.trim();
    if (mutationsDisabled() || !prompt || !agentId) return;
    creating = true;
    mutationError = "";
    render({ force: true });
    const activeGeneration = generation;
    let run = null;
    try {
      run = await bridge("create", { agentId, prompt, ...(previous ? {replyToRunId:previous.id} : {}) });
      if (activeGeneration !== generation) return;
      if (typeof run?.id !== "string" || !run.id || run.agent_id !== agentId || typeof run.state !== "string") {
        throw new Error("The coordinator did not confirm the new run. Check Activity before resubmitting.");
      }
      delete drafts[field.dataset.draft];
      upsertRun(run);
      eventCache.delete(run.id);
      eventCursors.delete(run.id);
      navigate(
        { screen: "run", tab: "activity", agentId, runId: run.id, origin: "activity" },
        "Run queued",
      );
      await acknowledge(run);
      try {
        await fetchEvents(run.id);
        if (activeGeneration !== generation) return;
        render();
      } catch (error) {
        if (activeGeneration !== generation) return;
        pollError = error instanceof Error ? error.message : String(error);
        render({ force: true });
      }
    } catch (error) {
      if (activeGeneration !== generation) return;
      mutationError = error.message;
      render({ force: true });
    } finally {
      if (activeGeneration === generation) { creating = false; render(); }
    }
  }

  async function submitControl(job, request) {
    if (mutationsDisabled() || awaiting.has(job.runId)) return;
    const activeGeneration = generation;
    steering = job.kind === "steer";
    deciding = job.kind === "approval";
    mutationError = "";
    render({ force: true });
    try {
      await fetchEvents(job.runId);
      if (activeGeneration !== generation) return;
      const run = runById(job.runId);
      const state = run?.state;
      const available = job.kind === "approval"
        ? allowed(run, "canDecide") && state === "waiting_approval" && pendingApprovals.has(job.approvalId)
        : allowed(run, "canSteer") && ["running", "waiting_input"].includes(state);
      if (!available) throw new Error("This action is no longer available. Check the run thread.");
      job.after = eventCursors.get(job.runId) || 0;
      const ack = await bridge(job.kind, { id: job.runId, ...request });
      if (ack?.ok !== true || ack.pending !== true) {
        throw new Error("Delivery could not be confirmed. Check the run thread before trying again.");
      }
      if (activeGeneration !== generation) return;
      awaiting.set(job.runId, job);
      announce("Waiting for worker confirmation");
      await acknowledge(ack);
      await fetchEvents(job.runId);
    } catch (error) {
      if (activeGeneration === generation) mutationError = error.message;
    } finally {
      if (activeGeneration === generation) { steering = false; deciding = false; render(); }
    }
  }

  async function submitReply(form) {
    const field = form.querySelector("[data-draft]");
    const run = runById(view.runId);
    const text = field?.value.trim();
    if (!run || !text || !allowed(run, "canSteer") || !["running", "waiting_input"].includes(run.state)) return;
    return submitControl({ kind:"steer", runId:run.id, key:field.dataset.draft, text }, { text });
  }

  async function submitApproval(decision) {
    const request = pendingApprovals.get(view.approvalId);
    if (!request || runById(request.runId)?.state !== "waiting_approval" || !allowed(runById(request.runId), "canDecide")) return;
    const { runId, approvalId } = request;
    return submitControl({ kind:"approval", runId, approvalId, decision }, { approvalId, decision });
  }

  function openApproval(approvalId) {
    const pending = pendingApprovals.get(approvalId);
    if (!pending) return;
    navigate({
      screen: "approval",
      approvalId,
      runId: pending.runId,
      agentId: pending.agentId,
      origin: view.screen,
    });
  }

  root.addEventListener("click", (event) => {
    const btn = event.target.closest("button");
    if (!btn || btn.disabled) return;
    if (btn.dataset.tab && connected) {
      return navigate({ screen: btn.dataset.tab, tab: btn.dataset.tab, origin: btn.dataset.tab });
    }
    if (btn.dataset.agent) {
      return navigate({
        screen: "agent",
        agentId: btn.dataset.agent,
        origin: TAB_SCREENS.has(view.screen) ? view.screen : view.tab,
      });
    }
    if (btn.dataset.run) {
      const run = runById(btn.dataset.run);
      if (!run) return;
      navigate({
        screen: "run",
        runId: run.id,
        agentId: run.agent_id,
        origin: TAB_SCREENS.has(view.screen) ? view.screen : view.origin,
      });
      const activeGeneration = generation;
      fetchEvents(run.id)
        .then(() => { if (activeGeneration === generation) render(); })
        .catch((error) => {
          if (activeGeneration !== generation) return;
          pollError = error instanceof Error ? error.message : String(error);
          render({ force: true });
        });
      return;
    }
    if (btn.dataset.approval) return openApproval(btn.dataset.approval);
    switch (btn.dataset.act) {
      case "pair":
      case "connect":
        handleConnect(btn.dataset.act).catch(() => {});
        break;
      case "disconnect":
        handleDisconnect().catch(() => {});
        break;
      case "connection":
        if (!connected) return mode === "paired" ? poll() : navigate({ screen: "connect" });
        if (view.screen === "connection") goBack();
        else {
          returnFromConnection = { ...view };
          navigate({ screen: "connection", origin: view.tab });
        }
        break;
      case "back":
        goBack();
        break;
      case "new":
        navigate({
          screen: "new",
          agentId: view.agentId,
          origin: view.screen,
        });
        break;
      case "send":
        if (["new","continue"].includes(btn.form?.dataset.form)) submitNew(btn.form).catch(() => {});
        else if (btn.form?.dataset.form === "reply") submitReply(btn.form).catch(() => {});
        break;
      case "open-approval": {
        const pending = [...pendingApprovals.values()].find(
          (item) => String(item.runId) === String(view.runId),
        );
        if (pending) openApproval(pending.approvalId);
        else mutationError = "No pending approval for this run.";
        render({ force: true });
        break;
      }
      case "allow":
        submitApproval("once").catch(() => {});
        break;
      case "deny":
        submitApproval("deny").catch(() => {});
        break;
      default:
        break;
    }
  });

  root.addEventListener("input", (event) => {
    const key = event.target.dataset?.draft;
    if (!key) return;
    drafts[key] = event.target.value;
    const button = event.target.form?.querySelector('[data-act="send"]');
    if (button) button.disabled = sendDisabled(key, button.form?.dataset.form);
  });

  root.addEventListener("change", (event) => {
    if (event.target.matches("[data-pick]")) {
      view.agentId = event.target.value;
      render({ force: true });
      main.querySelector("[data-pick]")?.focus({ preventScroll: true });
    }
  });

  root.addEventListener("submit", (event) => {
    event.preventDefault();
    const form = event.target;
    if (["new","continue"].includes(form.dataset.form)) submitNew(form).catch(() => {});
    else if (form.dataset.form === "reply") submitReply(form).catch(() => {});
  });

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && (connected || mode === "paired")) {
      startPoll();
      poll().catch(() => {});
      return;
    }
    stopPoll();
  });

  boot().catch(() => {
    booting = false;
    view.screen = "connect";
    render({ force: true });
  });
})();
