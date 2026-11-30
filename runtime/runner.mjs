import { createRequire as __openHarnessCreateRequire } from 'node:module'; const require = __openHarnessCreateRequire(import.meta.url);

// runtime/sandbox-selftest.ts
import { spawn } from "node:child_process";

// runtime/sandbox-attest.ts
import { posix } from "node:path";
var CONTAINER_CHECKS = ["cap_drop_all", "no_new_privileges", "seccomp_not_unconfined", "not_privileged", "readonly_rootfs", "limits", "no_docker_socket_mount", "no_host_home_mount", "mounts_expected", "network_mode"];
function attestContainer(inspect, expected) {
  const h = inspect.HostConfig || {}, mounts = inspect.Mounts || [], options = h.SecurityOpt || [], { computer } = expected;
  const root = posix.normalize(expected.stateRoot), own = `${root}/agents/${expected.agentId}`;
  const allowed = /* @__PURE__ */ new Map([
    [`${own}/managed`, { destination: "/run/open-harness", rw: false }],
    [`${own}/profile`, { destination: "/home/hermes/.hermes", rw: true }],
    [`${own}/private`, { destination: "/workspace/private", rw: true }],
    [`${root}/shared`, { destination: "/workspace/shared", rw: true }]
  ]);
  for (const id of expected.teamIds || []) allowed.set(`${root}/teams/${id}/shared`, { destination: `/workspace/teams/${id}`, rw: true });
  const managedSources = new Set(allowed.keys());
  if (computer.access === "folders") computer.folders.forEach((folder, index) => allowed.set(posix.normalize(folder.path), { destination: `/workspace/mounts/folder-${index + 1}`, rw: folder.mode === "write" }));
  const unexpected = mounts.filter((m) => {
    const source = posix.normalize(m.Source), a = allowed.get(source);
    if ((source === root || root.startsWith(`${source}/`) || source.startsWith(`${root}/`)) && !managedSources.has(source)) return true;
    return !a || a.rw !== m.RW || a.destination !== m.Destination;
  });
  const networks = Object.values(inspect.NetworkSettings?.Networks || {}), internal = networks.length > 0 && networks.every((n) => n.Internal === true);
  const network = h.NetworkMode || "unknown", mode = computer.network?.mode || "open";
  const checks = {};
  const check = (key, ok, detail) => {
    checks[key] = { ok, detail };
  };
  check("cap_drop_all", Boolean(h.CapDrop?.some((c) => c.toUpperCase() === "ALL")) && !h.CapAdd?.length, `CapDrop=${JSON.stringify(h.CapDrop || [])}; CapAdd=${JSON.stringify(h.CapAdd || [])}`);
  check("no_new_privileges", options.some((o) => /^no-new-privileges(?:(?:=|:)true)?$/.test(o)), `SecurityOpt=${JSON.stringify(options)}`);
  check("seccomp_not_unconfined", !options.some((o) => /^seccomp[=:]unconfined$/.test(o)), options.find((o) => /^seccomp[=:]/.test(o)) || "Docker default seccomp profile");
  check("not_privileged", h.Privileged === false, `Privileged=${h.Privileged}`);
  check("readonly_rootfs", h.ReadonlyRootfs === true, h.ReadonlyRootfs ? "read-only image rootfs" : "writable image rootfs (hardening pending)");
  check("limits", Number(h.PidsLimit) > 0 && h.Memory === Math.round(computer.resources.memoryMb) * 1024 * 1024 && h.NanoCpus === computer.resources.cpu * 1e9, `PidsLimit=${h.PidsLimit}; Memory=${h.Memory}; NanoCpus=${h.NanoCpus}; expected memory=${computer.resources.memoryMb} MB, cpu=${computer.resources.cpu}`);
  check("no_docker_socket_mount", !mounts.some((m) => /(?:^|\/)docker\.sock(?:\/|$)/.test(m.Source) || /(?:^|\/)docker\.sock(?:\/|$)/.test(m.Destination)), "Mount sources and destinations checked for docker.sock");
  check("no_host_home_mount", !mounts.some((m) => {
    const s = posix.normalize(m.Source);
    return s === "/" || s === "/root" || s === "/home" || s === "/Users" || /^\/(?:home|Users)\/[^/]+$/.test(s);
  }), "Mount sources checked for host root and home directories");
  check("mounts_expected", Array.isArray(inspect.Mounts) && unexpected.length === 0, unexpected.length ? `Unexpected mounts: ${unexpected.map((m) => `${m.Source}:${m.Destination}:${m.RW ? "rw" : "ro"}`).join(", ")}` : "Only expected mount sources, destinations and write flags");
  check("network_mode", mode === "open" || network === "none" || internal ? true : null, `NetworkMode=${network}; profile network.mode=${mode}${mode !== "open" && network !== "none" && !internal ? "; not enforced yet" : internal ? "; host-inspected internal network" : ""}`);
  return { checks };
}

// runtime/sandbox-selftest.ts
var PROBE_CHECKS = ["writes_outside_writable_mounts_denied", "docker_socket_absent", "host_home_absent", "no_privilege_escalation", "cpu_mem_pids_limited"];
function combineSandbox(checks, observations = {}, attestation = "host-attested") {
  const combined = Object.fromEntries(Object.entries(checks).map(([key, value]) => [key, { ...value }]));
  const corroboration = { readonly_rootfs: ["writes_outside_writable_mounts_denied"], no_docker_socket_mount: ["docker_socket_absent"], no_host_home_mount: ["host_home_absent"], limits: ["cpu_mem_pids_limited"], no_new_privileges: ["no_privilege_escalation"], cap_drop_all: ["no_privilege_escalation"], seccomp_not_unconfined: ["no_privilege_escalation"] };
  for (const [key, names] of Object.entries(corroboration)) for (const name of names) {
    const fact = combined[key], observation = observations[name];
    const composite = ["no_privilege_escalation", "cpu_mem_pids_limited"].includes(name);
    const allPrivilegeFacts = ["no_new_privileges", "cap_drop_all", "seccomp_not_unconfined"].every((key2) => combined[key2]?.ok === true);
    const contradictsComposite = !composite || observation?.ok === true || name === "no_privilege_escalation" && allPrivilegeFacts || name === "cpu_mem_pids_limited";
    if (fact && observation && fact.ok !== null && observation.ok !== null && fact.ok !== observation.ok && contradictsComposite) {
      fact.tampering_suspected = true;
      fact.detail += `; tampering_suspected: probe ${name} disagrees`;
    }
  }
  const values = Object.values(combined), status = values.some((c) => c.ok === false || c.tampering_suspected) ? "red" : values.some((c) => c.ok === null) || Object.values(observations).some((c) => c.ok !== true) ? "amber" : "green";
  return { probe: "sandbox-selftest/v1", runnerKind: "container", attestation, status, checks: combined, observations };
}
function directSandbox(attestation = "host-attested") {
  return { probe: "sandbox-selftest/v1", runnerKind: "native", attestation, status: "amber", checks: Object.fromEntries([...CONTAINER_CHECKS, ...PROBE_CHECKS].map((key) => [key, { ok: null, detail: "not a sandbox (direct access)" }])) };
}
var SANDBOX_EXEC_ARGS = ["env", "-i", "PATH=/usr/local/bin:/usr/bin:/bin", "python", "-I", "-S", "/opt/open-harness/sandbox_selftest.py"];
function dockerJson(args2, input = "{}\n") {
  return new Promise((resolve5, reject) => {
    const child = spawn("docker", args2, { stdio: ["pipe", "pipe", "pipe"] });
    const chunks = [];
    let size = 0, failure;
    const timer = setTimeout(() => {
      failure = new Error("Sandbox check timed out.");
      child.kill("SIGKILL");
    }, 25e3);
    child.stdout.on("data", (part) => {
      size += part.length;
      if (size > 1e6) {
        failure = new Error("Sandbox check output exceeded its limit.");
        child.kill("SIGKILL");
      } else chunks.push(part);
    });
    child.stderr.resume();
    child.stdin.on("error", () => {
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (failure || code) return reject(failure || new Error("Docker sandbox check failed."));
      try {
        resolve5(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(new Error("Sandbox check returned invalid JSON."));
      }
    });
    child.stdin.end(input);
  });
}
function probeChecks(value) {
  if (!value || typeof value !== "object" || !("probe" in value) || value.probe !== "sandbox-selftest/v1" || !("checks" in value) || !value.checks || typeof value.checks !== "object" || Array.isArray(value.checks)) throw new Error("Invalid sandbox probe response.");
  const checks = value.checks;
  if (!PROBE_CHECKS.every((key) => key in checks)) throw new Error("Incomplete sandbox probe response.");
  for (const check of Object.values(value.checks)) if (!check || ![true, false, null].includes(check.ok) || typeof check.detail !== "string") throw new Error("Invalid sandbox probe check.");
  return value.checks;
}
async function sandboxSelftest(container, expected, attestation = "host-attested", transport = dockerJson) {
  const inspected = await transport(["inspect", container]);
  if (!Array.isArray(inspected) || inspected.length !== 1 || !inspected[0]?.HostConfig) throw new Error("Invalid Docker inspect response.");
  const containerInspect = inspected[0];
  if (expected.computer.network?.mode !== "open" && containerInspect.HostConfig.NetworkMode !== "none") {
    const networks = containerInspect.NetworkSettings?.Networks || {};
    const names = Object.keys(networks);
    for (const name of names) networks[name].Internal = false;
    if (names.length) {
      try {
        const metadata = await transport(["network", "inspect", ...names]);
        if (Array.isArray(metadata)) for (const name of names) {
          const network = metadata.find((n) => n.Name === name && n.Id === networks[name].NetworkID);
          networks[name].Internal = network?.Internal === true;
        }
      } catch {
      }
    }
  }
  const { checks } = attestContainer(inspected[0], expected);
  let observations;
  try {
    observations = probeChecks(await transport(["exec", "-i", container, ...SANDBOX_EXEC_ARGS]));
  } catch (error) {
    observations = { probe_available: { ok: null, detail: error instanceof Error ? error.message : "Probe unavailable; rebuild the Hermes image." } };
  }
  return combineSandbox(checks, observations, attestation);
}

// runtime/runner.ts
import { existsSync as existsSync3, mkdirSync as mkdirSync7, readFileSync as readFileSync3, writeFileSync as writeFileSync6, chmodSync as chmodSync3, readdirSync as readdirSync2, unlinkSync as unlinkSync3 } from "node:fs";
import { homedir, hostname, platform as platform2, arch } from "node:os";
import { join as join5, resolve as resolve4 } from "node:path";
import { spawn as spawn5, spawnSync as spawnSync5 } from "node:child_process";

// runtime/hermes.ts
import { spawn as spawn3, spawnSync as spawnSync2 } from "node:child_process";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync as mkdirSync2, writeFileSync } from "node:fs";
import { isAbsolute, join as join2, resolve } from "node:path";

// lib/agent-profile.ts
var DEFAULT_NETWORK = { mode: "open", allow: [] };
var DEFAULT_COMPUTER = { machineId: "local", access: "private", folders: [], desktop: "none", reserveMachine: false, network: { ...DEFAULT_NETWORK, allow: [] }, resources: { cpu: 2, memoryMb: 4096, concurrency: 4 } };
var MCP_PREFIX = "mcp__";
var COORDINATION_SERVER = "open_harness";
function mcpToolId(server, tool) {
  return `${MCP_PREFIX}${server}__${tool}`;
}
var TASK_TOOL = mcpToolId(COORDINATION_SERVER, "task");
var HANDOFF_TOOL = mcpToolId(COORDINATION_SERVER, "delegate_named_agent");
var ROUTINE_TOOL = mcpToolId(COORDINATION_SERVER, "create_open_harness_routine");

// runtime/readiness.ts
import { spawn as spawn2, spawnSync } from "node:child_process";

// lib/hermes-pin.ts
var HERMES_RELEASE = "v2026.9.11";
var HERMES_IMAGE_TAG = HERMES_RELEASE.replace(/^v/, "");

// runtime/readiness.ts
var HERMES_IMAGE = process.env.OPEN_HARNESS_HERMES_IMAGE || `open-harness-hermes:${HERMES_IMAGE_TAG}`;
var RUNTIME_CONTRACT = 2;
var RUNTIME_LABEL = "dev.openharness.runtime";
function classifyContract(result) {
  if (result.status !== 0) return "missing";
  return result.stdout.trim() === String(RUNTIME_CONTRACT) ? "current" : "stale";
}
function imageContract(run2 = command) {
  return classifyContract(run2("docker", ["image", "inspect", "-f", `{{index .Config.Labels "${RUNTIME_LABEL}"}}`, HERMES_IMAGE]));
}
var platform = ["linux", "darwin", "win32"].includes(process.platform) ? process.platform : "unknown";
function command(name, args2, timeout = 7e3) {
  return spawnSync(name, args2, { encoding: "utf8", timeout });
}

// runtime/teams.ts
import { mkdirSync } from "node:fs";
import { join } from "node:path";
function safeTeamIds(teamIds) {
  return [...new Set(teamIds.map((id) => {
    if (typeof id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) throw new Error("Invalid team id.");
    return id;
  }))].sort();
}
function ensureTeamFolders(stateRoot2, teamIds) {
  const ids = safeTeamIds(teamIds), root = join(stateRoot2, "teams");
  mkdirSync(root, { recursive: true, mode: 448 });
  for (const id of ids) mkdirSync(join(root, id, "shared"), { recursive: true });
}

// runtime/hermes.ts
var FIRST_SETUP_MESSAGE = "Docker is ready, but the pinned Hermes runtime still needs its first-time setup.";
var STALE_IMAGE_MESSAGE = "Docker is ready, but the agent runtime on this computer was built before a fix. Open Settings \u2192 Readiness and update it.";
function lastWords(stderrTail, keep = 3, limit = 400) {
  const lines = stderrTail.filter((line) => line.trim()).slice(-keep);
  if (!lines.length) return "";
  const text = lines.join(" | ");
  return ` Last output: ${text.length > limit ? `\u2026${text.slice(-limit)}` : text}`;
}
var GATEWAY_ENV = ["-e", "HERMES_GATEWAY_SESSION=1"];
var HermesGateway = class extends EventEmitter {
  constructor(container, allowedTools = null, native = null) {
    super();
    this.container = container;
    this.allowedTools = allowedTools;
    this.native = native;
    this.child = null;
    this.requestId = 0;
    this.pending = /* @__PURE__ */ new Map();
    this.mockApproval = null;
    // Hermes reports its failures on stderr and then dies. Without a copy, the exit
    // code is all that survives, and "exited with code 1" tells an operator nothing.
    this.stderrTail = [];
  }
  async start() {
    if (process.env.OPEN_HARNESS_MOCK === "1") {
      queueMicrotask(() => this.emit("event", { type: "gateway.ready", payload: { mock: true } }));
      return;
    }
    if (this.child && !this.child.killed) return;
    this.child = this.native ? spawn3(this.native.python || process.env.HERMES_PYTHON || "python3", [this.native.entry], { cwd: this.native.cwd, env: this.native.env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" }) : spawn3("docker", ["exec", "-i", ...GATEWAY_ENV, this.container, "python", "/opt/open-harness/managed_entry.py"], { stdio: ["pipe", "pipe", "pipe"] });
    createInterface({ input: this.child.stdout }).on("line", (line) => {
      try {
        const value = JSON.parse(line);
        if (value.id != null && this.pending.has(String(value.id))) {
          const pending = this.pending.get(String(value.id));
          clearTimeout(pending.timer);
          this.pending.delete(String(value.id));
          if (value.error) pending.reject(new Error(value.error.message || JSON.stringify(value.error)));
          else pending.resolve(value.result);
        } else {
          const event = value.method === "event" ? value.params : value.params?.event ?? value;
          this.emit("event", event);
        }
      } catch {
        this.emit("log", { level: "warn", message: line.slice(0, 1e3) });
      }
    });
    this.stderrTail = [];
    createInterface({ input: this.child.stderr }).on("line", (line) => {
      const message = line.slice(0, 1e3);
      this.stderrTail.push(message);
      if (this.stderrTail.length > 50) this.stderrTail.shift();
      this.emit("log", { level: "debug", message });
    });
    this.child.once("exit", (code) => {
      const error = Object.assign(new Error(`Hermes ${this.native ? "host" : "container"} gateway exited with code ${code ?? "unknown"}.${lastWords(this.stderrTail)} Inspect its saved work before retrying.`), { interrupted: true });
      for (const pending of this.pending.values()) {
        clearTimeout(pending.timer);
        pending.reject(error);
      }
      this.pending.clear();
      this.child = null;
      this.emit("exit", error);
    });
    await new Promise((resolve5, reject) => {
      const timer = setTimeout(() => reject(new Error("Hermes gateway did not become ready.")), 3e4);
      const ready = (event) => {
        if (event?.type === "gateway.ready") {
          clearTimeout(timer);
          this.off("event", ready);
          resolve5();
        }
      };
      this.on("event", ready);
      this.child.once("exit", () => {
        clearTimeout(timer);
        reject(new Error("Hermes gateway exited during startup."));
      });
    });
  }
  request(method, params = {}, timeout = 3e5) {
    if (process.env.OPEN_HARNESS_MOCK === "1") return this.mockRequest(method, params);
    if (!this.child) return Promise.reject(new Error("Hermes gateway is not running."));
    const id = String(++this.requestId);
    return new Promise((resolve5, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out.`));
      }, timeout);
      this.pending.set(id, { resolve: resolve5, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  submitPrompt(sessionId, text, timeout = 24 * 60 * 60 * 1e3) {
    return new Promise((resolve5, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off("event", onEvent);
        this.off("exit", onExit);
      };
      const onExit = (error) => {
        cleanup();
        reject(error);
      };
      const onEvent = (value) => {
        if (value.session_id !== sessionId) return;
        const payload = value.payload || {};
        if (value.type === "error") onExit(new Error(payload.message || "Hermes execution failed."));
        if (value.type === "message.complete") {
          if (payload.status === "error" || payload.status === "interrupted") onExit(Object.assign(new Error(payload.error || payload.text || "Hermes execution was interrupted."), { interrupted: payload.status === "interrupted" }));
          else {
            cleanup();
            resolve5(payload);
          }
        }
      };
      const timer = setTimeout(() => onExit(Object.assign(new Error("Hermes completion was not confirmed. Inspect the session before retrying."), { interrupted: true })), timeout);
      this.on("event", onEvent);
      this.on("exit", onExit);
      this.request("prompt.submit", { session_id: sessionId, text }, timeout).then((result) => {
        if (result?.status !== "streaming") {
          cleanup();
          resolve5(result);
        }
      }, onExit);
    });
  }
  async mockRequest(method, params) {
    if (method === "session.create") return { session_id: crypto.randomUUID() };
    if (method === "prompt.submit") {
      const prompt = String(params.text || "");
      if (prompt.includes("MOCK_TOOL:")) {
        const name = prompt.split("MOCK_TOOL:")[1].split(/\s/)[0];
        if (!this.allowedTools?.includes(name)) throw new Error(`Tool ${name} is disabled in this agent profile.`);
      }
      const canUseTerminal = this.allowedTools === null || this.allowedTools.includes("terminal");
      if (canUseTerminal) this.emit("event", { type: "tool.start", payload: { id: "mock-tool", name: "terminal", preview: "python task.py" } });
      if (prompt.includes("MOCK_SLOW")) await new Promise((resolve5) => setTimeout(resolve5, 800));
      if (prompt.includes("MOCK_APPROVAL")) {
        this.emit("event", { type: "approval.request", payload: { request_id: "mock-approval", command: "publish mock result" } });
        const decision = await new Promise((resolve5) => {
          this.mockApproval = resolve5;
        });
        if (decision === "deny") throw new Error("Mock action was denied.");
      }
      if (canUseTerminal) this.emit("event", { type: "tool.complete", payload: { id: "mock-tool", name: "terminal", result: "Created and executed task.py" } });
      this.emit("event", { type: "message.delta", payload: { text: "Hermes mock completed the task." } });
      return { final_response: "Hermes mock completed the task." };
    }
    if (method === "approval.respond") {
      this.mockApproval?.(String(params.choice));
      this.mockApproval = null;
      return { resolved: 1 };
    }
    if (["session.steer", "session.interrupt", "process.stop"].includes(method)) return { ok: true };
    return { ok: true };
  }
  async stop() {
    if (process.env.OPEN_HARNESS_MOCK !== "1" && !this.native) await new Promise((resolve5, reject) => {
      const child = spawn3("docker", ["stop", "--time", "2", this.container], { stdio: "ignore" });
      child.once("error", () => reject(new Error("Could not stop the agent container. Check Docker.")));
      child.once("exit", (code) => code === 0 ? resolve5() : reject(new Error("Docker could not confirm the agent container stopped.")));
    });
    if (process.env.OPEN_HARNESS_MOCK !== "1" && this.native && this.child?.pid) {
      if (process.platform === "win32") spawnSync2("taskkill", ["/PID", String(this.child.pid), "/T", "/F"], { stdio: "ignore" });
      else {
        try {
          process.kill(-this.child.pid, "SIGTERM");
        } catch {
          this.child.kill("SIGTERM");
        }
      }
    }
    this.mockApproval?.("deny");
    this.mockApproval = null;
    this.child?.kill("SIGTERM");
    this.child = null;
    this.emit("exit", Object.assign(new Error("Agent runtime stopped."), { interrupted: true }));
  }
};
var sharingCache = null;
function stateSharing(stateRoot2) {
  if (process.env.OPEN_HARNESS_MOCK === "1") return { ok: true, detail: "Deterministic test runtime shares state directly." };
  const root = resolve(stateRoot2);
  if (sharingCache?.root === root) return sharingCache.value;
  let value;
  try {
    const dir = join2(root, ".mount-probe");
    mkdirSync2(dir, { recursive: true });
    const token = randomUUID();
    writeFileSync(join2(dir, "canary"), token, { mode: 420 });
    const result = spawnSync2("docker", [
      "run",
      "--rm",
      "--user",
      containerUser(),
      "-v",
      `${dir}:/probe:ro`,
      HERMES_IMAGE,
      "cat",
      "/probe/canary"
    ], { encoding: "utf8", timeout: 6e4 });
    value = result.stdout.trim() === token ? { ok: true, detail: "Docker can read the Open Harness data folder." } : { ok: false, detail: `Docker cannot read the Open Harness data folder at ${root}, so agent containers would start with an empty profile and never receive your model credential. Add this folder to Docker Desktop \u2192 Settings \u2192 Resources \u2192 File sharing, or set OPEN_HARNESS_STATE_DIR to a folder inside your home directory.` };
  } catch {
    value = { ok: false, detail: `Open Harness could not verify that Docker can read its data folder at ${root}.` };
  }
  sharingCache = { root, value };
  return value;
}
function containerSignature(selected, imageId, stateRoot2 = "", teamIds = [], agentId = "", user = "") {
  return createHash("sha256").update(JSON.stringify({ access: selected.access, folders: selected.folders, desktop: selected.desktop, resources: selected.resources, ...(selected.network?.mode ?? DEFAULT_NETWORK.mode) !== DEFAULT_NETWORK.mode || selected.network?.allow.length ? { network: selected.network } : {}, ...teamIds.length ? { teamIds: safeTeamIds(teamIds) } : {}, imageId, stateRoot: stateRoot2 && resolve(stateRoot2), ...agentId.length > 48 ? { agentId } : {}, ...user ? { user } : {} })).digest("hex").slice(0, 24);
}
var imageIdCache = null;
function currentImageId() {
  if (imageIdCache && Date.now() - imageIdCache.at < 5e3) return imageIdCache.id;
  const result = spawnSync2("docker", ["image", "inspect", "-f", "{{.Id}}", HERMES_IMAGE], { encoding: "utf8", timeout: 1e4 });
  imageIdCache = { id: result.status === 0 ? result.stdout.trim() : "", at: Date.now() };
  return imageIdCache.id;
}
var MANAGED_LABEL = "open-harness.managed";
function teamMountArgs(stateRoot2, teamIds) {
  return safeTeamIds(teamIds).flatMap((id) => ["-v", `${join2(stateRoot2, "teams", id, "shared")}:/workspace/teams/${id}`]);
}
function shouldRebuildContainer(currentSignature, signature, isBusy) {
  return currentSignature !== signature && !isBusy;
}
function containerNameFor(agentId) {
  const suffix = agentId.length <= 48 ? agentId : `${agentId.slice(0, 39)}-${createHash("sha256").update(agentId).digest("hex").slice(0, 8)}`;
  return `open-harness-${suffix}`;
}
function containerUser(ids = { uid: process.getuid?.(), gid: process.getgid?.() }) {
  return `${ids.uid ?? 1e3}:${ids.gid ?? 1e3}`;
}
function signatureUser(user = containerUser()) {
  return user.split(":").includes("0") ? user : "";
}
function agentMountDirs(stateRoot2, agentId) {
  const root = join2(stateRoot2, "agents", agentId);
  return { profile: join2(root, "profile"), privateDir: join2(root, "private"), managed: join2(root, "managed") };
}
function ensureContainer(agentId, stateRoot2, computer, teamIds = [], isBusy = () => false) {
  teamIds = safeTeamIds(teamIds);
  if (process.env.OPEN_HARNESS_MOCK === "1") return `mock-${agentId}`;
  const sharing = stateSharing(stateRoot2);
  if (!sharing.ok) throw new Error(sharing.detail);
  const contract = imageContract();
  if (contract !== "current") throw new Error(contract === "missing" ? FIRST_SETUP_MESSAGE : STALE_IMAGE_MESSAGE);
  const name = containerNameFor(agentId);
  const selected = computer || { machineId: "local", access: "private", folders: [], desktop: "none", reserveMachine: false, network: DEFAULT_NETWORK, resources: { cpu: 2, memoryMb: 4096, concurrency: 4 } };
  const signature = containerSignature(selected, currentImageId(), stateRoot2, teamIds, agentId, signatureUser());
  const inspect = spawnSync2("docker", ["inspect", "-f", '{{.State.Running}} {{index .Config.Labels "open-harness.config"}}', name], { encoding: "utf8", timeout: 1e4 });
  if (inspect.status === 0) {
    const [running, currentSignature] = inspect.stdout.trim().split(/\s+/);
    if (shouldRebuildContainer(currentSignature, signature, isBusy())) {
      spawnSync2("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 2e4 });
    } else if (running !== "true") {
      const started = spawnSync2("docker", ["start", name], { encoding: "utf8", timeout: 2e4 });
      if (started.status !== 0) throw new Error(started.error?.code === "ETIMEDOUT" ? "Docker did not respond within 20s. Check the Docker daemon." : started.stderr.trim() || "Could not start the agent container.");
      return name;
    } else {
      return name;
    }
  }
  const { profile, privateDir, managed } = agentMountDirs(stateRoot2, agentId), shared = join2(stateRoot2, "shared");
  ensureTeamFolders(stateRoot2, teamIds);
  const mounts = teamMountArgs(stateRoot2, teamIds);
  if (selected.access === "folders") selected.folders.forEach((folder, index) => {
    const source = isAbsolute(folder.path) ? folder.path : resolve(folder.path);
    if (!existsSync(source)) throw new Error(`Shared folder does not exist on this computer: ${folder.path}`);
    mounts.push("-v", `${source}:/workspace/mounts/folder-${index + 1}${folder.mode === "read" ? ":ro" : ""}`);
  });
  const run2 = spawnSync2("docker", [
    "run",
    "-d",
    "--name",
    name,
    "--restart",
    "unless-stopped",
    "--label",
    `open-harness.config=${signature}`,
    "--label",
    `${MANAGED_LABEL}=1`,
    "--security-opt",
    "no-new-privileges",
    "--cap-drop",
    "ALL",
    "--pids-limit",
    "512",
    "--memory",
    `${Math.round(selected.resources.memoryMb)}m`,
    "--cpus",
    String(selected.resources.cpu),
    "--add-host",
    "host.docker.internal:host-gateway",
    "--user",
    containerUser(),
    "-e",
    "HOME=/workspace/private",
    ...selected.desktop === "virtual" ? ["-e", "DISPLAY=:99", "-e", "OPEN_HARNESS_VIRTUAL_DESKTOP=1"] : [],
    "-v",
    `${managed}:/run/open-harness:ro`,
    "-v",
    `${profile}:/home/hermes/.hermes`,
    "-v",
    `${privateDir}:/workspace/private`,
    "-v",
    `${shared}:/workspace/shared`,
    ...mounts,
    HERMES_IMAGE
  ], { encoding: "utf8", timeout: 3e4 });
  if (run2.status !== 0) throw new Error(run2.error?.code === "ETIMEDOUT" ? "Docker did not respond within 30s. Check the Docker daemon." : run2.stderr.trim() || "Could not create the private agent workspace. Open Readiness in Settings and finish setup.");
  return name;
}

// runtime/profile-runtime.ts
import { spawn as spawn4, spawnSync as spawnSync3 } from "node:child_process";
import { copyFileSync, mkdirSync as mkdirSync3, writeFileSync as writeFileSync2, renameSync, chmodSync } from "node:fs";
import { join as join3 } from "node:path";
var COORDINATION_TOOLS = [
  { id: TASK_TOOL, name: "Task board", group: "other", description: "Read and update assigned board tasks.", available: true },
  { id: HANDOFF_TOOL, name: "Hand off to another agent", group: "delegation", description: "Assign explicit task context to a named agent on a shared team.", available: true },
  { id: ROUTINE_TOOL, name: "Create a routine", group: "scheduling", description: "Schedule work through Open Harness.", available: true }
];
var mockTools = [
  ["terminal", "terminal"],
  ["process", "terminal"],
  ["execute_code", "code"],
  ["read_file", "files"],
  ["write_file", "files"],
  ["search_files", "files"],
  ["web_search", "web"],
  ["web_extract", "web"],
  ["browser_navigate", "browser"],
  ["browser_screenshot", "browser"],
  ["memory", "memory"],
  ["skills_list", "skills"],
  ["skill_manage", "skills"],
  ["session_search", "recall"],
  ["delegate_task", "delegation"]
].map(([id, group]) => ({ id, group, name: id.replaceAll("_", " "), description: "Deterministic test runtime tool.", available: true }));
function groupTool(tool) {
  const group = { file: "files", terminal: "terminal", process: "terminal", code_execution: "code", execute_code: "code", web: "web", browser: "browser", computer_use: "desktop", memory: "memory", skills: "skills", session_search: "recall", delegation: "delegation", delegate: "delegation", cronjob: "scheduling" }[tool.group] || (tool.id.startsWith("mcp_") ? "mcp" : tool.group);
  return { ...tool, group };
}
function runtimeProbe(container, input) {
  return new Promise((resolve5, reject) => {
    const child = spawn4("docker", ["exec", "-i", container, "python", "/opt/open-harness/inspect_runtime.py"], { stdio: ["pipe", "pipe", "pipe"] });
    let output2 = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Runtime connection check timed out."));
    }, 25e3);
    child.stdout.on("data", (part) => {
      output2 += part;
      if (output2.length > 5e6) child.kill();
    });
    child.stderr.resume();
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error("Docker could not start the runtime check."));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const value = JSON.parse(output2.trim());
        if (code || value.error) reject(new Error(value.error || "Runtime check failed."));
        else resolve5(value);
      } catch {
        reject(new Error("Runtime check returned an invalid response. Rebuild the Hermes image."));
      }
    });
    child.stdin.end(JSON.stringify(input) + "\n");
  });
}
function nativeRuntimeProbe(profileHome, input) {
  const executable = [process.env.HERMES_PYTHON, process.platform === "win32" ? "python" : "python3", "python"].filter(Boolean).find((name) => spawnSync3(name, ["-c", "import hermes_cli, open_harness_policy"], { stdio: "ignore", timeout: 8e3 }).status === 0);
  if (!executable) throw new Error("Direct access needs the Hermes host runtime. Finish the direct-access setup on this computer.");
  const result = spawnSync3(executable, [join3(import.meta.dirname, "hermes", "inspect_runtime.py")], { input: JSON.stringify(input) + "\n", encoding: "utf8", env: { ...process.env, HERMES_HOME: profileHome }, maxBuffer: 5e6, timeout: 25e3 });
  if (result.status || !result.stdout) throw new Error(result.stderr || "Direct computer access check failed.");
  const value = JSON.parse(result.stdout);
  if (value.error) throw new Error(String(value.error));
  return value;
}
function atomic(path2, data) {
  writeFileSync2(`${path2}.tmp`, data, { mode: 384 });
  renameSync(`${path2}.tmp`, path2);
  chmodSync(path2, 384);
}
function prepareProfile(root, profile, effective, secrets, token, runId, options = {}) {
  const dir = join3(root, "agents", profile.id), home = join3(dir, "profile"), managed = join3(dir, "managed");
  for (const path2 of [home, managed, join3(dir, "private")]) mkdirSync3(path2, { recursive: true });
  const mcp = {};
  const coordination = join3(managed, "coordination.mjs");
  copyFileSync(join3(import.meta.dirname, "hermes", "coordination.mjs"), coordination);
  chmodSync(coordination, 384);
  if (profile.allowedTools.some((id) => COORDINATION_TOOLS.some((t) => t.id === id))) mcp.open_harness = { command: "node", args: [options.coordinationCommand || "/run/open-harness/coordination.mjs"], env: { OPEN_HARNESS_AGENT_ID: profile.id, OPEN_HARNESS_AGENT_TOKEN: token, OPEN_HARNESS_RUN_ID: runId, ...options.controlUrl ? { OPEN_HARNESS_CONTROL_URL: options.controlUrl } : {}, ...options.controlSocket ? { OPEN_HARNESS_CONTROL_SOCKET: options.controlSocket } : {} } };
  const env = {};
  const secretValues = secrets.environment();
  const customEndpoint = Boolean(effective.baseUrl);
  const hermesProvider = customEndpoint ? "custom" : { local: "custom", openai: "openai-api" }[effective.provider] || effective.provider;
  const customKeyEnv = "OPEN_HARNESS_MODEL_API_KEY";
  const hasCredential = Boolean(effective.credentialRef && secretValues[effective.credentialRef]);
  if (hasCredential) {
    env[effective.credentialRef] = secretValues[effective.credentialRef];
    if (customEndpoint) env[customKeyEnv] = secretValues[effective.credentialRef];
    const providerEnv = { xai: "XAI_API_KEY", openrouter: "OPENROUTER_API_KEY", anthropic: "ANTHROPIC_API_KEY", openai: "OPENAI_API_KEY", "openai-api": "OPENAI_API_KEY" }[effective.provider];
    if (providerEnv && !customEndpoint) env[providerEnv] = secretValues[effective.credentialRef];
  }
  const providers = customEndpoint ? { custom: { name: "custom", base_url: effective.baseUrl, ...hasCredential ? { key_env: customKeyEnv } : {}, ...effective.model ? { default_model: effective.model } : {} } } : void 0;
  for (const c of profile.connectors.filter((c2) => c2.enabled)) {
    const connectorEnv = c.secretRef && secretValues[c.secretRef] ? { [c.secretRef]: secretValues[c.secretRef] } : {};
    Object.assign(env, connectorEnv);
    mcp[c.name] = { command: c.command, args: c.args, env: c.secretRef ? { [c.secretRef]: "${" + c.secretRef + "}" } : {} };
  }
  const config = { model: { default: effective.model, provider: hermesProvider, ...effective.baseUrl ? { base_url: effective.baseUrl } : {} }, terminal: { backend: "local", cwd: options.cwd || "/workspace/shared", home_mode: "profile" }, approvals: { mode: "smart", unattended_mode: "deny", cron_mode: "deny" }, computer_use: { permission_mode: "standard", no_overlay: profile.computer.desktop === "virtual" }, cron: { enabled: false }, delegation: { inherit_mcp_toolsets: false }, tools: { tool_search: { enabled: "off" } }, plugins: { enabled: ["open_harness_policy"] }, ...providers ? { providers } : {}, mcp_servers: mcp };
  atomic(join3(home, "config.yaml"), JSON.stringify(config, null, 2));
  atomic(join3(home, "SOUL.md"), profile.prompt.enabled ? profile.prompt.text : "");
  atomic(join3(home, ".env"), Object.entries(env).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join("\n") + "\n");
  atomic(join3(managed, "policy.json"), JSON.stringify({ runId, revision: profile.revision, allowedTools: profile.allowedTools }));
}
async function discoverModels(gateway) {
  if (process.env.OPEN_HARNESS_MOCK === "1") return { models: [{ id: "mock-atlas", provider: "mock", label: "Mock Atlas" }, { id: "mock-scout", provider: "mock", label: "Mock Scout" }] };
  const result = await gateway.request("model.options", { refresh: true }, 3e4);
  return normalizeModels(result);
}
function normalizeModels(result) {
  const models = [];
  function walk(value, provider = "") {
    if (typeof value === "string" && provider) {
      models.push({ id: value, provider, label: value });
      return;
    }
    if (!value || typeof value !== "object") return;
    if (Array.isArray(value)) {
      value.forEach((item) => walk(item, provider));
      return;
    }
    const row = value;
    const p = String(row.slug || row.provider_id || row.provider || provider);
    const id = row.model_id || row.model || (p && !row.models ? row.id : "");
    if (typeof id === "string" && id && p) models.push({ id, provider: p, label: String(row.name || row.label || id) });
    for (const key of ["providers", "models", "options", "items"]) if (row[key]) walk(row[key], key === "models" ? String(row.slug || row.provider_id || row.provider || row.id || provider) : p);
  }
  walk(result);
  if (!models.length) return { models, error: "The runtime returned no model choices. Refresh or enter a custom model ID." };
  return { models: [...new Map(models.map((m) => [`${m.provider}:${m.id}`, m])).values()] };
}

// runtime/transfer-files.ts
import { createHash as createHash2 } from "node:crypto";
import { lstatSync as lstatSync2, mkdirSync as mkdirSync5, mkdtempSync as mkdtempSync2, rmSync as rmSync2, writeFileSync as writeFileSync4 } from "node:fs";
import path, { dirname, join as join4, normalize, relative, resolve as resolve3 } from "node:path";

// runtime/safe-fs.ts
import { closeSync, constants, fstatSync, ftruncateSync, lstatSync, mkdirSync as mkdirSync4, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync as renameSync2, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync as writeFileSync3, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute as isAbsolute2, resolve as resolve2, sep } from "node:path";
var SafeFsError = class extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
    this.name = "SafeFsError";
  }
};
var { O_RDONLY, O_DIRECTORY, O_NOFOLLOW, O_NONBLOCK, O_WRONLY, O_CREAT } = constants;
var DIR_FLAGS = O_RDONLY | O_DIRECTORY | O_NOFOLLOW;
function remap(error) {
  if (error instanceof SafeFsError) return error;
  switch (error?.code) {
    case "ELOOP":
      return new SafeFsError("symlink", "Refusing to follow a symbolic link.");
    case "ENOENT":
      return new SafeFsError("not-found", "No such file or directory.");
    case "ENOTDIR":
      return new SafeFsError("invalid-path", "A path component is not a directory.");
    case "EISDIR":
      return new SafeFsError("not-regular", "Target is a directory, not a regular file.");
    case "ENXIO":
      return new SafeFsError("not-regular", "Not a regular file.");
    // O_WRONLY|O_NONBLOCK on a FIFO with no reader
    case "EWOULDBLOCK":
      return new SafeFsError("not-regular", "Not a regular file.");
    // non-blocking open would have blocked
    case "EEXIST":
      return new SafeFsError("conflict", "A file or directory already exists at that path.");
    case "ENOTEMPTY":
      return new SafeFsError("conflict", "The directory changed during removal.");
    case "EXDEV":
      return new SafeFsError("conflict", "Cannot move across filesystems; staging must share the destination filesystem.");
    default:
      return error instanceof Error ? error : new Error(String(error));
  }
}
function components(rel) {
  if (typeof rel !== "string" || rel.includes("\0") || isAbsolute2(rel)) throw new SafeFsError("invalid-path", "Path must be relative and free of NUL bytes.");
  if (rel === "") return [];
  const parts = rel.split("/");
  for (const part of parts) if (part === "" || part === "." || part === ".." || part.includes("\\")) throw new SafeFsError("invalid-path", "Path must not contain empty, relative, or separator-escaped components.");
  return parts;
}
function assertTrustedAnchor(dir) {
  if (typeof dir !== "string" || dir.includes("\0") || !isAbsolute2(dir) || resolve2(dir) !== dir) throw new SafeFsError("invalid-path", "Anchor must be an absolute, normalized path with no traversal.");
}
var hooks = {};
function testHooksEnabled() {
  return process.env.OPEN_HARNESS_SAFE_FS_TEST_HOOKS === "1";
}
function runHook(phase, name) {
  if (testHooksEnabled()) hooks[phase]?.({ phase, name });
}
var procPath = (fd, name) => `/proc/self/fd/${fd}/${name}`;
function closeQuietly(fd) {
  try {
    closeSync(fd);
  } catch {
  }
}
var probeResult;
function probe() {
  let base = null;
  try {
    base = mkdtempSync(resolve2(tmpdir(), "oh-safefs-"));
    const outside = resolve2(base, "outside");
    mkdirSync4(outside);
    writeFileSync3(resolve2(outside, "canary"), "canary");
    mkdirSync4(resolve2(base, "d"));
    writeFileSync3(resolve2(base, "d", "f"), "probe", { mode: 384 });
    const anchorFd = openSync(base, DIR_FLAGS);
    try {
      const dFd = openSync(procPath(anchorFd, "d"), DIR_FLAGS);
      try {
        const fFd = openSync(procPath(dFd, "f"), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
        try {
          const st = fstatSync(fFd);
          if (!st.isFile() || st.size !== 5) throw new Error("probe read failed");
        } finally {
          closeQuietly(fFd);
        }
        if (!readdirSync(`/proc/self/fd/${dFd}`).includes("f")) throw new Error("probe readdir failed");
        if (!lstatSync(procPath(dFd, "f")).isFile()) throw new Error("probe lstat failed");
        const wFd = openSync(procPath(dFd, "g"), O_WRONLY | O_CREAT | O_NOFOLLOW, 384);
        try {
          writeSync(wFd, Buffer.from("x"));
        } finally {
          closeQuietly(wFd);
        }
        mkdirSync4(procPath(dFd, "sub"), { mode: 448 });
        const subFd = openSync(procPath(dFd, "sub"), DIR_FLAGS);
        try {
          renameSync2(procPath(dFd, "g"), procPath(subFd, "g"));
          unlinkSync(procPath(subFd, "g"));
        } finally {
          closeQuietly(subFd);
        }
        rmdirSync(procPath(dFd, "sub"));
        renameSync2(resolve2(base, "d"), resolve2(base, "moved"));
        symlinkSync(outside, resolve2(base, "d"));
        if (readFileSync(procPath(dFd, "f"), "utf8") !== "probe") throw new Error("held fd did not survive parent swap");
        let rejectedComponent = false;
        try {
          closeQuietly(openSync(procPath(anchorFd, "d"), DIR_FLAGS));
        } catch {
          rejectedComponent = true;
        }
        if (!rejectedComponent) throw new Error("symlinked component was not rejected");
        symlinkSync(resolve2(outside, "canary"), procPath(dFd, "link"));
        let rejectedLeaf = false;
        try {
          closeQuietly(openSync(procPath(dFd, "link"), O_RDONLY | O_NOFOLLOW));
        } catch {
          rejectedLeaf = true;
        }
        if (!rejectedLeaf) throw new Error("symlinked leaf was not rejected");
      } finally {
        closeQuietly(dFd);
      }
    } finally {
      closeQuietly(anchorFd);
    }
    return "fd-relative";
  } catch {
    return "unsupported";
  } finally {
    if (base) try {
      rmSync(base, { recursive: true, force: true });
    } catch {
    }
  }
}
function safeFsMode() {
  if (testHooksEnabled()) {
    const forced = process.env.OPEN_HARNESS_SAFE_FS_MODE;
    if (forced === "path") return "path-fallback";
    if (forced === "unsupported") return "unsupported";
  }
  if (process.platform !== "linux") return "path-fallback";
  return probeResult ??= probe();
}
function requireMode() {
  const mode = safeFsMode();
  if (mode === "unsupported") throw new SafeFsError("unsupported", "Safe workspace file access is unavailable on this host.");
  return mode;
}
function openComponent(parentFd, name) {
  try {
    return openSync(procPath(parentFd, name), DIR_FLAGS);
  } catch (error) {
    const code = error?.code;
    if (code === "ELOOP" || code === "ENOTDIR") {
      const st = lstatSync(procPath(parentFd, name), { throwIfNoEntry: false });
      if (st?.isSymbolicLink()) throw new SafeFsError("symlink", "Refusing to traverse a symbolic link in the path.");
    }
    throw error;
  }
}
function openChain(anchor, dirParts, fds) {
  let fd = openSync(anchor, DIR_FLAGS);
  fds.push(fd);
  runHook("afterComponentOpen");
  for (const part of dirParts) {
    fd = openComponent(fd, part);
    fds.push(fd);
    runHook("afterComponentOpen", part);
  }
  return fd;
}
function withParent(anchor, rel, fn) {
  const parts = components(rel);
  if (parts.length === 0) throw new SafeFsError("invalid-path", "Operation requires a target name.");
  const fds = [];
  try {
    const parentFd = openChain(anchor, parts.slice(0, -1), fds);
    const leaf = parts[parts.length - 1];
    runHook("beforeTerminalOp", leaf);
    return fn(parentFd, leaf);
  } finally {
    for (const fd of fds) closeQuietly(fd);
  }
}
function readFd(anchor, rel, opts) {
  return withParent(anchor, rel, (parentFd, leaf) => {
    const fd = openSync(procPath(parentFd, leaf), O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) throw new SafeFsError("not-regular", "Not a regular file.");
      if (st.size > opts.maxBytes) throw new SafeFsError("too-large", `File exceeds the ${opts.maxBytes}-byte limit.`);
      const buf = Buffer.allocUnsafe(st.size);
      let off = 0;
      while (off < st.size) {
        const n = readSync(fd, buf, off, st.size - off, off);
        if (n <= 0) break;
        off += n;
      }
      const data = off === st.size ? buf : buf.subarray(0, off);
      return opts.encoding ? data.toString(opts.encoding) : data;
    } finally {
      closeQuietly(fd);
    }
  });
}
function listFd(anchor, rel, max) {
  const parts = components(rel);
  const fds = [];
  try {
    const dirFd = openChain(anchor, parts, fds);
    const names = readdirSync(`/proc/self/fd/${dirFd}`);
    const out = [];
    for (const name of names) {
      if (out.length >= max) break;
      runHook("betweenReaddirAndLstat", name);
      const st = lstatSync(procPath(dirFd, name), { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      out.push({ name, size: st.size, mtimeMs: st.mtimeMs, isDirectory: st.isDirectory() });
    }
    return out;
  } finally {
    for (const fd of fds) closeQuietly(fd);
  }
}
function mkdirFd(anchor, rel) {
  withParent(anchor, rel, (parentFd, leaf) => mkdirSync4(procPath(parentFd, leaf), { mode: 448 }));
}
function statFd(anchor, rel) {
  return withParent(anchor, rel, (parentFd, leaf) => {
    const st = lstatSync(procPath(parentFd, leaf), { throwIfNoEntry: false });
    if (!st) return null;
    return { name: leaf, size: st.size, mtimeMs: st.mtimeMs, isDirectory: st.isDirectory(), isFile: st.isFile(), isSymbolicLink: st.isSymbolicLink() };
  });
}
function renameFd(stagingDir, name, anchor, rel) {
  if (components(name).length !== 1) throw new SafeFsError("invalid-path", "Staging name must be a single path component.");
  const parts = components(rel);
  if (parts.length === 0) throw new SafeFsError("invalid-path", "Rename requires a destination name.");
  const fds = [];
  try {
    const stagingFd = openSync(stagingDir, DIR_FLAGS);
    fds.push(stagingFd);
    const destParentFd = openChain(anchor, parts.slice(0, -1), fds);
    const leaf = parts[parts.length - 1];
    runHook("beforeRenameCommit", leaf);
    renameSync2(procPath(stagingFd, name), procPath(destParentFd, leaf));
  } finally {
    for (const fd of fds) closeQuietly(fd);
  }
}
function containedPath(anchor, rel) {
  const base = resolve2(anchor), target = resolve2(base, components(rel).join("/") || ".");
  if (target !== base && !target.startsWith(base + sep)) throw new SafeFsError("invalid-path", "Path escaped the workspace.");
  return target;
}
function readFallback(anchor, rel, opts) {
  const target = containedPath(anchor, rel), st = statSync(target);
  if (!st.isFile()) throw new SafeFsError("not-regular", "Not a regular file.");
  if (st.size > opts.maxBytes) throw new SafeFsError("too-large", `File exceeds the ${opts.maxBytes}-byte limit.`);
  const data = readFileSync(target);
  return opts.encoding ? data.toString(opts.encoding) : data;
}
function listFallback(anchor, rel, max) {
  const dir = containedPath(anchor, rel), out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (out.length >= max) break;
    if (entry.isSymbolicLink()) continue;
    const st = lstatSync(resolve2(dir, entry.name), { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink()) continue;
    out.push({ name: entry.name, size: st.size, mtimeMs: st.mtimeMs, isDirectory: st.isDirectory() });
  }
  return out;
}
function statFallback(anchor, rel) {
  const target = containedPath(anchor, rel), st = lstatSync(target, { throwIfNoEntry: false });
  if (!st) return null;
  return { name: basename(target), size: st.size, mtimeMs: st.mtimeMs, isDirectory: st.isDirectory(), isFile: st.isFile(), isSymbolicLink: st.isSymbolicLink() };
}
function renameFallback(stagingDir, name, anchor, rel) {
  if (components(name).length !== 1) throw new SafeFsError("invalid-path", "Staging name must be a single path component.");
  renameSync2(resolve2(stagingDir, name), containedPath(anchor, rel));
}
function readInside(anchor, rel, opts) {
  assertTrustedAnchor(anchor);
  const mode = requireMode();
  try {
    return mode === "fd-relative" ? readFd(anchor, rel, opts) : readFallback(anchor, rel, opts);
  } catch (error) {
    throw remap(error);
  }
}
function listInside(anchor, rel, opts) {
  assertTrustedAnchor(anchor);
  const mode = requireMode();
  try {
    return mode === "fd-relative" ? listFd(anchor, rel, opts.max) : listFallback(anchor, rel, opts.max);
  } catch (error) {
    throw remap(error);
  }
}
function mkdirInside(anchor, rel) {
  assertTrustedAnchor(anchor);
  const mode = requireMode();
  try {
    if (mode === "fd-relative") mkdirFd(anchor, rel);
    else mkdirSync4(containedPath(anchor, rel), { mode: 448 });
  } catch (error) {
    throw remap(error);
  }
}
function statInside(anchor, rel) {
  assertTrustedAnchor(anchor);
  const mode = requireMode();
  try {
    return mode === "fd-relative" ? statFd(anchor, rel) : statFallback(anchor, rel);
  } catch (error) {
    throw remap(error);
  }
}
function renameIntoInside(stagingDir, name, anchor, rel) {
  assertTrustedAnchor(stagingDir);
  assertTrustedAnchor(anchor);
  const mode = requireMode();
  try {
    if (mode === "fd-relative") renameFd(stagingDir, name, anchor, rel);
    else renameFallback(stagingDir, name, anchor, rel);
  } catch (error) {
    throw remap(error);
  }
}

// runtime/transfer-files.ts
var allowedRoots = ["private", "profile/MEMORY.md", "profile/USER.md", "profile/skills"];
function digest(data) {
  return createHash2("sha256").update(data).digest("hex");
}
var MAX_TRANSFER_BYTES = 2e7;
function exportAgentFiles(stateRoot2, agentId) {
  const agentRoot = resolve3(stateRoot2, "agents", agentId), files = [];
  let total = 0, entries = 0;
  const visit = (rel, depth) => {
    try {
      const stat = statInside(agentRoot, rel);
      if (!stat || stat.isSymbolicLink) return;
      if (++entries > 1e5) throw new Error("Managed agent data has too many entries to transfer.");
      if (stat.isDirectory) {
        if (depth > 32) throw new Error("Managed agent data exceeds the transfer depth limit of 32.");
        const children = listInside(agentRoot, rel, { max: 10001 });
        if (children.length > 1e4) throw new Error("Managed agent directory exceeds the transfer limit of 10000 entries.");
        for (const child of children) visit(`${rel}/${child.name}`, depth + 1);
        return;
      }
      if (!stat.isFile) return;
      const data = readInside(agentRoot, rel, { maxBytes: MAX_TRANSFER_BYTES - total });
      total += data.length;
      files.push({ path: rel, data: data.toString("base64"), checksum: digest(data) });
    } catch (error) {
      if (error instanceof SafeFsError) {
        if (error.code === "not-found" || error.code === "symlink" || error.code === "not-regular") return;
        if (error.code === "too-large") throw new Error("Managed agent data exceeds the 20 MB transfer limit. Move large project files through an explicitly shared folder.");
      }
      throw error;
    }
  };
  for (const path2 of allowedRoots) visit(path2, 0);
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, checksum: digest(files.map((file) => `${file.path}:${file.checksum}`).join("\n")) };
}
function insideRoot(root, target, paths = path) {
  const rel = paths.relative(root, target);
  return rel === "" || rel !== ".." && !rel.startsWith(".." + paths.sep) && !paths.isAbsolute(rel);
}
function importAgentFiles(stateRoot2, agentId, bundle) {
  const agentRoot = resolve3(stateRoot2, "agents", agentId);
  let total = 0;
  const validated = bundle.files.map((file) => {
    const clean = normalize(file.path).replaceAll("\\", "/");
    if (clean.startsWith("../") || !allowedRoots.some((root) => clean === root || clean.startsWith(root + "/"))) throw new Error("Transfer contains an invalid managed path.");
    const target = resolve3(agentRoot, clean);
    if (!insideRoot(agentRoot, target)) throw new Error("Transfer path escaped the agent workspace.");
    const data = Buffer.from(file.data, "base64");
    total += data.length;
    if (total > 1e8 || digest(data) !== file.checksum) throw new Error("Transfer checksum validation failed.");
    return { target, data };
  });
  const checksum = digest([...bundle.files].sort((a, b) => a.path.localeCompare(b.path)).map((file) => `${file.path}:${file.checksum}`).join("\n"));
  if (checksum !== bundle.checksum) throw new Error("Transfer bundle checksum validation failed.");
  const staging = mkdtempSync2(join4(stateRoot2, ".transfer-"));
  let committed = 0;
  try {
    for (const [index, file] of validated.entries()) writeFileSync4(join4(staging, String(index)), file.data, { mode: 384 });
    mkdirSync5(dirname(agentRoot), { recursive: true });
    const anchor = lstatSync2(agentRoot, { throwIfNoEntry: false });
    if (anchor?.isSymbolicLink()) throw new Error("Transfer target contains a symbolic link.");
    if (anchor && !anchor.isDirectory()) throw new Error("Transfer target contains a non-directory.");
    if (!anchor) mkdirSync5(agentRoot);
    const ensureDirectory = (rel) => {
      let stat = statInside(agentRoot, rel);
      if (!stat) {
        try {
          mkdirInside(agentRoot, rel);
        } catch (error) {
          if (!(error instanceof SafeFsError) || error.code !== "conflict") throw error;
        }
        stat = statInside(agentRoot, rel);
      }
      if (stat?.isSymbolicLink) throw new Error("Transfer target contains a symbolic link.");
      if (!stat?.isDirectory) throw new Error("Transfer target contains a non-directory.");
    };
    for (const [index, file] of validated.entries()) {
      const rel = relative(agentRoot, file.target).replaceAll("\\", "/");
      const parts = rel.split("/");
      let parent = "";
      for (const part of parts.slice(0, -1)) {
        parent = parent ? `${parent}/${part}` : part;
        ensureDirectory(parent);
      }
      const leaf = statInside(agentRoot, rel);
      if (leaf?.isSymbolicLink) throw new Error("Transfer target contains a symbolic link.");
      if (leaf?.isDirectory) throw new Error("Transfer target contains a non-directory.");
      renameIntoInside(staging, String(index), agentRoot, rel);
      committed++;
    }
    return { checksum, files: bundle.files.length };
  } catch (error) {
    if (error instanceof SafeFsError) {
      if (error.code === "symlink") error.message = "Transfer target contains a symbolic link.";
      else if (error.code === "invalid-path" || error.code === "not-regular") error.message = "Transfer target contains a non-directory.";
    }
    if (error instanceof Error) error.message += ` (${committed} of ${validated.length} files committed)`;
    throw error;
  } finally {
    rmSync2(staging, { recursive: true, force: true });
  }
}

// runtime/secrets.ts
import { chmodSync as chmodSync2, existsSync as existsSync2, mkdirSync as mkdirSync6, readFileSync as readFileSync2, unlinkSync as unlinkSync2, writeFileSync as writeFileSync5 } from "node:fs";
import { dirname as dirname2 } from "node:path";
import { spawnSync as spawnSync4 } from "node:child_process";
import { createHash as createHash3 } from "node:crypto";
var service = "dev.openharness.secrets";
function command2(name, args2, input) {
  return spawnSync4(name, args2, { input, encoding: "utf8", timeout: 8e3, windowsHide: true, maxBuffer: 2e6 });
}
var account = (path2) => `open-harness-${createHash3("sha256").update(path2).digest("hex").slice(0, 16)}`;
var DISABLED = { state: "unavailable", backend: "OS vault", reason: "OPEN_HARNESS_DISABLE_OS_VAULT=1 is set." };
function loadVault(path2) {
  if (process.env.OPEN_HARNESS_DISABLE_OS_VAULT === "1") return DISABLED;
  try {
    if (process.platform === "darwin") {
      const backend = "macOS Keychain";
      const result = command2("security", ["find-generic-password", "-s", service, "-a", account(path2), "-w"]);
      if (result.status === 0) return { state: "ok", value: result.stdout.trim(), backend };
      if (result.status === 44) return { state: "empty", backend };
      return { state: "unavailable", backend, reason: result.error ? result.error.message : (result.stderr || "").trim() || `security exited ${result.status}.` };
    }
    if (process.platform === "linux") {
      const backend = "system password vault";
      if (!process.env.DBUS_SESSION_BUS_ADDRESS) return { state: "unavailable", backend, reason: "No D-Bus session is available, so the password vault cannot be reached." };
      const result = command2("secret-tool", ["lookup", "application", service, "workspace", account(path2)]);
      if (result.status === 0) return result.stdout.trim() ? { state: "ok", value: result.stdout.trim(), backend } : { state: "empty", backend };
      if (result.status === 1 && !(result.stderr || "").trim()) return { state: "empty", backend };
      return { state: "unavailable", backend, reason: result.error ? result.error.message : (result.stderr || "").trim() || `secret-tool exited ${result.status}.` };
    }
    if (process.platform === "win32") {
      const backend = "Windows account vault";
      const target = `${process.env.APPDATA || dirname2(process.execPath)}\\Open Harness\\${account(path2)}.dpapi`;
      const script = "$p=$args[0];if(-not (Test-Path -LiteralPath $p)){exit 44};$b=[IO.File]::ReadAllBytes($p);$d=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[Console]::Out.Write([Text.Encoding]::UTF8.GetString($d))";
      const result = command2("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script, target]);
      if (result.status === 0 && result.stdout) return { state: "ok", value: result.stdout, backend };
      if (result.status === 44) return { state: "empty", backend };
      return { state: "unavailable", backend, reason: result.error ? result.error.message : (result.stderr || "").trim() || `PowerShell exited ${result.status}.` };
    }
    return { state: "empty", backend: "OS vault" };
  } catch (error) {
    return { state: "unavailable", backend: "OS vault", reason: error instanceof Error ? error.message : "The OS vault could not be read." };
  }
}
function saveVault(path2, value) {
  if (process.env.OPEN_HARNESS_DISABLE_OS_VAULT === "1") return null;
  try {
    if (process.platform === "darwin") return command2("security", ["add-generic-password", "-U", "-s", service, "-a", account(path2), "-w", value]).status === 0 ? "macOS Keychain" : null;
    if (process.platform === "linux" && process.env.DBUS_SESSION_BUS_ADDRESS) return command2("secret-tool", ["store", "--label=Open Harness credentials", "application", service, "workspace", account(path2)], value).status === 0 ? "system password vault" : null;
    if (process.platform === "win32") {
      const target = `${process.env.APPDATA || dirname2(process.execPath)}\\Open Harness\\${account(path2)}.dpapi`;
      const script = "$p=$args[0];$v=[Console]::In.ReadToEnd();$d=Split-Path -Parent $p;New-Item -ItemType Directory -Force -Path $d|Out-Null;$b=[Text.Encoding]::UTF8.GetBytes($v);$e=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser);[IO.File]::WriteAllBytes($p,$e)";
      return command2("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script, target], value).status === 0 ? "Windows account vault" : null;
    }
  } catch {
  }
  return null;
}
var SecretsUnavailableError = class extends Error {
};
var SecretStore = class {
  constructor(path2) {
    this.path = path2;
    this.backend = "restricted local file";
    mkdirSync6(dirname2(path2), { recursive: true });
    this.markerPath = `${path2.replace(/\.json$/, "")}.backend`;
    const recorded = existsSync2(this.markerPath) ? readFileSync2(this.markerPath, "utf8").trim() : "";
    const vaulted = loadVault(path2);
    const onDisk = existsSync2(path2);
    if (vaulted.state === "ok") {
      this.values = this.parse(vaulted.value, vaulted.backend);
      this.backend = vaulted.backend;
    } else if (onDisk) {
      this.values = this.parse(readFileSync2(path2, "utf8"), path2);
      this.backend = "restricted local file";
    } else if (recorded.startsWith("vault")) {
      const detail = vaulted.state === "unavailable" ? vaulted.reason : "The vault reports no stored credentials.";
      throw new SecretsUnavailableError(
        `Open Harness stored its credentials in the ${recorded.slice(6) || vaulted.backend} and cannot read them now. ${detail}
Start Open Harness from an unlocked desktop session, or set OPEN_HARNESS_DISABLE_OS_VAULT=1 and re-enter the keys.
Nothing was changed. Delete ${this.markerPath} to start over with an empty credential store.`
      );
    } else this.values = {};
    if (!this.values.controlToken) {
      this.values.controlToken = crypto.randomUUID() + crypto.randomUUID();
      this.save();
    } else this.record();
    if (existsSync2(path2)) chmodSync2(path2, 384);
  }
  get token() {
    return this.values.controlToken;
  }
  set(name, value) {
    if (!/^[A-Z][A-Z0-9_]{1,80}$/.test(name)) throw new Error("Invalid secret name.");
    this.values[name] = value;
    this.save();
  }
  has(name) {
    return Boolean(this.values[name]);
  }
  names() {
    return Object.keys(this.values).filter((key) => key !== "controlToken");
  }
  environment() {
    return Object.fromEntries(Object.entries(this.values).filter(([key]) => key !== "controlToken"));
  }
  // save() reserializes the whole map, which still holds controlToken, so the vault blob
  // rewrites correctly and the dashboard token survives. The guard is defence in depth:
  // this is the one method that could otherwise brick it.
  delete(name) {
    if (name === "controlToken" || !(name in this.values)) return false;
    delete this.values[name];
    this.save();
    return true;
  }
  // Unreadable stored credentials are not the same as none: replacing them with a fresh
  // map is the one thing that cannot be undone, so say so and change nothing.
  parse(raw, source) {
    if (!raw.trim()) return {};
    let value;
    try {
      value = JSON.parse(raw);
    } catch {
      throw new SecretsUnavailableError(`The stored Open Harness credentials in ${source} are not readable JSON. Nothing was changed. Move that entry aside to start over with an empty credential store.`);
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new SecretsUnavailableError(`The stored Open Harness credentials in ${source} are not in the expected format. Nothing was changed. Move that entry aside to start over with an empty credential store.`);
    return value;
  }
  record() {
    try {
      writeFileSync5(this.markerPath, this.backend === "restricted local file" ? "file" : `vault:${this.backend}`, { mode: 384 });
    } catch {
    }
  }
  save() {
    const serialized = JSON.stringify(this.values);
    const backend = saveVault(this.path, serialized);
    if (backend) {
      const confirmed = loadVault(this.path);
      if (confirmed.state === "ok" && confirmed.value.trim() === serialized) {
        this.backend = backend;
        this.record();
        if (existsSync2(this.path)) unlinkSync2(this.path);
        return;
      }
    }
    this.backend = "restricted local file";
    writeFileSync5(this.path, JSON.stringify(this.values, null, 2), { mode: 384 });
    chmodSync2(this.path, 384);
    this.record();
  }
};

// lib/runner-crypto.ts
function bytes(value) {
  const binary = atob(value), output2 = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) output2[index] = binary.charCodeAt(index);
  return output2;
}
async function generateRunnerKeyPair() {
  const pair2 = await crypto.subtle.generateKey({ name: "RSA-OAEP", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["encrypt", "decrypt"]);
  return { publicKey: JSON.stringify(await crypto.subtle.exportKey("jwk", pair2.publicKey)), privateKey: JSON.stringify(await crypto.subtle.exportKey("jwk", pair2.privateKey)) };
}
async function decryptRunnerSecret(privateKey, payload) {
  if (payload.version !== 1) throw new Error("Unsupported encrypted credential version.");
  const rsa = await crypto.subtle.importKey("jwk", JSON.parse(privateKey), { name: "RSA-OAEP", hash: "SHA-256" }, false, ["decrypt"]);
  const rawKey = await crypto.subtle.decrypt({ name: "RSA-OAEP" }, rsa, bytes(payload.key));
  const aes = await crypto.subtle.importKey("raw", rawKey, { name: "AES-GCM" }, false, ["decrypt"]);
  const clear = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes(payload.iv) }, aes, bytes(payload.data));
  return new TextDecoder().decode(clear);
}

// runtime/computer-validation.ts
import { accessSync, constants as constants2, statSync as statSync2 } from "node:fs";
function validateComputerTarget(profile, capabilities2, requiredSecrets = [], hasSecret = () => true) {
  const issues = [];
  if (profile.computer.access === "private" && !capabilities2.container) issues.push("Container execution is unavailable. Install and start Docker, then retry the transfer.");
  if (profile.computer.access === "direct" && !capabilities2.direct) issues.push(capabilities2.detail || "The Hermes host runtime is unavailable. Finish direct-access setup, then retry the transfer.");
  if (profile.computer.desktop === "existing" && !capabilities2.desktop) issues.push("The existing desktop is unavailable. Sign in to a graphical session and grant the runner the requested desktop permissions.");
  if (profile.computer.desktop === "virtual" && !capabilities2.virtualDesktop) issues.push("A private virtual desktop requires a Linux runner with container support.");
  if (profile.computer.access === "folders") {
    for (const folder of profile.computer.folders) {
      try {
        if (!statSync2(folder.path).isDirectory()) throw new Error("not a directory");
        accessSync(folder.path, constants2.R_OK | (folder.mode === "write" ? constants2.W_OK : 0));
      } catch {
        issues.push(`${folder.path} is not an accessible ${folder.mode === "write" ? "read/write" : "read-only"} folder on this computer.`);
      }
    }
  }
  for (const name of [...new Set(requiredSecrets.filter(Boolean))]) if (!hasSecret(name)) issues.push(`Credential ${name} is missing on this computer. Add it in Agent settings, then retry the transfer.`);
  if (issues.length) throw new Error(issues.join(" "));
  return { ok: true };
}

// runtime/runner.ts
var args = /* @__PURE__ */ new Map();
for (let i = 2; i < process.argv.length; i++) if (process.argv[i].startsWith("--")) args.set(process.argv[i].slice(2), process.argv[i + 1]?.startsWith("--") ? "" : process.argv[++i] || "");
var stateRoot = resolve4(process.env.OPEN_HARNESS_RUNNER_STATE_DIR || join5(homedir(), ".open-harness-runner"));
var credentialPath = join5(stateRoot, "connection.json");
var spool = join5(stateRoot, "spool");
mkdirSync7(spool, { recursive: true });
var runnerSecrets;
try {
  runnerSecrets = new SecretStore(join5(stateRoot, "secrets.json"));
} catch (error) {
  console.error(error instanceof Error ? error.message : "The runner could not open its credential store.");
  process.exit(1);
}
var pythons = [process.env.HERMES_PYTHON, process.platform === "win32" ? "python" : "python3", "python"].filter(Boolean);
function exitCode(command3, args2, timeout) {
  return new Promise((resolve5) => {
    let done = false;
    const settle = (code) => {
      if (!done) {
        done = true;
        resolve5(code);
      }
    };
    const child = spawn5(command3, args2, { stdio: "ignore", timeout, killSignal: "SIGKILL" });
    child.on("error", () => settle(null));
    child.on("exit", (code) => settle(code));
  });
}
function output(command3, args2, timeout) {
  return new Promise((resolve5) => {
    let done = false, stdout = "";
    const settle = (status) => {
      if (!done) {
        done = true;
        resolve5({ status, stdout });
      }
    };
    const child = spawn5(command3, args2, { stdio: ["ignore", "pipe", "ignore"], timeout, killSignal: "SIGKILL" });
    child.stdout.on("data", (chunk) => stdout += chunk);
    child.on("error", () => settle(null));
    child.on("exit", (code) => settle(code));
  });
}
var allowDirect = process.env.OPEN_HARNESS_ALLOW_DIRECT === "1";
function checkDirect(access) {
  if (access === "direct" && !allowDirect) throw new Error("Direct computer access is disabled on this runner. Start it with OPEN_HARNESS_ALLOW_DIRECT=1 to opt in.");
}
async function probeCapabilities() {
  const [container, python] = await Promise.all([
    // An image built before a fix must not advertise container capability; the coordinator
    // would dispatch to it and every run would die at gateway startup.
    process.env.OPEN_HARNESS_MOCK === "1" ? true : output("docker", ["image", "inspect", "-f", `{{index .Config.Labels "${RUNTIME_LABEL}"}}`, HERMES_IMAGE], 5e3).then((result) => classifyContract(result) === "current"),
    Promise.all(pythons.map(async (name) => await exitCode(name, ["-c", "import hermes_cli, open_harness_policy"], 8e3) === 0)).then((found) => found.some(Boolean))
  ]);
  return { container, direct: allowDirect && python, desktop: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.platform === "darwin" || process.platform === "win32"), virtualDesktop: process.platform === "linux" && container, detail: !allowDirect ? "Direct access requires the local opt-in OPEN_HARNESS_ALLOW_DIRECT=1." : python ? "Hermes host runtime is installed." : "Install the Hermes host runtime to enable direct access." };
}
var known = null;
var probing = null;
function capabilities() {
  return probing ??= probeCapabilities().then((value) => known = value).finally(() => {
    probing = null;
  });
}
async function pair() {
  const coordinator = String(args.get("coordinator") || "").replace(/\/$/, ""), code = String(args.get("pairing-code") || "");
  if (!coordinator || !code) throw new Error("Use --coordinator URL and --pairing-code CODE, or keep an existing runner connection.");
  const target = new URL(coordinator), loopback = ["localhost", "127.0.0.1", "::1"].includes(target.hostname);
  if (target.protocol !== "https:" && !(target.protocol === "http:" && loopback)) throw new Error("Remote coordinators must use HTTPS. Plain HTTP is accepted only for a coordinator on this computer.");
  const encryption = await generateRunnerKeyPair();
  const response = await fetch(`${coordinator}/v1/runner/pair`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ code, name: hostname(), platform: platform2(), arch: arch(), capabilities: await capabilities(), encryptionPublicKey: encryption.publicKey }) });
  const value = await response.json();
  if (!response.ok) throw new Error(value.error || "Pairing failed.");
  const saved = { coordinator, machineId: value.machineId, token: value.token, encryptionPublicKey: encryption.publicKey, encryptionPrivateKey: encryption.privateKey };
  writeFileSync6(credentialPath, JSON.stringify(saved, null, 2), { mode: 384 });
  chmodSync3(credentialPath, 384);
  return saved;
}
var credentials = args.has("pairing-code") ? await pair() : existsSync3(credentialPath) ? JSON.parse(readFileSync3(credentialPath, "utf8")) : await pair();
if (!credentials.encryptionPrivateKey || !credentials.encryptionPublicKey) {
  const encryption = await generateRunnerKeyPair();
  credentials = { ...credentials, encryptionPublicKey: encryption.publicKey, encryptionPrivateKey: encryption.privateKey };
  writeFileSync6(credentialPath, JSON.stringify(credentials, null, 2), { mode: 384 });
  chmodSync3(credentialPath, 384);
}
var savedTarget = new URL(credentials.coordinator);
var savedLoopback = ["localhost", "127.0.0.1", "::1"].includes(savedTarget.hostname);
if (savedTarget.protocol !== "https:" && !(savedTarget.protocol === "http:" && savedLoopback)) throw new Error("The saved remote coordinator URL is not HTTPS. Pair this runner again using a secure URL.");
if (args.has("once")) {
  console.log(`Paired ${credentials.machineId}.`);
  process.exit(0);
}
var headers = { Authorization: `Bearer ${credentials.token}`, "X-Open-Harness-Machine": credentials.machineId, "Content-Type": "application/json" };
var PermanentDeliveryError = class extends Error {
};
var permanentStatus = (status) => status >= 400 && status < 500 && ![401, 403, 408, 429].includes(status);
async function request(path2, init = {}, retry = false) {
  for (; ; ) {
    try {
      const response = await fetch(credentials.coordinator + path2, { ...init, headers: { ...headers, ...init.headers } });
      const value = await response.json().catch((error) => {
        if (response.ok) throw error;
        return {};
      });
      if (!response.ok) {
        const message = value.error || `Coordinator returned HTTP ${response.status}.`;
        throw permanentStatus(response.status) ? new PermanentDeliveryError(message) : new Error(message);
      }
      return value;
    } catch (error) {
      if (!retry || error instanceof PermanentDeliveryError) throw error;
      await new Promise((resolve5) => setTimeout(resolve5, 2e3));
    }
  }
}
var busyAgents = /* @__PURE__ */ new Set();
var active = /* @__PURE__ */ new Map();
var admittedCommands = /* @__PURE__ */ new Set();
async function deliver(record) {
  const file = join5(spool, `${record.id}.json`);
  if (!existsSync3(file)) writeFileSync6(file, JSON.stringify(record), { mode: 384 });
  try {
    await request(record.path, { method: "POST", body: JSON.stringify(record.body) }, true);
  } catch (error) {
    if (error instanceof PermanentDeliveryError && existsSync3(file)) unlinkSync3(file);
    throw error;
  }
  if (existsSync3(file)) unlinkSync3(file);
}
async function flushSpool() {
  for (const name of readdirSync2(spool).filter((name2) => name2.endsWith(".json"))) {
    let record;
    try {
      record = JSON.parse(readFileSync3(join5(spool, name), "utf8"));
      await deliver(record);
    } catch (error) {
      if (record && error instanceof PermanentDeliveryError && record.path.endsWith("/complete") && !record.body?.error) await deliver({ ...record, body: { error: `The coordinator rejected this result: ${error.message}` } }).catch(() => {
      });
    }
  }
}
async function emit(command3, event) {
  const eventId = crypto.randomUUID();
  try {
    await deliver({ id: eventId, path: `/v1/runner/commands/${command3.id}/events`, body: { eventId, runId: command3.payload.runId, event } });
  } catch (error) {
    if (!(error instanceof PermanentDeliveryError)) throw error;
    console.error(`Coordinator rejected an event for ${command3.id}: ${error.message}`);
  }
}
async function finish(command3, result, error) {
  try {
    await finishOnce(command3, result, error);
  } catch (failure) {
    if (!(failure instanceof PermanentDeliveryError) || !error) throw failure;
    console.error(`Coordinator rejected the failure report for ${command3.id}: ${failure.message}`);
  }
}
async function finishOnce(command3, result, error) {
  await deliver({ id: `complete-${command3.id}`, path: `/v1/runner/commands/${command3.id}/complete`, body: error ? { error: error instanceof Error ? error.message : String(error) } : { result } });
}
async function openDispatchedSecrets(sealed) {
  if (!sealed) return {};
  const opened = await Promise.all(Object.entries(sealed).map(async ([name, payload]) => [name, await decryptRunnerSecret(credentials.encryptionPrivateKey, payload)]));
  return Object.fromEntries(opened);
}
async function run(command3) {
  const payload = command3.payload;
  const profile = payload.snapshot, direct = profile.computer.access === "direct";
  try {
    checkDirect(profile.computer.access);
    const agentRoot = join5(stateRoot, "agents", profile.id), shared = join5(stateRoot, "shared");
    mkdirSync7(shared, { recursive: true });
    const needed = [profile.effectiveModel.credentialRef, ...profile.connectors.filter((item) => item.enabled).map((item) => item.secretRef)].filter(Boolean);
    const availableSecrets = { ...runnerSecrets.environment(), ...process.env };
    const localSecrets = Object.fromEntries(needed.filter((name) => availableSecrets[name]).map((name) => [name, availableSecrets[name]]));
    const dispatched = await openDispatchedSecrets(payload.encryptedSecrets);
    const ephemeralSecrets = { environment: () => ({ ...localSecrets, ...dispatched }) };
    const coordinatorForContainer = credentials.coordinator.replace("://localhost", "://host.docker.internal").replace("://127.0.0.1", "://host.docker.internal");
    prepareProfile(stateRoot, profile, profile.effectiveModel, ephemeralSecrets, payload.coordinationToken, payload.runId, direct ? { cwd: shared, coordinationCommand: join5(import.meta.dirname, "hermes", "coordination.mjs"), controlUrl: credentials.coordinator } : { controlUrl: coordinatorForContainer });
    const gateway = direct ? new HermesGateway(`native-${profile.id}`, profile.allowedTools, { cwd: shared, entry: join5(import.meta.dirname, "hermes", "managed_entry.py"), env: { ...process.env, HERMES_HOME: join5(agentRoot, "profile"), HERMES_TUI: "1", HERMES_GATEWAY_SESSION: "1", PYTHONUNBUFFERED: "1", OPEN_HARNESS_POLICY_PATH: join5(agentRoot, "managed", "policy.json") } }) : new HermesGateway(ensureContainer(profile.id, stateRoot, profile.computer, command3.payload.teamIds || [], () => busyAgents.has(profile.id)), profile.allowedTools);
    busyAgents.add(profile.id);
    gateway.on("event", (event) => void emit(command3, event));
    await gateway.start();
    const session = await gateway.request("session.create", { cwd: direct ? shared : "/workspace/shared", profile: "default" });
    const sessionId = String(session?.session_id || session?.id || "");
    if (!sessionId) throw new Error("Hermes did not return a session ID.");
    active.set(payload.runId, { gateway, sessionId, commandId: command3.id });
    const result = await gateway.submitPrompt(sessionId, payload.prompt);
    active.delete(payload.runId);
    await finish(command3, result);
  } catch (error) {
    active.delete(payload.runId);
    await finish(command3, void 0, error);
  } finally {
    busyAgents.delete(profile.id);
  }
}
async function control(command3) {
  try {
    if (command3.kind === "store-secret") {
      const name = String(command3.payload.name || ""), value = await decryptRunnerSecret(credentials.encryptionPrivateKey, command3.payload.encrypted);
      runnerSecrets.set(name, value);
      await finish(command3, { stored: true, name, backend: runnerSecrets.backend });
      return;
    }
    if (command3.kind === "export-agent") {
      await finish(command3, exportAgentFiles(stateRoot, command3.agentId));
      return;
    }
    if (command3.kind === "import-agent") {
      const profile = command3.payload.profile;
      if (profile) checkDirect(profile.computer.access);
      if (profile) validateComputerTarget(profile, await capabilities(), Array.isArray(command3.payload.requiredSecrets) ? command3.payload.requiredSecrets.map(String) : [], (name) => runnerSecrets.has(name) || Boolean(process.env[name]));
      const bundle = command3.payload.bundle;
      if (!bundle) throw new Error("This transfer arrived without its file bundle. Start the move again from Agent settings.");
      if (profile?.computer.desktop !== "none" && profile) {
        const check = { action: "computer", desktop: profile.computer.desktop };
        const result = profile.computer.desktop === "existing" ? nativeRuntimeProbe(join5(stateRoot, "agents", profile.id, "profile"), check) : await runtimeProbe(ensureContainer(profile.id, stateRoot, profile.computer, command3.payload.teamIds || [], () => busyAgents.has(profile.id)), check);
        if (!result.ok) throw new Error(String(result.message || "Desktop control is not ready on the destination computer."));
      }
      const imported = importAgentFiles(stateRoot, command3.agentId, bundle);
      await finish(command3, { ...imported, validated: true });
      return;
    }
    if (command3.kind.startsWith("probe-")) {
      const profile = command3.payload.profile, direct = profile.computer.access === "direct", shared = join5(stateRoot, "shared"), agentRoot = join5(stateRoot, "agents", profile.id);
      mkdirSync7(shared, { recursive: true });
      if (command3.kind === "probe-sandbox" && direct) {
        await finish(command3, directSandbox("runner-attested"));
        return;
      }
      checkDirect(profile.computer.access);
      const availableSecrets = { ...runnerSecrets.environment(), ...process.env }, needed = [profile.effectiveModel.credentialRef, ...profile.connectors.filter((item) => item.enabled).map((item) => item.secretRef)].filter(Boolean), localSecrets = Object.fromEntries(needed.filter((name) => availableSecrets[name]).map((name) => [name, availableSecrets[name]])), dispatched = await openDispatchedSecrets(command3.payload.encryptedSecrets), secretSource = { environment: () => ({ ...localSecrets, ...dispatched }) };
      prepareProfile(stateRoot, profile, profile.effectiveModel, secretSource, command3.payload.coordinationToken || "", `probe-${command3.id}`, direct ? { cwd: shared, coordinationCommand: join5(import.meta.dirname, "hermes", "coordination.mjs"), controlUrl: credentials.coordinator } : {});
      if (command3.kind === "probe-sandbox") {
        await finish(command3, await sandboxSelftest(ensureContainer(profile.id, stateRoot, profile.computer, command3.payload.teamIds || [], () => busyAgents.has(profile.id)), { computer: profile.computer, teamIds: command3.payload.teamIds || [], stateRoot, agentId: profile.id }, "runner-attested"));
        return;
      }
      if (command3.kind === "probe-runtime") {
        const probeInput = { ...command3.payload.input || {} };
        if (probeInput.action === "computer") probeInput.desktop = profile.computer.desktop;
        if (probeInput.action === "connection" && !probeInput.apiKey) {
          const ref = String(probeInput.apiKeyRef || profile.effectiveModel.credentialRef || "");
          probeInput.apiKey = dispatched[ref] || localSecrets[ref] || "";
        }
        delete probeInput.apiKeyRef;
        if (probeInput.action === "mcp" && probeInput.env) {
          for (const name of Object.keys(probeInput.env)) if (!probeInput.env[name]) probeInput.env[name] = dispatched[name] || localSecrets[name] || "";
        }
        if (direct) {
          const result = spawnSync5(process.env.HERMES_PYTHON || "python3", [join5(import.meta.dirname, "hermes", "inspect_runtime.py")], { input: JSON.stringify(probeInput) + "\n", encoding: "utf8", env: { ...process.env, HERMES_HOME: join5(agentRoot, "profile") }, maxBuffer: 5e6, timeout: 25e3 });
          if (result.status || !result.stdout) throw new Error(result.stderr || "Native runtime probe failed.");
          await finish(command3, JSON.parse(result.stdout));
        } else await finish(command3, await runtimeProbe(ensureContainer(profile.id, stateRoot, profile.computer, command3.payload.teamIds || [], () => busyAgents.has(profile.id)), probeInput));
        return;
      }
      const gateway = direct ? new HermesGateway(`native-${profile.id}`, [], { cwd: shared, entry: join5(import.meta.dirname, "hermes", "managed_entry.py"), env: { ...process.env, HERMES_HOME: join5(agentRoot, "profile"), HERMES_TUI: "1", HERMES_GATEWAY_SESSION: "1", PYTHONUNBUFFERED: "1", OPEN_HARNESS_POLICY_PATH: join5(agentRoot, "managed", "policy.json") } }) : new HermesGateway(ensureContainer(profile.id, stateRoot, profile.computer, command3.payload.teamIds || [], () => busyAgents.has(profile.id)), []);
      if (command3.kind === "probe-tools") {
        const input = direct ? (() => {
          const result = spawnSync5(process.env.HERMES_PYTHON || "python3", [join5(import.meta.dirname, "hermes", "inspect_runtime.py")], { input: '{"action":"catalog"}\n', encoding: "utf8", env: { ...process.env, HERMES_HOME: join5(agentRoot, "profile") }, maxBuffer: 5e6, timeout: 25e3 });
          if (result.status || !result.stdout) throw new Error(result.stderr || "Tool discovery failed.");
          return JSON.parse(result.stdout);
        })() : await runtimeProbe(ensureContainer(profile.id, stateRoot, profile.computer, command3.payload.teamIds || [], () => busyAgents.has(profile.id)), { action: "catalog" });
        await finish(command3, { source: "runtime", tools: [...(input.tools || []).filter((tool) => tool.group !== "cronjob").map(groupTool), ...COORDINATION_TOOLS] });
        return;
      }
      await gateway.start();
      try {
        await finish(command3, await discoverModels(gateway));
      } finally {
        await gateway.stop();
      }
      return;
    }
    const live = active.get(String(command3.payload.runId));
    if (!live) throw new Error("The requested run is no longer active on this runner.");
    if (command3.kind === "stop") {
      await live.gateway.request("session.interrupt", { session_id: live.sessionId }, 5e3).catch(() => {
      });
      await live.gateway.stop();
    }
    if (command3.kind === "steer") await live.gateway.request("session.steer", { session_id: live.sessionId, text: String(command3.payload.text || "") });
    if (command3.kind === "approval") await live.gateway.request("approval.respond", { session_id: live.sessionId, request_id: command3.payload.requestId, choice: command3.payload.decision, all: false });
    await finish(command3, { ok: true });
  } catch (error) {
    await finish(command3, void 0, error);
  }
}
console.log(`Open Harness runner ${credentials.machineId} connected to ${credentials.coordinator}`);
await flushSpool();
if (!known) void capabilities().catch(() => {
});
var lastHeartbeat = 0;
for (; ; ) {
  try {
    if (Date.now() - lastHeartbeat > 15e3) {
      void capabilities().catch(() => {
      });
      await request("/v1/runner/heartbeat", { method: "POST", body: JSON.stringify({ ...known ? { capabilities: known } : {}, encryptionPublicKey: credentials.encryptionPublicKey, activeCommandIds: [.../* @__PURE__ */ new Set([...admittedCommands, ...[...active.values()].map((item) => item.commandId)])] }) });
      lastHeartbeat = Date.now();
    }
    const result = await request("/v1/runner/commands");
    for (const command3 of result.commands) {
      if (admittedCommands.has(command3.id)) continue;
      admittedCommands.add(command3.id);
      void (command3.kind === "run" ? run(command3) : control(command3)).finally(() => admittedCommands.delete(command3.id));
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
  }
  await new Promise((resolve5) => setTimeout(resolve5, 1e3));
}
