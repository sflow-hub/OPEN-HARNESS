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
  const pendingReplies = new Map();
  const reads = new Map();
  // Route changes invalidate reads. Writes still belong to the same paired Mac.
  let readGeneration = 0, pairingGeneration = 0;
  const eventCache = new Map();
  const eventCursors = new Map();
  const pendingApprovals = new Map();
  const awaiting = new Map();
  let agents = [];
  let runs = [];
  let connected = false;
  let host = "";
  let mode = "https";
  let modern = false, nearby = false, comparison = "", lastSeen = null;
  let canApproveOnPhone = true, relayAvailable = false, useRelay = false;
  let cellularTest = false, route = "", switchingRoute = false;
  let draftTimer = null, savedKey = "", lastMarkup = "";
  let canEnterCode = false;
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
  let sendingKey = "";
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
    return !connected || switchingRoute || Boolean(pollError) || (cellularTest && route !== "cellular") || Boolean(sendingKey) || steering || deciding;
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
    if (!run || (capability === "canDecide" && !canApproveOnPhone)) return false;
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
    const offline = pollError
      ? `<div class="hr-banner hr-error hr-retry" role="status"><span>${escape(pollError)}</span>${makeButton("retry", "Retry", "hr-btn hr-outline")}</div>`
      : "";
    return `<div data-messages>${offline}${banner(mutationError, "hr-error")}</div>`;
  }

  function pollMessage(error) {
    if (cellularTest && !error?.message) return "Couldn’t reach your Mac over cellular. Check mobile data for Open Harness or end the test in Devices.";
    const text = error?.message || "";
    if (!text || /^(load failed|failed to fetch|network request failed|the desktop is offline or unreachable\.?)$/i.test(text)) {
      return "Can’t reach the desktop. Check your connection and keep Open Harness open on the Mac. Retrying automatically.";
    }
    return text;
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
    const activeRead = readGeneration;
    const read = readEventPages(runId, activeRead).catch(error => {
      if (activeRead === readGeneration) throw error;
    }).finally(() => {
      if (reads.get(runId) === read) reads.delete(runId);
    });
    reads.set(runId, read);
    return read;
  }

  async function readEventPages(runId, activeRead) {
    let after = eventCursors.get(runId) || 0;
    let collected = eventCache.get(runId) || [];
    while (true) {
      const page = await bridge("events", { id: runId, after });
      if (activeRead !== readGeneration) return;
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
      if ((drafts[job.key] || "").trim() === job.text) { delete drafts[job.key]; if (job.key === savedKey) rememberDraft(job.key); }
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
    const finalText = String(result || "").trim();
    // After a partial reconnect the finished run can arrive before its remaining deltas.
    if (stream && finalText && finalText.startsWith(stream.trim())) stream = String(result);
    flush();
    // A stream can include progress paragraphs before the final answer returned by the run.
    const streamed = lastAnswer.trim();
    if (finalText && streamed !== finalText && !streamed.endsWith("\n" + finalText)) {
      addAnswer(String(result));
    }
    return lines;
  }

  function transcript(events, historyLength) {
    return `<ol class="hr-timeline">${events
      .map(
        ([who, body], i) =>
          `<li${who === "You" ? ' class="hr-me"' : ""}${i > 0 && i === historyLength ? " data-current-turn" : ""}><div><b>${escape(who)}</b><p>${escape(body)}</p></div></li>`,
      )
      .join("")}</ol>`;
  }

  function draftField(label, key, placeholder) {
    const value = drafts[key] || "";
    const id = `hr-field-${key.replace(/\W/g, "-")}`;
    return `<label for="${id}"><span>${escape(label)}</span><textarea id="${id}" name="message" maxlength="12000" required${sendingKey === key ? " readonly" : ""} data-draft="${escape(key)}" placeholder="${escape(placeholder)}">${escape(value)}</textarea></label>`;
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
    return `<button type="button" class="hr-row hr-runrow" data-run="${escape(run.id)}">${avatar(run.agent_id)}<span class="hr-row-copy"><b>${escape(title)}</b><small>${escape(agentName(run.agent_id))}${modern ? "" : ` · ${escape(runLabel(run.id))}`}</small></span>${statusBadge(run.state)}</button>`;
  }

  function nearbyView(paired) {
    const pending = pairState === "pending" && comparison;
    const revoked = pairState === "revoked";
    const hint = {
      expired: "The invitation expired. Create a new one on your Mac.",
      unknown: "This invitation is no longer active. Start again on the Mac.",
      revoked: "This iPhone no longer has access. To reconnect, start a new pairing on the Mac.",
      locked: "Unlock this iPhone to reconnect.",
      offline: "Keep your Mac awake with Open Harness open. Check that both devices are on the same network. We’ll keep trying.",
    };
    return `${syncBanners()}<section class="hr-connect" aria-labelledby="connect-title">
      <div class="hr-connect-mark" aria-hidden="true"><span class="hr-logo"><b></b><b></b><b></b></span></div>
      <h1 id="connect-title">${!paired ? "Connect to your Mac" : pending ? "Check both screens" : escape(host || "Your Mac")}</h1>
      ${!paired ? `<p>On your Mac, open Open Harness and choose <strong>Devices → Add iPhone</strong>. Keep both devices on the same Wi-Fi.</p>
      <div class="hr-connect-actions">${makeButton("nearby","Find my Mac","hr-btn hr-wide",booting)}
        <details><summary>Other ways to connect</summary>
          ${makeButton("pair","Scan private QR code","hr-btn hr-outline",booting)}
          ${makeButton("manual","Enter pairing code","hr-btn hr-outline",booting)}
          ${makeButton("connect","Connect with HTTPS","hr-btn hr-outline",booting)}
        </details>
      </div>` : `${pending ? `<code class="hr-code">${escape(comparison)}</code><p>Only if the numbers match, choose <strong>Numbers match · Pair</strong> on ${escape(host)}. This iPhone will be able to read chats and send messages using your plan.</p>` : `<p>${escape(hint[pairState] || "Open Devices on your Mac to check the connection.")}</p>${pairState === "offline" ? makeButton("retry","Try again") : ""}`}
      ${revoked ? makeButton("nearby","Find my Mac") : makeButton("disconnect", pending ? "Cancel pairing" : "Forget Mac","hr-btn hr-outline")}`}
    </section>`;
  }

  function chatsView() {
    const threads = new Map();
    for (const run of runs) {
      const id = JSON.stringify([run.agent_id, run.conversation_id || run.id]);
      if (!threads.has(id)) threads.set(id, {...run});
      if (run.prompt) threads.get(id).prompt = run.prompt;
    }
    return `${syncBanners()}<div class="hr-between"><h1>Chats</h1>${makeButton("new", icon("plus")+" New chat")}</div>
      ${approvalAlert()}${threads.size ? `<div class="hr-rows">${[...threads.values()].map(runRow).join("")}</div>` : '<p class="hr-empty">Start a chat here or on your Mac.</p>'}
      <details><summary>Advanced</summary>${agentsList()}</details>`;
  }

  function approvalsView() {
    const waiting = [...pendingApprovals.values()].filter(item => runById(item.runId)?.state === "waiting_approval");
    return `${syncBanners()}<h1>Approvals</h1>
      ${canApproveOnPhone ? "" : '<p class="hr-device">Review requests on your Mac. You can change this iPhone’s access in Devices on the Mac.</p>'}
      ${waiting.length ? `<div class="hr-rows">${waiting.map(item => `<button class="hr-row" ${canApproveOnPhone ? `data-approval="${escape(item.approvalId)}"` : `data-run="${escape(item.runId)}"`}><span class="hr-row-copy"><b>${escape(agentName(item.agentId))}</b><small>${escape(item.detail)}</small></span>${icon("chev")}</button>`).join("")}</div>` : '<p class="hr-empty">No requests waiting for you.</p>'}`;
  }

  function routeName() {
    if (pollError) return "";
    if (cellularTest) return route === "cellular" ? "Cellular · Encrypted relay" : "Cellular";
    if (route === "direct") return "Direct · Encrypted";
    if (route === "relay") return "Encrypted relay";
    return "";
  }

  function devicesView() {
    return `${syncBanners()}<h1>Devices</h1><section class="hr-device"><h2>${escape(host)}</h2>
      <p>${pollError ? "Reconnecting…" : cellularTest && route !== "cellular" ? "Checking cellular…" : "Connected · " + (nearby ? (routeName() || "Private connection") : "HTTPS")}</p>
      ${lastSeen && !(cellularTest && !route) ? `<p class="hr-sub">Last connected ${escape(lastSeen.toLocaleString())}</p>` : ""}
      <p>${canApproveOnPhone ? "Chats and approvals" : "Chats only · Approve actions on your Mac"}</p>
      </section>${nearby ? `<section class="hr-device"><h2>Use away from home</h2>
      ${relayAvailable ? `<p>The optional Iroh relay can see connection times and network addresses. Messages stay encrypted. Keep your Mac awake. Mobile data may apply.</p>
      <div class="hr-stack">${useRelay ? `<p>${cellularTest
        ? (route === "cellular" && !pollError ? "Cellular verified. " : "") + "The test ends automatically after two minutes. You can keep chatting."
        : "Test over cellular for two minutes without changing Wi-Fi settings."}</p>
      ${makeButton("cellularTest", cellularTest ? "End cellular test" : "Test cellular", "hr-btn", switchingRoute)}` : ""}
      ${cellularTest ? "" : makeButton("relay", useRelay ? "Turn off relay" : "Use encrypted relay","hr-btn hr-outline",switchingRoute)}</div>` : "<p>Enable the optional encrypted relay in Devices on your Mac to connect over cellular.</p>"}</section>` : ""}
      <details><summary>Advanced</summary>${makeButton("connection","Connection details","hr-btn hr-outline")}</details>
      <div class="hr-stack"><p>Forgetting this Mac clears this connection and unsent drafts.</p>${makeButton("disconnect",mode==="paired" ? "Forget Mac" : "Disconnect","hr-btn hr-outline")}</div>`;
  }

  function readAccess(session) {
    canApproveOnPhone = session.mode !== "paired" ||
      (session.approvals == null ? !session.nearby : session.approvals === true || session.approvals === 1);
    relayAvailable = !!session.relayAvailable;
    useRelay = !!session.useRelay;
    cellularTest = !!session.cellularTest;
    route = session.route || "";
    if (session.connected) lastSeen = new Date();
  }

  function rememberDraft(key) {
    if (!modern || mode !== "paired" || !connected) return;
    clearTimeout(draftTimer);
    savedKey = key;
    draftTimer = window.setTimeout(flushDraft, drafts[key] ? 250 : 0);
  }

  function flushDraft() {
    if (!draftTimer || !savedKey) return;
    clearTimeout(draftTimer);
    draftTimer = null;
    const key = savedKey;
    const current = pairingGeneration;
    const value = drafts[key] ? {key, text:drafts[key]} : {};
    if (drafts[key] && pendingReplies.has(key)) value.replyToRunId = pendingReplies.get(key);
    bridge("draft", {value}).catch(() => {
      if (current === pairingGeneration) { mutationError = "Your draft couldn’t be saved. Keep the app open."; render(); }
    });
  }

  function latestTurn(id, previous = []) {
    const prior = runById(id) || previous.find(run => run.id === id);
    return prior?.conversation_id ? runs.find(run =>
      run.agent_id === prior.agent_id && run.conversation_id === prior.conversation_id) : runById(id);
  }

  // A Mac can advance a chat while the phone is on another tab or the old turn leaves the list.
  function followReplies(previous) {
    const ids = new Set(Object.keys(drafts).filter(key => key.startsWith("reply-")).map(key => key.slice(6)));
    if (view.screen === "run") ids.add(view.runId);
    for (const id of ids) {
      if (awaiting.has(id)) continue;
      const latest = latestTurn(id, previous);
      if (!latest || latest.id === id) continue;
      const old = "reply-" + id, next = "reply-" + latest.id;
      if (drafts[old] && !drafts[next]) {
        drafts[next] = drafts[old];
        delete drafts[old];
        if (pendingReplies.has(old)) {
          pendingReplies.set(next, pendingReplies.get(old));
          pendingReplies.delete(old);
        }
        if (savedKey === old) rememberDraft(next);
      }
      if (view.screen !== "run" || view.runId !== id) continue;
      const editor = main.querySelector("textarea[data-draft]");
      if (editor?.dataset.draft === old) editor.dataset.draft = next;
      view.runId = latest.id;
    }
  }

  async function resumeChat(session) {
    const {key, text} = session.draft || {};
    const hasDraft = typeof key === "string" && typeof text === "string" && text.length <= 12000;
    if (hasDraft && key.startsWith("new-") && agentById(key.slice(4))) {
      drafts[key] = text;
      savedKey = key;
      Object.assign(view,{screen:"new", agentId:key.slice(4), origin:"activity"});
      return;
    }
    const reply = hasDraft && key.startsWith("reply-") && runById(key.slice(6));
    const run = latestTurn(reply ? reply.id : session.handoff);
    if (!run) return;
    if (reply) {
      savedKey = "reply-" + run.id;
      drafts[savedKey] = text;
      if (typeof session.draft.replyToRunId === "string" && session.draft.replyToRunId) {
        pendingReplies.set(savedKey, session.draft.replyToRunId);
      }
      if (savedKey !== key) rememberDraft(savedKey);
    }
    Object.assign(view, {screen:"run", runId:run.id, agentId:run.agent_id, origin:"activity",tab:"activity"});
    await fetchEvents(run.id);
    if (nearby && !reply && session.handoff) {
      await bridge("opened",{id:session.handoff});
    }
  }

  function connectView() {
    const paired = mode === "paired";
    if (modern && (!paired || nearby)) return nearbyView(paired);
    const hints = {
      pending: "Compare the phone fingerprint below with the one on your desktop, then confirm the phone under Devices on the Mac.",
      revoked: "This phone’s access was revoked. Forget this desktop to pair again.",
      unknown: "The desktop has no active pairing for this phone. Forget it to scan a new invitation.",
      capacity: "The desktop has reached its phone limit. Revoke an unused phone on the desktop to continue.",
      expired: "This pairing invitation has expired. Forget it, then generate a new code on the desktop.",
      locked: "Unlock the iPhone to reconnect to your desktop.",
      unreadable: "The saved pairing could not be read. Forget this desktop, then scan a new code.",
      offline: "Waiting for the desktop. Keep Open Harness running and private HTTPS enabled under Devices.",
      unavailable: "Private HTTPS is unavailable. Check Devices on your Mac."
    };
    const busy = booting ? "Checking session…" : "";
    return `${banner(busy)}${syncBanners()}
      <section class="hr-connect" aria-labelledby="connect-title">
        <div class="hr-connect-mark" aria-hidden="true">
          <span class="hr-logo"><b></b><b></b><b></b></span>
        </div>
        <h1 id="connect-title">${paired ? (pairState === "pending" ? "Confirm this iPhone" : "Paired desktop") : "Connect"}</h1>
        <p>${paired ? escape(hints[pairState] || "Connecting to your desktop…") : canEnterCode ? "Under Devices → Advanced · Tailscale on your Mac, choose Pair a phone. Scan the QR code or choose Pair manually to copy the invitation." : "Scan the QR code under Devices on your Mac to connect."}</p>
        ${paired ? `<p class="hr-sub">${escape(host)}</p>${pairState === "pending" ? `<code class="hr-fingerprint">${escape(fingerprint)}</code>` : ""}
          ${!pollError && ["offline","unavailable","locked"].includes(pairState) ? makeButton("retry","Retry") : ""}
          ${makeButton("disconnect","Forget desktop","hr-btn hr-outline",false)}` :
          `<div class="hr-connect-actions">
            ${makeButton("pair","Pair with desktop","hr-btn hr-wide",booting)}
            ${canEnterCode ? makeButton("manual","Enter pairing code","hr-btn hr-outline",booting) : ""}
            ${makeButton("connect","Connect with HTTPS","hr-btn hr-outline",booting)}
          </div>`}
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
    if (modern) return chatsView();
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

  function runView(transcriptOnly = false) {
    const run = runById(view.runId);
    if (!run) {
      return `${back(tabs[view.origin] || "Workspace")}${syncBanners()}${banner("Run unavailable.", "hr-error")}`;
    }
    const agent = agentById(run.agent_id);

    const lines = timeline(run.id);
    const replyKey = `reply-${run.id}`;
    const unconfirmed = pendingReplies.has(replyKey);
    const canSteer = connected && !unconfirmed && allowed(run, "canSteer") && (run.state === "running" || run.state === "waiting_input");
    const canApprove = connected && allowed(run, "canDecide") && run.state === "waiting_approval" && [...pendingApprovals.values()].some(item => item.runId === run.id);
    const where =
      view.origin === "agent"
        ? agent?.name || "Agent"
        : tabs[view.origin] || tabs[view.tab] || "Workspace";
    const steerDisabled = mutationsDisabled() || awaiting.has(run.id) || !canSteer || !(drafts[replyKey] || "").trim();
    const turns = run.turns || [];
    const latest = turns.at(-1);
    const history = turns.slice(0, Math.max(0, turns.findIndex(turn => turn.id === run.id))).flatMap(turn => [
      ["You", turn.prompt],
      [agentName(run.agent_id), turn.result || stateLabels[turn.state] || turn.state],
    ]);
    const thread =
      lines.length || history.length
        ? transcript([...history, ...lines], history.length)
        : '<p class="hr-empty">No events yet for this run.</p>';
    const pendingReply = modern && connected && !pollError && lines.length === 1 && run.prompt &&
      (run.state === "queued" || run.state === "running");
    const progress = pendingReply
      ? `<div class="hr-progress" role="status"><span class="hr-dot" aria-hidden="true"></span>${run.state === "queued" ? "Waiting to start…" : "Working on your reply…"}</div>`
      : "";
    const conversation = `${back(where)}${modern ? "" : syncBanners()}
      <div class="hr-between"><h1>Conversation</h1>${statusBadge(run.state)}</div>
      <div class="hr-meta">${escape(agent?.name || "Agent")}${!modern && run.machine_id ? ` · ${escape(run.machine_id)}` : ""}</div>
      ${awaiting.has(run.id) ? banner("Waiting for the worker to confirm.") : ""}
      ${run.error ? banner(run.error, "hr-error") : ""}
      ${!canApproveOnPhone && run.state==="waiting_approval" ? banner("Review this request on the Mac.") : ""}
      ${canApprove ? `<div class="hr-actions">${makeButton("open-approval", `Review request ${icon("chev")}`, "hr-btn", mutationsDisabled())}</div>` : ""}
      <section class="hr-section">${thread}${progress}</section>
      ${unconfirmed && !sendingKey && !mutationError ? banner("Delivery is unconfirmed. Retry the same reply to check delivery. Changes count as a new message.") : ""}
      ${modern ? syncBanners() : ""}`;
    if (transcriptOnly) return conversation;
    return `<div data-conversation>${conversation}</div>
      ${
        canSteer
          ? `<form class="hr-form" data-form="reply" novalidate>
              ${draftField(`Message ${agent?.name || "agent"}`, replyKey, `Message ${agent?.name || "agent"}…`)}
              ${makeButton("send", `Send to ${escape(agent?.name || "agent")}${icon("up")}`, "hr-btn", steerDisabled)}
            </form>`
          : ""
      }
      ${latest && latest.id !== run.id ? `<button class="hr-btn" data-run="${escape(latest.id)}">Open latest turn</button>` :
        terminalStates.has(run.state) && latest ? `<form class="hr-form" data-form="continue">${draftField("Reply",replyKey,"Continue the conversation…")}${makeButton("send",sendingKey === replyKey ? "Sending…" : "Send reply","hr-btn",mutationsDisabled() || !(drafts[replyKey] || "").trim())}</form>` : ""}`;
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
          `<option value="${escape(item.id)}"${item.id === pick ? " selected" : ""}>${escape(item.name)}${item.role && item.role!==item.name ? ` · ${escape(item.role)}` : ""}</option>`,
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
      <h1>${modern ? "New chat" : "New run"}</h1>
      ${
        agents.length
          ? `<form class="hr-form" data-form="new" novalidate>
            ${modern && agents.length === 1 ? `<input type="hidden" data-pick value="${escape(pick)}">` :
              `<label for="hr-agent-pick"><span>Agent</span><select id="hr-agent-pick" data-pick name="agent"${mutationsDisabled() ? " disabled" : ""}>${options}</select></label>`}
            ${draftField(modern ? "Message" : "Task", key, modern ? "What would you like help with?" : `What should ${agent?.name || "this agent"} do?`)}
            ${modern ? "" : '<p class="hr-sub">The coordinator queues this task when a run slot opens.</p>'}
            ${makeButton("send", modern ? (sendingKey === key ? "Sending…" : "Send") : sendingKey === key ? "Queueing…" : `Queue run ${icon("diag")}`, "hr-btn", disabled)}
          </form>`
          : '<p class="hr-empty">Add an agent on the desktop workspace before queuing a run.</p>'
      }`;
  }

  function connectionView() {
    const screen = returnFromConnection?.screen;
    const previous = screen === "agent" ? agentName(returnFromConnection.agentId) :
      ({...tabs, run:"Conversation", new:"New run", approval:"Review request"})[screen];
    const workers = mode === "paired" ? machines.map(machine => {
      const seen = Date.parse(machine.lastSeenAt);
      const stamp = Number.isFinite(seen)
        ? new Date(seen).toLocaleString(undefined, {dateStyle:"short",timeStyle:"short"})
        : "";
      const status = pollError ? "Status unavailable" : machine.status || "Unknown";
      return `<div><dt>${escape(machine.name || machine.id)}</dt><dd>${escape(status)}${stamp ? `<br>Last seen ${escape(stamp)}` : ""}</dd></div>`;
    }).join("") : "";
    return `${back(previous || "Workspace")}${syncBanners()}<h1>Connection</h1>
      <div class="hr-meta">${host ? escape(host) : "Not connected"}</div>
      <dl class="hr-facts">
        <div><dt>Coordinator</dt><dd>${connected && !pollError ? "Online" : "Offline"}</dd></div>
        <div><dt>Host</dt><dd>${host ? escape(host) : "—"}</dd></div>
        ${workers}
        <div><dt>Agents</dt><dd>${agents.length ? escape(String(agents.length)) : "—"}</dd></div>
      </dl>
      <div class="hr-stack">
        <p>${mode === "paired" ? "Forgetting this desktop clears the pairing and unsent drafts. You’ll need a new invitation to reconnect." : "Disconnecting clears this session and its drafts."}</p>
        ${connected ? makeButton("disconnect", mode === "paired" ? "Forget desktop" : "Disconnect", "hr-btn hr-outline", false) : makeButton("connect", "Connect", "hr-btn hr-outline", booting)}
      </div>`;
  }



  const renderers = {
    connect: connectView,
    workspace: workspaceView,
    agents: agentsView,
    activity: activityView,
    approvals: approvalsView,
    devices: devicesView,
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



  function render({ force = false, entering = false } = {}) {
    const online = connected && !pollError;
    phone.classList.toggle("hr-off", !online);
    const signal = root.querySelector("[data-signal]");
    const status = online ? (cellularTest ? (route === "cellular" ? "Cellular" : "Checking…") : "Online") : pairState==="pending" ? "Pairing" : "Offline";
    signal.textContent = status;
    if(modern) root.querySelector('[data-act="connection"]').classList.toggle("hr-hidden", !connected && !pairState);
    root.querySelector('[data-act="connection"]').setAttribute(
      "aria-label",
      `Connection, ${status.toLowerCase()}`,
    );
    nav.classList.toggle("hr-hidden", !connected || view.screen === "connect");
    root.querySelectorAll("[data-tab]").forEach((btn) => {
      if (btn.dataset.tab === view.tab && TAB_SCREENS.has(view.screen)) {
        btn.setAttribute("aria-current", "page");
      } else {
        btn.removeAttribute("aria-current");
      }
    });
    const focused = !force ? captureFieldFocus() : null;
    if (focused?.draft) drafts[focused.draft] = focused.value;
    if (!focused) {
      const body = renderers[view.screen]?.() || connectView();
      // Replacing identical controls during a tap cancels that tap in WKWebView.
      if (!force && body === lastMarkup && main.dataset.view === view.screen) return;
      lastMarkup = body;
      // History may arrive after navigation. Keep following replies until the reader scrolls up.
      const follow = view.screen === "run" && (entering || !main.querySelector("[data-current-turn]") ||
        main.scrollHeight - main.scrollTop - main.clientHeight <= 4);
      const expanded = !entering && main.dataset.view === view.screen && main.querySelector("details[open]");
      main.dataset.view = view.screen;
      main.innerHTML = body;
      if (expanded) main.querySelector("details")?.setAttribute("open","");
      const turn = follow && main.querySelector("[data-current-turn]");
      const feedback = follow && main.querySelector(".hr-progress, .hr-section + [data-messages] .hr-banner");
      if (feedback) {
        const offset = feedback.getBoundingClientRect().bottom - main.getBoundingClientRect().bottom +
          parseFloat(getComputedStyle(main).paddingBottom);
        if (offset > 0) main.scrollTop += offset;
      } else if (turn && !main.querySelector('.hr-banner, [data-act="open-approval"]')) {
        const offset = turn.getBoundingClientRect().top - main.getBoundingClientRect().top - 10;
        if (offset > 0) main.scrollTop += offset;
      }
    } else {
      // Keep the keyboard, selection and reply form in place while a Mac turn arrives.
      const conversation = view.screen === "run" && main.querySelector("[data-conversation]");
      if (conversation) {
        const content = runView(true);
        if (content !== lastMarkup) {
          const following = document.activeElement.getBoundingClientRect().bottom <= main.getBoundingClientRect().bottom + 1;
          conversation.innerHTML = content;
          lastMarkup = content;
          if (following) revealReply();
        }
      } else {
        const messages = main.querySelector("[data-messages]");
        if (messages && Boolean(messages.querySelector(".hr-retry")) !== Boolean(pollError)) {
          messages.outerHTML = syncBanners();
        }
      }
      const submit = main.querySelector('[data-act="send"]');
      if (submit) {
        submit.disabled = sendDisabled(focused.draft, submit.form?.dataset.form);
      }
    }
  }

  function navigate(next, notice, { force = true } = {}) {
    Object.assign(view, next);
    mutationError = "";
    main.scrollTop = 0;
    render({ force, entering: true });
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
    return mutationsDisabled() || (formKind === "continue" && !terminalStates.has(runById(view.runId)?.state)) || (formKind === "reply" && (awaiting.has(view.runId) || !allowed(runById(view.runId), "canSteer") || !["running", "waiting_input"].includes(runById(view.runId)?.state))) || !(drafts[draftKey] || "").trim();
  }

  function resetReads() {
    readGeneration++;
    reads.clear();
    pollInFlight = false;
  }

  function resetPairing() {
    resetReads();
    pairingGeneration++;
    sendingKey = "";
    steering = deciding = switchingRoute = false;
  }

  function clearIdentityState() {
    clearTimeout(draftTimer);
    draftTimer = lastSeen = null;
    lastMarkup = savedKey = "";
    agents = [];
    runs = [];
    machines = [];
    eventCache.clear();
    eventCursors.clear();
    pendingApprovals.clear();
    pendingReplies.clear();
    awaiting.clear();
    for (const key of Object.keys(drafts)) delete drafts[key];
    returnFromConnection = null;
    view.agentId = "";
    view.runId = "";
    view.approvalId = "";
    pollError = "";
  }

  async function refreshLists() {
    const activeRead = readGeneration;
    const [agentPage, runPage, machinePage] = await Promise.all([bridge("agents"), bridge("runs"), mode === "paired" ? bridge("machines") : null]);
    if (activeRead !== readGeneration) return;
    machines = Array.isArray(machinePage?.machines) ? machinePage.machines : [];
    agents = Array.isArray(agentPage.agents) ? agentPage.agents : [];
    const previous = runs;
    const priorTurns = runById(view.runId)?.turns;
    runs = Array.isArray(runPage.runs) ? runPage.runs : [];
    if (modern && !sendingKey && !steering) followReplies(previous);
    const watched = runById(view.runId);
    if (watched && priorTurns?.some(turn => turn.id === watched.id)) watched.turns = priorTurns;
    const watch = new Set(runs.filter(run => run.state === "waiting_approval").map(run => run.id));
    if (view.runId && (view.screen === "run" || view.screen === "approval")) watch.add(view.runId);
    for (const runId of awaiting.keys()) watch.add(runId);
    await Promise.all([...watch].map(fetchEvents));
  }

  async function poll() {
    if ((!connected && mode !== "paired") || document.visibilityState !== "visible" || pollInFlight) return;
    const activeRead = readGeneration;
    pollInFlight = true;
    try {
      let transfer;
      if (mode === "paired") {
        const session = await bridge("session");
        if (activeRead !== readGeneration) return;
        // A transport outage is recoverable. Only keep the current view for the same saved pairing.
        if (connected && session.mode === "paired" && session.state === "offline" &&
            host && session.host === host && fingerprint && session.fingerprint === fingerprint) {
          cellularTest = !!session.cellularTest;
          route = "";
          pollError = pollMessage();
          return;
        }
        if (!session.connected || !connected) { await applySession(session); return; }
        readAccess(session);
        if (nearby && session.handoff) transfer = session;
      }
      await refreshLists();
      if (transfer && activeRead === readGeneration && !captureFieldFocus() && !drafts[savedKey] && !sendingKey && !steering && view.screen !== "approval") await resumeChat(transfer);
      if (activeRead === readGeneration) pollError = "";
    } catch (error) {
      if (activeRead === readGeneration) pollError = pollMessage(error);
    } finally {
      if (activeRead === readGeneration) { pollInFlight = false; render(); }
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
    if (!modern && session?.canFind) {
      modern = true;
      root.classList.add("hr-modern");
      Object.assign(tabs, {activity:"Chats", approvals:"Approvals", devices:"Devices"});
      TAB_SCREENS.add("approvals");
      TAB_SCREENS.add("devices");
      nav.innerHTML = [["activity","layers"],["approvals","lock"],["devices","cpu"]].map(([id, glyph]) =>
        `<button type="button" data-tab="${id}">${icon(glyph)}${tabs[id]}</button>`).join("");
    }
    readAccess(session || {});
    nearby = !!session?.nearby;
    comparison = session?.comparison || "";
    canEnterCode = session?.canEnterCode === true;
    mode = session?.mode || "https";
    pairState = session?.state || "";
    fingerprint = session?.fingerprint || "";
    connected = Boolean(session?.connected);
    host = String(session?.host || "");
    const grantLost = mode !== "paired" || ["unavailable", "revoked", "unknown", "expired"].includes(pairState);
    if (!connected && (wasConnected || grantLost)) {
      resetPairing();
      if (grantLost) clearIdentityState();
    }
    pollError = "";
    if (connected) {
      const activeRead = readGeneration;
      if (modern && !wasConnected) Object.assign(view, {screen:"activity",tab:"activity",origin:"activity"});
      view.screen = TAB_SCREENS.has(view.screen) ? view.screen : "workspace";
      view.tab = TAB_SCREENS.has(view.tab) ? view.tab : "workspace";
      try {
        await refreshLists();
        if (readGeneration !== activeRead) return;
        if (modern && !wasConnected) await resumeChat(session);
        if (readGeneration !== activeRead) return;
        pollError = "";
      } catch (error) {
        if (readGeneration !== activeRead) return;
        pollError = pollMessage(error);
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
      pollError = error?.message === "Load failed" ? "Can’t reach the desktop. Check your connection and try again." : pollMessage(error);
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
      const session = action === "manual" ? await bridge("pair", { manual: true }) : await bridge(action);
      await applySession(session);
      if (!connected) return;
      announce("Connected");
      if (!modern) navigate({ screen: "workspace", tab: "workspace", origin: "workspace" }, "Connected");
    } catch (error) {
      mutationError = error instanceof Error ? error.message : String(error);
      render({ force: true });
    } finally { connecting = false; }
  }

  async function handleDisconnect() {
    mutationError = "";
    resetPairing();
    try {
      const session = await bridge(nearby && comparison && pairState==="pending" ? "cancelPairing" : "disconnect");
      if (session.cancelled) return;
      clearIdentityState();
      await applySession(session);
      announce("Disconnected");
    } catch (error) {
      mutationError = error instanceof Error ? error.message : String(error);
      render({ force: true });
    }
  }

  async function submitNew(form) {
    const field = form.querySelector("[data-draft]");
    const select = form.querySelector("[data-pick]");
    const previous = form.dataset.form === "continue" ? runById(view.runId) : null;
    if (form.dataset.form === "continue" && !terminalStates.has(previous?.state)) return;
    const agentId = previous?.agent_id || select?.value || view.agentId;
    const prompt = field?.value.trim();
    if (mutationsDisabled() || !prompt || !agentId) return;
    sendingKey = field.dataset.draft;
    mutationError = "";
    render({ force: true });
    const activePairing = pairingGeneration;
    try {
      // The original parent is part of the phone's receipt key, even if the chat has advanced.
      const replyToRunId = pendingReplies.get(sendingKey) || previous?.id;
      if (mode === "paired" && modern) {
        if (previous) pendingReplies.set(sendingKey, replyToRunId);
        rememberDraft(sendingKey);
        flushDraft();
      }
      const run = await bridge("create", { agentId, prompt, ...(previous ? {replyToRunId} : {}) });
      if (activePairing !== pairingGeneration) return;
      if (run?.rejected) {
        pendingReplies.delete(sendingKey);
        if (savedKey === sendingKey) { rememberDraft(savedKey); flushDraft(); }
        throw new Error(run.rejected);
      }
      if (typeof run?.id !== "string" || !run.id || run.agent_id !== agentId || typeof run.state !== "string") {
        throw new Error("Delivery is unconfirmed. Check your conversation before sending again.");
      }
      delete drafts[sendingKey];
      pendingReplies.delete(sendingKey);
      if (savedKey === sendingKey) { rememberDraft(savedKey); flushDraft(); }
      if (previous && previous.id !== replyToRunId) {
        // A replay returns the original queued snapshot. Keep the newer conversation on screen.
        await acknowledge(run);
        if (activePairing === pairingGeneration) announce("Message confirmed");
        return;
      }
      // Creation returns only the new turn. Keep the thread visible until
      // the transcript arrives, which can take another round trip on cellular.
      if (previous?.conversation_id && previous.turns?.at(-1)?.id === previous.id &&
          run.conversation_id === previous.conversation_id && run.id !== previous.id && !run.turns) {
        run.turns = [...previous.turns.slice(-31), {id:run.id, prompt:run.prompt, state:run.state, result:run.result}];
      }
      // A poll can observe the finished turn before the creation receipt arrives.
      if (!runById(run.id)) runs.unshift(run);
      // A slow receipt must not pull someone back out of another chat or tab.
      if (main.querySelector("textarea[data-draft]")?.dataset.draft !== sendingKey) {
        await acknowledge(run);
        if (activePairing === pairingGeneration) announce(modern ? "Message sent" : "Run queued");
        return;
      }
      navigate(
        { screen: "run", tab: "activity", agentId, runId: run.id, origin: "activity" },
        modern ? "Message sent" : "Run queued",
      );
      await acknowledge(run);
      try {
        await fetchEvents(run.id);
        if (activePairing !== pairingGeneration) return;
        render();
      } catch (error) {
        if (activePairing !== pairingGeneration) return;
        pollError = pollMessage(error);
        render({ force: true });
      }
    } catch (error) {
      if (activePairing !== pairingGeneration) return;
      mutationError = error.message;
      render({ force: true });
    } finally {
      if (activePairing === pairingGeneration) { sendingKey = ""; render(); }
    }
  }

  async function submitControl(job, request) {
    if (mutationsDisabled() || awaiting.has(job.runId)) return;
    const activePairing = pairingGeneration;
    steering = job.kind === "steer";
    deciding = job.kind === "approval";
    mutationError = "";
    render({ force: true });
    try {
      const activeRead = readGeneration;
      await fetchEvents(job.runId);
      if (activePairing !== pairingGeneration) return;
      if (activeRead !== readGeneration || switchingRoute) throw new Error("Connection changed. Check the run before trying again.");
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
      if (activePairing !== pairingGeneration) return;
      awaiting.set(job.runId, job);
      announce("Waiting for worker confirmation");
      await acknowledge(ack);
      await fetchEvents(job.runId);
    } catch (error) {
      if (activePairing === pairingGeneration) mutationError = error.message;
    } finally {
      if (activePairing === pairingGeneration) { steering = false; deciding = false; render(); }
    }
  }

  async function submitReply(form) {
    const field = form.querySelector("[data-draft]");
    const run = runById(view.runId);
    const text = field?.value.trim();
    if (!run || !text || pendingReplies.has(field.dataset.draft) || !allowed(run, "canSteer") || !["running", "waiting_input"].includes(run.state)) return;
    return submitControl({ kind:"steer", runId:run.id, key:field.dataset.draft, text }, { text });
  }

  async function submitApproval(decision) {
    const request = pendingApprovals.get(view.approvalId);
    if (!request || runById(request.runId)?.state !== "waiting_approval" || !allowed(runById(request.runId), "canDecide")) return;
    const { runId, approvalId } = request;
    return submitControl({ kind:"approval", runId, approvalId, decision }, { approvalId, decision });
  }

  async function switchRoute(action) {
    if (switchingRoute) return;
    const activePairing = pairingGeneration;
    switchingRoute = true;
    render();
    try {
      const result = await bridge(action, {enabled:action === "relay" ? !useRelay : !cellularTest});
      if (activePairing !== pairingGeneration) return;
      if ("useRelay" in result) useRelay = result.useRelay;
      cellularTest = !!result.cellularTest;
      route = pollError = "";
      resetReads();
      render();
      await poll();
    } catch (error) {
      if (activePairing === pairingGeneration) mutationError = error.message;
    } finally {
      if (activePairing === pairingGeneration) { switchingRoute = false; render(); }
    }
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
      if (modern) view.runId = view.agentId = "";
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
      const activeRead = readGeneration;
      fetchEvents(run.id)
        .then(() => { if (activeRead === readGeneration) render(); })
        .catch((error) => {
          if (activeRead !== readGeneration) return;
          pollError = pollMessage(error);
          render({ force: true });
        });
      return;
    }
    if (btn.dataset.approval) return openApproval(btn.dataset.approval);
    switch (btn.dataset.act) {
      case "cellularTest":
      case "relay":
        switchRoute(btn.dataset.act);
        break;
      case "nearby":
      case "pair":
      case "manual":
      case "connect":
        handleConnect(btn.dataset.act).catch(() => {});
        break;
      case "retry": {
        const label = btn.textContent;
        btn.disabled = true;
        btn.textContent = "Checking…";
        (connected || mode === "paired" ? poll() : boot()).catch(() => {}).finally(() => {
          // An unchanged offline view reuses this button across failed checks.
          if (btn.isConnected) { btn.disabled = false; btn.textContent = label; }
        });
        break;
      }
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

  // The keyboard can resize the scroll area after the viewport event. Only scroll the conversation.
  function revealReply() {
    const form = document.activeElement?.closest('form[data-form="continue"], form[data-form="reply"]');
    if (form && main.contains(form) && form.offsetHeight <= main.clientHeight) {
      const area = main.getBoundingClientRect();
      const reply = form.getBoundingClientRect();
      if (reply.bottom > area.bottom) main.scrollTop += Math.ceil(reply.bottom - area.bottom);
      else if (reply.top < area.top) main.scrollTop -= Math.ceil(area.top - reply.top);
    }
  }
  main.addEventListener("focusin", revealReply);
  new ResizeObserver(revealReply).observe(main);

  root.addEventListener("input", (event) => {
    const key = event.target.dataset?.draft;
    if (!key) return;
    if (pendingReplies.has(key) && drafts[key]?.trim() !== event.target.value.trim()) {
      pendingReplies.delete(key);
      mutationError = "";
      render();
    }
    drafts[key] = event.target.value;
    rememberDraft(key);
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
    flushDraft();
    stopPoll();
    // A suspended read may never finish. Keep the pairing and in-flight sends intact.
    if (connected && !booting && !connecting) resetReads();
  });

  boot().catch(() => {
    booting = false;
    view.screen = "connect";
    render({ force: true });
  });
})();
