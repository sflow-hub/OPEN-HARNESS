import { createRequire as __openHarnessCreateRequire } from 'node:module'; const require = __openHarnessCreateRequire(import.meta.url);

// runtime/runner.ts
import { existsSync as existsSync6, mkdirSync as mkdirSync7, readFileSync as readFileSync4, writeFileSync as writeFileSync7, chmodSync as chmodSync4, readdirSync as readdirSync2, unlinkSync as unlinkSync2 } from "node:fs";
import { homedir, hostname, platform as platform2, arch } from "node:os";
import { join as join7, resolve as resolve5 } from "node:path";
import { spawn as spawn6, spawnSync as spawnSync5 } from "node:child_process";

// runtime/hermes.ts
import { spawn as spawn2, spawnSync as spawnSync2 } from "node:child_process";
import { createInterface } from "node:readline";
import { EventEmitter } from "node:events";
import { createHash, randomUUID } from "node:crypto";
import { existsSync as existsSync2, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join as join2, resolve as resolve2 } from "node:path";

// runtime/readiness.ts
import { spawn, spawnSync } from "node:child_process";

// lib/hermes-pin.ts
var HERMES_RELEASE = "v2026.9.11";
var HERMES_IMAGE_TAG = HERMES_RELEASE.replace(/^v/, "");

// runtime/readiness.ts
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";

// lib/onboarding.ts
var SETUP_ACTIONS = ["start-container-engine", "prepare-runtime"];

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
var labels = { linux: "Linux", darwin: "macOS", win32: "Windows", unknown: "this operating system" };
function command(name, args2, timeout = 7e3) {
  return spawnSync(name, args2, { encoding: "utf8", timeout });
}
function commandAsync(name, args2, timeout = 7e3) {
  return new Promise((resolve6) => {
    let stdout = "", stderr = "", done = false;
    const finish2 = (status) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolve6({ status, stdout, stderr });
    };
    const child = spawn(name, args2, { env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", (chunk) => {
      stdout = (stdout + String(chunk)).slice(-16e3);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + String(chunk)).slice(-8e3);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish2(null);
    }, timeout);
    timer.unref();
    child.once("error", () => finish2(null));
    child.once("close", (code) => finish2(code));
  });
}
var readinessChecks = /* @__PURE__ */ new Map();
async function startDocker() {
  if (platform === "darwin") return commandAsync("open", ["-gja", "Docker"], 15e3);
  if (platform === "win32") return commandAsync("powershell.exe", ["-NoProfile", "-Command", 'Start-Process "$Env:ProgramFiles\\Docker\\Docker\\Docker Desktop.exe"'], 15e3);
  const context = (await commandAsync("docker", ["context", "show"])).stdout.trim();
  if (context.startsWith("desktop")) return commandAsync("systemctl", ["--user", "start", "docker-desktop.service"], 15e3);
  return commandAsync("systemctl", ["start", "--no-block", "docker.service"], 15e3);
}
var dockerUp = async () => (await commandAsync("docker", ["version", "--format", "{{.Server.Version}}"], 5e3)).status === 0;
async function waitForDocker(timeout = 12e4) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await dockerUp()) return;
    await new Promise((resolve6) => setTimeout(resolve6, 1e3));
  }
  throw new Error("Docker did not become ready. Open Docker Desktop, wait for it to finish starting, then try again.");
}
function runStreaming(name, args2, cwd, timeoutMs = 45 * 6e4) {
  return new Promise((resolve6, reject) => {
    const child = spawn(name, args2, { cwd, env: process.env, stdio: ["ignore", "pipe", "pipe"] });
    let error = "";
    child.stdout.resume();
    child.stderr.on("data", (chunk) => {
      error = (error + String(chunk)).slice(-8e3);
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${name} did not finish within ${Math.round(timeoutMs / 6e4)} minutes. Check that Docker has disk space and network access, then try again.`));
    }, timeoutMs);
    timer.unref();
    child.once("error", (failure) => {
      clearTimeout(timer);
      reject(failure);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve6();
      else reject(new Error(error.trim() || `${name} exited with code ${code ?? "unknown"}.`));
    });
  });
}
var realTasks = {
  async "start-container-engine"() {
    if ((await commandAsync("docker", ["--version"])).status !== 0) throw new Error(`Docker is not installed. Use the installation guide for ${labels[platform]}, then try again.`);
    if (await dockerUp()) return;
    const started = await startDocker();
    if (started.status !== 0) throw new Error((started.stderr || started.stdout || "").trim() || "Open Harness could not start Docker. Start it from your applications, then try again.");
    await waitForDocker();
  },
  async "prepare-runtime"() {
    await waitForDocker(1e4);
    const runtimeRoot = import.meta.dirname;
    const projectRoot = join(runtimeRoot, "..");
    const dockerfile = join(runtimeRoot, "hermes", "Dockerfile");
    if (!existsSync(dockerfile)) throw new Error("The bundled agent runtime files are missing. Reinstall Open Harness.");
    await runStreaming("docker", ["build", "-f", dockerfile, "-t", HERMES_IMAGE, projectRoot], projectRoot);
  }
};
var mockTasks = {
  "start-container-engine": () => new Promise((resolve6) => setTimeout(resolve6, 150)),
  "prepare-runtime": () => new Promise((resolve6) => setTimeout(resolve6, 150))
};
var RUNNING = {
  "start-container-engine": "Starting Docker. This can take a minute.",
  "prepare-runtime": "Setting up the agent runtime. The first time can take several minutes."
};
var SUCCEEDED = {
  "start-container-engine": "Docker is running.",
  "prepare-runtime": "The agent runtime is ready."
};
var isSetupAction = (value) => SETUP_ACTIONS.includes(value);
function createSetupJobs(tasks) {
  let job = null;
  let settled = Promise.resolve();
  return {
    current: () => job ? { ...job } : void 0,
    start(action) {
      if (!isSetupAction(action)) throw new Error("Unknown setup action.");
      if (job?.state === "running") return { job: { ...job }, accepted: job.action === action };
      const current = { action, state: "running", message: RUNNING[action] };
      job = current;
      settled = Promise.resolve().then(tasks[action]).then(
        () => {
          current.state = "succeeded";
          current.message = SUCCEEDED[action];
        },
        (error) => {
          current.state = "failed";
          current.message = error instanceof Error && error.message.trim() || "Setup did not finish. Try again.";
        }
      ).finally(() => {
        readinessChecks.clear();
        resetSharingChecks();
      });
      return { job: { ...current }, accepted: true };
    },
    /** Resolves once the current job has finished; for tests and shutdown. */
    settled: () => settled
  };
}
var setupJobs = createSetupJobs(process.env.OPEN_HARNESS_MOCK === "1" ? mockTasks : realTasks);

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
    this.child = this.native ? spawn2(this.native.python || process.env.HERMES_PYTHON || "python3", [this.native.entry], { cwd: this.native.cwd, env: this.native.env, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32" }) : spawn2("docker", ["exec", "-i", ...GATEWAY_ENV, this.container, "python", "/opt/open-harness/managed_entry.py"], { stdio: ["pipe", "pipe", "pipe"] });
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
    await new Promise((resolve6, reject) => {
      const timer = setTimeout(() => reject(new Error("Hermes gateway did not become ready.")), 3e4);
      const ready = (event) => {
        if (event?.type === "gateway.ready") {
          clearTimeout(timer);
          this.off("event", ready);
          resolve6();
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
    return new Promise((resolve6, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${method} timed out.`));
      }, timeout);
      this.pending.set(id, { resolve: resolve6, reject, timer });
      this.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });
  }
  submitPrompt(sessionId, text, timeout = 24 * 60 * 60 * 1e3) {
    return new Promise((resolve6, reject) => {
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
            resolve6(payload);
          }
        }
      };
      const timer = setTimeout(() => onExit(Object.assign(new Error("Hermes completion was not confirmed. Inspect the session before retrying."), { interrupted: true })), timeout);
      this.on("event", onEvent);
      this.on("exit", onExit);
      this.request("prompt.submit", { session_id: sessionId, text }, timeout).then((result) => {
        if (result?.status !== "streaming") {
          cleanup();
          resolve6(result);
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
      if (prompt.includes("MOCK_SLOW")) await new Promise((resolve6) => setTimeout(resolve6, 800));
      if (prompt.includes("MOCK_APPROVAL")) {
        this.emit("event", { type: "approval.request", payload: { request_id: "mock-approval", command: "publish mock result" } });
        const decision = await new Promise((resolve6) => {
          this.mockApproval = resolve6;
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
    if (process.env.OPEN_HARNESS_MOCK !== "1" && !this.native) await new Promise((resolve6, reject) => {
      const child = spawn2("docker", ["stop", "--time", "2", this.container], { stdio: "ignore" });
      child.once("error", () => reject(new Error("Could not stop the agent container. Check Docker.")));
      child.once("exit", (code) => code === 0 ? resolve6() : reject(new Error("Docker could not confirm the agent container stopped.")));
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
var verifiedSharing = /* @__PURE__ */ new Map();
var pendingSharing = /* @__PURE__ */ new Map();
function resetSharingChecks() {
  verifiedSharing.clear();
  pendingSharing.clear();
}
var mockSharing = { ok: true, detail: "Deterministic test runtime shares state directly." };
var unverifiedSharing = (root) => ({ ok: false, detail: `Open Harness could not verify that Docker can read its data folder at ${root}.` });
function sharingCanary(root) {
  const dir = join2(root, ".mount-probe"), token = randomUUID(), file = join2(dir, token);
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, token, { mode: 420 });
  return {
    args: ["run", "--rm", "--user", `${process.getuid?.() ?? 1e3}:${process.getgid?.() ?? 1e3}`, "-v", `${dir}:/probe:ro`, HERMES_IMAGE, "cat", `/probe/${token}`],
    result: (code, output) => code === 0 && output.trim() === token ? { ok: true, detail: "Docker can read the Open Harness data folder." } : { ok: false, detail: `Docker cannot read the Open Harness data folder at ${root}, so agent containers would start with an empty profile and never receive your model credential. Add this folder to Docker Desktop \u2192 Settings \u2192 Resources \u2192 File sharing, or set OPEN_HARNESS_STATE_DIR to a folder inside your home directory.` },
    remove: () => rmSync(file, { force: true })
  };
}
function stateSharing(stateRoot2) {
  if (process.env.OPEN_HARNESS_MOCK === "1") return mockSharing;
  const root = resolve2(stateRoot2), cached = verifiedSharing.get(root);
  if (cached) return cached;
  try {
    const canary = sharingCanary(root);
    try {
      const result = spawnSync2("docker", canary.args, { encoding: "utf8", timeout: 6e4 });
      const value = canary.result(result.status, result.stdout || "");
      if (value.ok) verifiedSharing.set(root, value);
      return value;
    } finally {
      canary.remove();
    }
  } catch {
    return unverifiedSharing(root);
  }
}
function containerSignature(selected, imageId, stateRoot2 = "") {
  return createHash("sha256").update(JSON.stringify({ access: selected.access, folders: selected.folders, desktop: selected.desktop, resources: selected.resources, imageId, stateRoot: stateRoot2 && resolve2(stateRoot2) })).digest("hex").slice(0, 24);
}
var imageIdCache = null;
function currentImageId() {
  if (imageIdCache && Date.now() - imageIdCache.at < 5e3) return imageIdCache.id;
  const result = spawnSync2("docker", ["image", "inspect", "-f", "{{.Id}}", HERMES_IMAGE], { encoding: "utf8", timeout: 1e4 });
  imageIdCache = { id: result.status === 0 ? result.stdout.trim() : "", at: Date.now() };
  return imageIdCache.id;
}
var MANAGED_LABEL = "open-harness.managed";
function ensureContainer(agentId, stateRoot2, computer) {
  if (process.env.OPEN_HARNESS_MOCK === "1") return `mock-${agentId}`;
  const sharing = stateSharing(stateRoot2);
  if (!sharing.ok) throw new Error(sharing.detail);
  const contract = imageContract();
  if (contract !== "current") throw new Error(contract === "missing" ? FIRST_SETUP_MESSAGE : STALE_IMAGE_MESSAGE);
  const safe = agentId.replace(/[^a-zA-Z0-9_.-]/g, "-").slice(0, 48);
  const name = `open-harness-${safe}`;
  const selected = computer || { machineId: "local", access: "private", folders: [], desktop: "none", reserveMachine: false, resources: { cpu: 2, memoryMb: 4096, concurrency: 4 } };
  const signature = containerSignature(selected, currentImageId(), stateRoot2);
  const inspect = spawnSync2("docker", ["inspect", "-f", '{{.State.Running}} {{index .Config.Labels "open-harness.config"}}', name], { encoding: "utf8", timeout: 1e4 });
  if (inspect.status === 0) {
    const [running, currentSignature] = inspect.stdout.trim().split(/\s+/);
    if (currentSignature !== signature) {
      spawnSync2("docker", ["rm", "-f", name], { stdio: "ignore", timeout: 2e4 });
    } else if (running !== "true") {
      const started = spawnSync2("docker", ["start", name], { encoding: "utf8", timeout: 2e4 });
      if (started.status !== 0) throw new Error(started.error?.code === "ETIMEDOUT" ? "Docker did not respond within 20s. Check the Docker daemon." : started.stderr.trim() || "Could not start the agent container.");
      return name;
    } else {
      return name;
    }
  }
  const profile = `${stateRoot2}/agents/${safe}/profile`, privateDir = `${stateRoot2}/agents/${safe}/private`, shared = `${stateRoot2}/shared`;
  const mounts = [];
  if (selected.access === "folders") selected.folders.forEach((folder, index) => {
    const source = isAbsolute(folder.path) ? folder.path : resolve2(folder.path);
    if (!existsSync2(source)) throw new Error(`Shared folder does not exist on this computer: ${folder.path}`);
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
    `${process.getuid?.() || 1e3}:${process.getgid?.() || 1e3}`,
    "-e",
    "HOME=/workspace/private",
    ...selected.desktop === "virtual" ? ["-e", "DISPLAY=:99", "-e", "OPEN_HARNESS_VIRTUAL_DESKTOP=1"] : [],
    "-v",
    `${stateRoot2}/agents/${safe}/managed:/run/open-harness:ro`,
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

// runtime/harness-install.ts
import { spawn as spawn3 } from "node:child_process";
import { mkdirSync as mkdirSync2, readFileSync, renameSync, writeFileSync as writeFileSync2 } from "node:fs";
import { join as join3 } from "node:path";

// lib/harness.ts
var HARNESS_CATALOG = [
  { id: "hermes", name: "Hermes", description: "General-purpose agents with tools, memory, skills, and computer access." },
  { id: "claude-code", name: "Claude Code", description: "Anthropic\u2019s coding harness for work in an isolated workspace." },
  { id: "codex", name: "Codex", description: "OpenAI\u2019s coding harness for work in an isolated workspace." }
];
var DEFAULT_HARNESS = "hermes";
function isHarnessId(value) {
  return HARNESS_CATALOG.some((harness) => harness.id === value);
}

// runtime/harness-install.ts
var CLI_HARNESS_VERSIONS = { "claude-code": "2.1.322", codex: "0.167.1" };
function cliHarnessImage(harness) {
  return `open-harness-${harness}:${CLI_HARNESS_VERSIONS[harness]}-1`;
}
function cliHarnessDockerfile(harness) {
  const pkg = harness === "codex" ? "@openai/codex" : "@anthropic-ai/claude-code";
  const binary = harness === "codex" ? "codex" : "claude";
  return `FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install --global ${pkg}@${CLI_HARNESS_VERSIONS[harness]} && npm cache clean --force && ${binary} --version
ENV HOME=/home/agent
WORKDIR /workspace/shared
`;
}
function cliHarnessTools(harness) {
  const tools = [
    { id: "terminal", name: "Terminal", group: "terminal", description: "Run commands inside the container. Commands can read files, change files, and access the network." },
    { id: "read_file", name: "Read files", group: "files", description: "Read workspace files." },
    { id: "write_file", name: "Write files", group: "files", description: "Create workspace files." },
    { id: "patch", name: "Edit files", group: "files", description: "Change workspace files." },
    { id: "search_files", name: "Search files", group: "files", description: "Find files and search their contents." },
    { id: "web_search", name: "Web search", group: "web", description: "Search the web." },
    ...harness === "claude-code" ? [{ id: "web_extract", name: "Read web pages", group: "web", description: "Retrieve a web page." }] : []
  ];
  return { source: "runtime", tools: tools.map((tool) => ({ ...tool, available: true })) };
}
var docker = (args2, options = {}) => new Promise((resolve6, reject) => {
  let stdout = "", stderr = "";
  const child = spawn3("docker", args2, { stdio: ["pipe", "pipe", "pipe"], timeout: options.timeout || 15e3, killSignal: "SIGKILL" });
  child.stdout.on("data", (chunk) => {
    stdout = (stdout + String(chunk)).slice(-8e3);
  });
  child.stderr.on("data", (chunk) => {
    stderr = (stderr + String(chunk)).slice(-8e3);
  });
  child.once("error", reject);
  child.once("exit", (code) => resolve6({ code, stdout, stderr }));
  child.stdin.on("error", () => {
  });
  child.stdin.end(options.input);
});
var HarnessInstaller = class {
  constructor(root, command3 = docker, mock = process.env.OPEN_HARNESS_MOCK === "1") {
    this.command = command3;
    this.mock = mock;
    this.active = /* @__PURE__ */ new Map();
    this.directory = join3(root, "harness-installations");
    mkdirSync2(this.directory, { recursive: true });
  }
  status(harness) {
    if (!isHarnessId(harness)) throw new Error("Choose a supported harness.");
    try {
      const value = JSON.parse(readFileSync(join3(this.directory, `${harness}.json`), "utf8"));
      if (value.harness !== harness) throw new Error("Invalid installation record.");
      if (value.state === "installing" && !this.active.has(harness)) return { ...value, state: "failed", detail: "Installation was interrupted. Retry the download." };
      return value;
    } catch {
      return { harness, state: "not-installed", detail: "The harness will download on this computer when selected.", updatedAt: "" };
    }
  }
  record(harness, state, detail) {
    const value = { harness, state, detail, updatedAt: (/* @__PURE__ */ new Date()).toISOString() };
    const file = join3(this.directory, `${harness}.json`);
    writeFileSync2(`${file}.tmp`, JSON.stringify(value), { mode: 384 });
    renameSync(`${file}.tmp`, file);
    return value;
  }
  ensure(harness) {
    if (!isHarnessId(harness)) return Promise.reject(new Error("Choose a supported harness."));
    const running = this.active.get(harness);
    if (running) return running;
    const name = HARNESS_CATALOG.find((item) => item.id === harness).name;
    this.record(harness, "installing", `Downloading and preparing ${name} on this computer. This can take several minutes.`);
    const promise = this.install(harness).then(() => this.record(harness, "ready", `${name} is installed on this computer.`), (error) => {
      const detail = error?.code === "ENOENT" ? "Docker is not installed on this computer. Install and start Docker, then retry the harness download." : error instanceof Error ? error.message : "Download failed. Check Docker and the network, then retry.";
      this.record(harness, "failed", detail);
      throw new Error(detail);
    }).finally(() => this.active.delete(harness));
    this.active.set(harness, promise);
    return promise;
  }
  async install(harness) {
    if (this.mock) return;
    const image = harness === "hermes" ? HERMES_IMAGE : cliHarnessImage(harness);
    const format = harness === "hermes" ? `{{index .Config.Labels "${RUNTIME_LABEL}"}}` : "{{.Id}}";
    const inspect = await this.command(["image", "inspect", "-f", format, image]);
    if (inspect.code === 0 && (harness !== "hermes" || inspect.stdout.trim() === String(RUNTIME_CONTRACT))) return;
    const daemon = await this.command(["version", "--format", "{{.Server.Version}}"]);
    if (daemon.code !== 0) throw new Error("Start Docker on this computer, then retry the harness download.");
    const built = harness === "hermes" ? await this.command(["build", "-f", join3(import.meta.dirname, "hermes", "Dockerfile"), "-t", image, join3(import.meta.dirname, "..")], { timeout: 45 * 6e4 }) : await this.command(["build", "-t", image, "-"], { input: cliHarnessDockerfile(harness), timeout: 45 * 6e4 });
    if (built.code !== 0) throw new Error(`Could not download and prepare ${HARNESS_CATALOG.find((item) => item.id === harness).name}. Check this computer\u2019s Docker service, network connection, and disk space, then retry.`);
  }
};

// runtime/cli-harness.ts
import { spawn as spawn4 } from "node:child_process";
import { EventEmitter as EventEmitter2 } from "node:events";
import { chmodSync, existsSync as existsSync3, mkdirSync as mkdirSync3, writeFileSync as writeFileSync3 } from "node:fs";
import { join as join4, resolve as resolve3 } from "node:path";
import { createInterface as createInterface2 } from "node:readline";
import { randomUUID as randomUUID2 } from "node:crypto";
var CORE_CODEX_TOOLS = ["terminal", "read_file", "write_file", "patch", "search_files"];
var CLAUDE_TOOLS = { terminal: ["Bash"], read_file: ["Read"], write_file: ["Write"], patch: ["Edit"], search_files: ["Glob", "Grep"], web_search: ["WebSearch"], web_extract: ["WebFetch"] };
var nameOf = (harness) => harness === "codex" ? "Codex" : "Claude Code";
var interrupted = () => Object.assign(new Error("Agent runtime stopped."), { interrupted: true });
var bindMount = (source, target, readonly = false) => ["type=bind", `"source=${source.replaceAll('"', '""')}"`, `"target=${target}"`, ...readonly ? ["readonly"] : []].join(",");
function cliArguments(profile, model) {
  const harness = profile.harness;
  if (harness !== "claude-code" && harness !== "codex") throw new Error("Choose a supported CLI harness.");
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(profile.id)) throw new Error("Invalid agent ID.");
  if (profile.computer.access === "direct" || profile.computer.desktop !== "none") throw new Error(`${nameOf(harness)} requires an isolated workspace without desktop access.`);
  if (profile.connectors.some((connector) => connector.enabled)) throw new Error(`${nameOf(harness)} does not support MCP connections in Open Harness yet. Disable them or choose Hermes.`);
  const provider = harness === "codex" ? "openai" : "anthropic";
  if (model.provider !== provider) throw new Error(`${nameOf(harness)} requires an ${provider === "openai" ? "OpenAI" : "Anthropic"} model and saved credential.`);
  const instructions = profile.prompt.enabled ? profile.prompt.text : "";
  if (harness === "claude-code") {
    const tools = [...new Set(profile.allowedTools.flatMap((tool) => CLAUDE_TOOLS[tool] || []))].join(",");
    return [
      "claude",
      "--print",
      "--output-format",
      "stream-json",
      "--verbose",
      "--model",
      model.model,
      "--restricted",
      "--safe-mode",
      "--setting-sources",
      "",
      "--permission-mode",
      "dontAsk",
      "--permission-prompts",
      "none",
      "--add-dir",
      "/workspace/private",
      ...profile.computer.access === "folders" ? profile.computer.folders.map((_, index) => `/workspace/mounts/folder-${index + 1}`) : [],
      "--strict-mcp-config",
      "--mcp-config",
      '{"mcpServers":{}}',
      "--disallowedTools",
      "mcp__*",
      "--tools",
      tools,
      "--allowedTools",
      tools,
      ...instructions ? ["--append-system-prompt", instructions] : []
    ];
  }
  if (CORE_CODEX_TOOLS.some((tool) => !profile.allowedTools.includes(tool))) throw new Error("Codex requires Terminal, Read files, Write files, Edit files, and Search files together. Enable these tools or choose another harness.");
  const config = [
    'approval_policy="never"',
    'projects."/workspace/shared".trust_level="untrusted"',
    "mcp_servers={}",
    "features.apps=false",
    "features.plugins=false",
    "features.remote_plugin=false",
    "features.hooks=false",
    "features.multi_agent=false",
    "agents.enabled=false",
    "features.computer_use=false",
    "features.browser_use=false",
    "features.image_generation=false",
    "features.skill_mcp_dependency_install=false",
    "features.tool_suggest=false",
    "features.goals=false",
    "skills.bundled.enabled=false",
    "skills.include_instructions=false",
    `web_search="${profile.allowedTools.includes("web_search") ? "live" : "disabled"}"`,
    ...model.baseUrl ? [`openai_base_url=${JSON.stringify(model.baseUrl)}`] : [],
    ...instructions ? [`developer_instructions=${JSON.stringify(instructions)}`] : []
  ];
  return [
    "codex",
    "exec",
    "--json",
    "--skip-git-repo-check",
    "--ignore-user-config",
    "--ignore-rules",
    "--sandbox",
    "danger-full-access",
    "--model",
    model.model,
    ...config.flatMap((value) => ["-c", value]),
    "-"
  ];
}
var CliOutput = class {
  constructor(harness, emit2) {
    this.harness = harness;
    this.emit = emit2;
    this.text = "";
    this.completed = false;
    this.failure = "";
    this.transientError = "";
  }
  accept(value) {
    if (!value || typeof value !== "object") return;
    if (this.harness === "codex") {
      if (value.type === "turn.completed") this.completed = true;
      if (value.type === "turn.failed") this.failure = String(value.error?.message || value.message || "Codex could not complete this task.");
      if (value.type === "error") this.transientError = String(value.message || "Codex could not complete this task.");
      const item = value.item;
      if (!item) return;
      if (value.type === "item.completed" && item.type === "agent_message" && typeof item.text === "string") {
        this.text = item.text;
        this.emit({ type: "message.delta", payload: { text: item.text } });
      } else if (["command_execution", "file_change", "web_search"].includes(item.type)) {
        const type = value.type === "item.started" ? "tool.start" : value.type === "item.completed" ? "tool.complete" : null;
        if (type) this.emit({ type, payload: { id: item.id, name: item.type, preview: item.command || item.query || "", result: item.aggregated_output || item.status || "" } });
      }
      return;
    }
    if (value.type === "assistant" && !value.parent_tool_use_id) for (const block of value.message?.content || []) {
      if (block.type === "text" && typeof block.text === "string") {
        this.text = block.text;
        this.emit({ type: "message.delta", payload: { text: block.text } });
      }
      if (block.type === "tool_use") this.emit({ type: "tool.start", payload: { id: block.id, name: block.name, preview: JSON.stringify(block.input || {}).slice(0, 1e3) } });
    }
    if (value.type === "user") for (const block of value.message?.content || []) {
      if (block.type === "tool_result") this.emit({ type: "tool.complete", payload: { id: block.tool_use_id, name: "tool", result: typeof block.content === "string" ? block.content.slice(0, 4e3) : "", error: Boolean(block.is_error) } });
    }
    if (value.type === "result") {
      if (value.is_error || value.subtype !== "success") this.failure = String(value.errors?.join?.(" ") || value.result || "Claude Code could not complete this task.");
      else {
        this.completed = true;
        if (typeof value.result === "string") this.text = value.result;
      }
    }
  }
  finish(code) {
    if (this.failure) throw new Error(this.failure);
    if (code !== 0) throw new Error(`${nameOf(this.harness)} exited with code ${code ?? "unknown"}.`);
    if (!this.completed) throw Object.assign(new Error(this.transientError || `${nameOf(this.harness)} ended before confirming completion. Inspect its saved work before retrying.`), { interrupted: true });
    return { text: this.text };
  }
};
function cliDockerArguments(root, profile, environmentFile, model, container = `open-harness-cli-${profile.id}-${randomUUID2()}`) {
  const harness = profile.harness, stateRoot2 = resolve3(root);
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(profile.id)) throw new Error("Invalid agent ID.");
  const agentRoot = join4(stateRoot2, "agents", profile.id), home = join4(agentRoot, "harnesses", harness);
  const mounts = profile.computer.access === "folders" ? profile.computer.folders.flatMap((folder, index) => {
    const source = resolve3(folder.path);
    if (!existsSync3(source)) throw new Error(`Shared folder does not exist on this computer: ${folder.path}`);
    return ["--mount", bindMount(source, `/workspace/mounts/folder-${index + 1}`, folder.mode === "read")];
  }) : [];
  return [
    "create",
    "--rm",
    "--init",
    "-i",
    "--pull",
    "never",
    "--log-driver",
    "none",
    "--name",
    container,
    "--label",
    "open-harness.managed=1",
    "--label",
    `open-harness.agent=${profile.id}`,
    "--security-opt",
    "no-new-privileges",
    "--cap-drop",
    "ALL",
    "--pids-limit",
    "512",
    "--add-host",
    "host.docker.internal:host-gateway",
    "--memory",
    `${Math.round(profile.computer.resources.memoryMb)}m`,
    "--cpus",
    String(profile.computer.resources.cpu),
    "--user",
    `${process.getuid?.() ?? 1e3}:${process.getgid?.() ?? 1e3}`,
    "--env-file",
    environmentFile,
    "-e",
    "HOME=/home/agent",
    "-e",
    "CODEX_HOME=/home/agent/.codex",
    "-e",
    "CLAUDE_CONFIG_DIR=/home/agent/.claude",
    "--mount",
    bindMount(home, "/home/agent"),
    "--mount",
    bindMount(join4(agentRoot, "private"), "/workspace/private"),
    "--mount",
    bindMount(join4(stateRoot2, "shared"), "/workspace/shared"),
    ...mounts,
    "--workdir",
    "/workspace/shared",
    cliHarnessImage(harness),
    ...cliArguments(profile, model)
  ];
}
function dockerControl(args2, timeout = 3e4) {
  return new Promise((resolveResult, reject) => {
    let output = "";
    const child = spawn4("docker", args2, { stdio: ["ignore", "pipe", "pipe"], timeout, killSignal: "SIGKILL" });
    const collect = (chunk) => {
      output = (output + String(chunk)).slice(-4e3);
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.once("error", reject);
    child.once("close", (code) => resolveResult({ code, output }));
  });
}
var CliGateway = class extends EventEmitter2 {
  constructor(root, profile, model, secrets) {
    super();
    this.root = root;
    this.profile = profile;
    this.model = model;
    this.secrets = secrets;
    this.child = null;
    this.stopped = false;
    this.prepared = false;
    this.pendingReject = null;
    this.stopping = null;
    this.creating = null;
    this.removing = null;
    this.ownsContainer = false;
    this.secret = "";
    this.args = [];
    this.container = `open-harness-cli-${profile.id}-${randomUUID2()}`;
  }
  redact(message) {
    if (!this.secret) return message;
    return message.split(this.secret).join("[redacted]").split(JSON.stringify(this.secret).slice(1, -1)).join("[redacted]");
  }
  redactEvent(value) {
    if (typeof value === "string") return this.redact(value);
    if (Array.isArray(value)) return value.map((item) => this.redactEvent(item));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [this.redact(key), this.redactEvent(item)]));
    return value;
  }
  async start() {
    if (this.stopped) throw interrupted();
    if (this.prepared) return;
    cliArguments(this.profile, this.model);
    if (process.env.OPEN_HARNESS_MOCK !== "1") {
      const harness = this.profile.harness;
      this.secret = this.secrets.environment()[this.model.credentialRef] || "";
      if (!this.secret) throw new Error(`Save a ${harness === "codex" ? "OpenAI" : "Anthropic"} credential for this agent before starting a task.`);
      if (/[\r\n\0]/.test(this.secret) || /[\r\n\0]/.test(this.model.baseUrl)) throw new Error("The selected credential or endpoint contains an unsupported line break.");
      const agentRoot = join4(resolve3(this.root), "agents", this.profile.id), home = join4(agentRoot, "harnesses", harness);
      for (const folder of [home, join4(agentRoot, "private"), join4(agentRoot, "managed"), join4(resolve3(this.root), "shared")]) mkdirSync3(folder, { recursive: true });
      const environmentFile = join4(agentRoot, "managed", `${harness}.env`);
      const environment = harness === "codex" ? { CODEX_API_KEY: this.secret } : { ANTHROPIC_API_KEY: this.secret, DISABLE_AUTOUPDATER: "1", ...this.model.baseUrl ? { ANTHROPIC_BASE_URL: this.model.baseUrl } : {} };
      writeFileSync3(environmentFile, Object.entries(environment).map(([key, value]) => `${key}=${value}`).join("\n") + "\n", { mode: 384 });
      chmodSync(environmentFile, 384);
      this.args = cliDockerArguments(this.root, this.profile, environmentFile, this.model, this.container);
    }
    this.prepared = true;
    this.emit("event", { type: "gateway.ready", payload: { harness: this.profile.harness, mock: process.env.OPEN_HARNESS_MOCK === "1" } });
  }
  async request(method) {
    if (method === "session.create") return { session_id: randomUUID2() };
    if (method === "session.interrupt" || method === "process.stop") {
      await this.stop();
      return { ok: true };
    }
    throw new Error(`${nameOf(this.profile.harness)} does not support ${method === "session.steer" ? "steering an active task" : "this runtime operation"} in Open Harness. Stop the task and submit a new message.`);
  }
  async submitPrompt(sessionId, text, timeout = 24 * 60 * 6e4) {
    await this.start();
    if (this.stopped) throw interrupted();
    if (this.child || this.pendingReject || this.creating) throw new Error("This agent already has an active task.");
    if (process.env.OPEN_HARNESS_MOCK === "1") return new Promise((resolveResult, reject) => {
      this.pendingReject = reject;
      const timer = setTimeout(() => {
        this.pendingReject = null;
        if (this.stopped) {
          reject(interrupted());
          return;
        }
        const result = `${nameOf(this.profile.harness)} mock completed the task.`;
        this.emit("event", { type: "message.delta", session_id: sessionId, payload: { text: result } });
        resolveResult({ text: result });
      }, text.includes("MOCK_SLOW") ? 800 : 0);
      this.pendingReject = (error) => {
        clearTimeout(timer);
        this.pendingReject = null;
        reject(error);
      };
    });
    this.creating = dockerControl(this.args).then((result) => {
      if (result.code !== 0) throw new Error(this.redact(result.output.trim()) || "Docker could not create the agent workspace.");
      this.ownsContainer = true;
    });
    try {
      await this.creating;
    } finally {
      this.creating = null;
    }
    if (this.stopped) {
      await this.stop();
      throw interrupted();
    }
    try {
      return await new Promise((resolveResult, reject) => {
        let stderr = "", settled = false;
        const output = new CliOutput(this.profile.harness, (event) => this.emit("event", this.redactEvent({ ...event, session_id: sessionId })));
        const settle = (error, result) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          this.pendingReject = null;
          if (error) {
            error.message = this.redact(error.message);
            reject(error);
          } else resolveResult({ text: this.redact(result.text) });
        };
        const timer = setTimeout(() => {
          void this.stop().then(() => settle(Object.assign(new Error(`${nameOf(this.profile.harness)} timed out and was stopped.`), { interrupted: true })), settle);
        }, timeout);
        this.pendingReject = (error) => settle(error);
        const child = spawn4("docker", ["start", "--attach", "-i", this.container], { stdio: ["pipe", "pipe", "pipe"] });
        this.child = child;
        const lines = createInterface2({ input: child.stdout });
        lines.on("line", (line) => {
          try {
            output.accept(JSON.parse(line));
          } catch {
          }
        });
        child.stderr.on("data", (chunk) => {
          stderr = (stderr + this.redact(String(chunk))).slice(-4e3);
        });
        child.stdin.on("error", () => {
        });
        child.once("error", (error) => {
          this.child = null;
          settle(new Error(`Could not start ${nameOf(this.profile.harness)}. ${error.message}`));
        });
        child.once("close", (code) => {
          this.child = null;
          lines.close();
          if (this.stopped) {
            settle(interrupted());
            return;
          }
          try {
            settle(void 0, output.finish(code));
          } catch (error) {
            const failure = error;
            if (stderr.trim()) failure.message += ` ${stderr.trim().slice(-1e3)}`;
            settle(failure);
          }
        });
        child.stdin.end(text);
      });
    } finally {
      await this.removeContainer();
    }
  }
  async removeContainer() {
    if (this.removing) return this.removing;
    if (!this.ownsContainer) return;
    this.removing = (async () => {
      const result = await dockerControl(["rm", "-f", this.container], 2e4);
      if (result.code !== 0 && !result.output.includes("No such container")) throw new Error("Docker could not confirm this agent stopped. Check the container engine.");
      this.ownsContainer = false;
    })().finally(() => {
      this.removing = null;
    });
    return this.removing;
  }
  async stop() {
    if (this.stopping) return this.stopping;
    this.stopped = true;
    this.stopping = (async () => {
      await this.creating?.catch(() => {
      });
      await this.removeContainer();
      this.child?.kill("SIGTERM");
      this.pendingReject?.(interrupted());
      this.pendingReject = null;
      this.emit("exit", interrupted());
    })().finally(() => {
      this.stopping = null;
    });
    return this.stopping;
  }
};
function createCliGateway(root, profile, model, secrets) {
  return new CliGateway(root, profile, model, secrets);
}

// runtime/profile-runtime.ts
import { spawn as spawn5, spawnSync as spawnSync3 } from "node:child_process";
import { copyFileSync, mkdirSync as mkdirSync4, writeFileSync as writeFileSync4, renameSync as renameSync2, chmodSync as chmodSync2 } from "node:fs";
import { join as join5 } from "node:path";

// lib/agent-profile.ts
var DEFAULT_BOARD = { assignOthers: false, dispatch: false, manageProjects: false };
var DEFAULT_MODEL = { provider: "xai", model: "grok-4.6", credentialRef: "XAI_API_KEY", baseUrl: "" };
var DEFAULT_COMPUTER = { machineId: "local", access: "private", folders: [], desktop: "none", reserveMachine: false, resources: { cpu: 2, memoryMb: 4096, concurrency: 4 } };
var MCP_PREFIX = "mcp__";
var COORDINATION_SERVER = "open_harness";
function mcpToolId(server, tool) {
  return `${MCP_PREFIX}${server}__${tool}`;
}
var TASK_TOOL = mcpToolId(COORDINATION_SERVER, "task");
var HANDOFF_TOOL = mcpToolId(COORDINATION_SERVER, "delegate_named_agent");
var ROUTINE_TOOL = mcpToolId(COORDINATION_SERVER, "create_open_harness_routine");
var LEGACY_TOOL_IDS = {
  mcp_open_harness_task: TASK_TOOL,
  mcp_open_harness_delegate_named_agent: HANDOFF_TOOL,
  mcp_open_harness_create_open_harness_routine: ROUTINE_TOOL
};
function normalizeToolIds(ids, connectorNames = []) {
  return ids.map((id) => {
    if (LEGACY_TOOL_IDS[id]) return LEGACY_TOOL_IDS[id];
    if (id.startsWith(MCP_PREFIX) || !id.startsWith("mcp_")) return id;
    const server = connectorNames.find((name) => id.startsWith(`mcp_${name}_`));
    return server ? mcpToolId(server, id.slice(`mcp_${server}_`.length)) : id;
  });
}

// runtime/profile-runtime.ts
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
  return new Promise((resolve6, reject) => {
    const child = spawn5("docker", ["exec", "-i", container, "python", "/opt/open-harness/inspect_runtime.py"], { stdio: ["pipe", "pipe", "pipe"] });
    let output = "";
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Runtime connection check timed out."));
    }, 25e3);
    child.stdout.on("data", (part) => {
      output += part;
      if (output.length > 5e6) child.kill();
    });
    child.stderr.resume();
    child.on("error", () => {
      clearTimeout(timer);
      reject(new Error("Docker could not start the runtime check."));
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      try {
        const value = JSON.parse(output.trim());
        if (code || value.error) reject(new Error(value.error || "Runtime check failed."));
        else resolve6(value);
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
  const result = spawnSync3(executable, [join5(import.meta.dirname, "hermes", "inspect_runtime.py")], { input: JSON.stringify(input) + "\n", encoding: "utf8", env: { ...process.env, HERMES_HOME: profileHome }, maxBuffer: 5e6, timeout: 25e3 });
  if (result.status || !result.stdout) throw new Error(result.stderr || "Direct computer access check failed.");
  const value = JSON.parse(result.stdout);
  if (value.error) throw new Error(String(value.error));
  return value;
}
function atomic(path, data) {
  writeFileSync4(`${path}.tmp`, data, { mode: 384 });
  renameSync2(`${path}.tmp`, path);
  chmodSync2(path, 384);
}
function prepareProfile(root, profile, effective, secrets, token, runId, options = {}) {
  const dir = join5(root, "agents", profile.id), home = join5(dir, "profile"), managed = join5(dir, "managed");
  for (const path of [home, managed, join5(dir, "private")]) mkdirSync4(path, { recursive: true });
  const mcp = {};
  const coordination = join5(managed, "coordination.mjs");
  copyFileSync(join5(import.meta.dirname, "hermes", "coordination.mjs"), coordination);
  chmodSync2(coordination, 384);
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
    if (c.kind === "slack") {
      const slack = join5(managed, "slack.mjs");
      copyFileSync(join5(import.meta.dirname, "hermes", "slack.mjs"), slack);
      chmodSync2(slack, 384);
      mcp[c.name] = { command: "node", args: [profile.computer.access === "direct" ? slack : "/run/open-harness/slack.mjs"], env: { SLACK_BOT_TOKEN: "${" + c.secretRef + "}" } };
    } else mcp[c.name] = { command: c.command, args: c.args, env: c.secretRef ? { [c.secretRef]: "${" + c.secretRef + "}" } : {} };
  }
  const config = { model: { default: effective.model, provider: hermesProvider, ...effective.baseUrl ? { base_url: effective.baseUrl } : {} }, terminal: { backend: "local", cwd: options.cwd || "/workspace/shared", home_mode: "profile" }, approvals: { mode: "smart", unattended_mode: "deny", cron_mode: "deny" }, computer_use: { permission_mode: "standard", no_overlay: profile.computer.desktop === "virtual" }, cron: { enabled: false }, delegation: { inherit_mcp_toolsets: false }, tools: { tool_search: { enabled: "off" } }, plugins: { enabled: ["open_harness_policy"] }, ...providers ? { providers } : {}, mcp_servers: mcp };
  atomic(join5(home, "config.yaml"), JSON.stringify(config, null, 2));
  atomic(join5(home, "SOUL.md"), profile.prompt.enabled ? profile.prompt.text : "");
  atomic(join5(home, ".env"), Object.entries(env).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join("\n") + "\n");
  atomic(join5(managed, "policy.json"), JSON.stringify({ runId, revision: profile.revision, allowedTools: profile.allowedTools }));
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
import { existsSync as existsSync4, lstatSync, mkdirSync as mkdirSync5, readdirSync, readFileSync as readFileSync2, writeFileSync as writeFileSync5 } from "node:fs";
import { dirname, join as join6, normalize, relative, resolve as resolve4 } from "node:path";
var allowedRoots = ["private", "profile/MEMORY.md", "profile/USER.md", "profile/skills"];
function digest(data) {
  return createHash2("sha256").update(data).digest("hex");
}
function exportAgentFiles(stateRoot2, agentId) {
  const agentRoot = resolve4(stateRoot2, "agents", agentId), files = [];
  let total = 0;
  const visit = (path) => {
    if (!existsSync4(path)) return;
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      for (const name of readdirSync(path)) visit(join6(path, name));
      return;
    }
    if (!stat.isFile()) return;
    const data = readFileSync2(path);
    total += data.length;
    if (total > 2e7) throw new Error("Managed agent data exceeds the 20 MB transfer limit. Move large project files through an explicitly shared folder.");
    files.push({ path: relative(agentRoot, path).replaceAll("\\", "/"), data: Buffer.from(data).toString("base64"), checksum: digest(data) });
  };
  for (const path of allowedRoots) visit(join6(agentRoot, path));
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files, checksum: digest(files.map((file) => `${file.path}:${file.checksum}`).join("\n")) };
}
function importAgentFiles(stateRoot2, agentId, bundle) {
  const agentRoot = resolve4(stateRoot2, "agents", agentId);
  let total = 0;
  for (const file of bundle.files) {
    const clean = normalize(file.path).replaceAll("\\", "/");
    if (clean.startsWith("../") || !allowedRoots.some((root) => clean === root || clean.startsWith(root + "/"))) throw new Error("Transfer contains an invalid managed path.");
    const target = resolve4(agentRoot, clean);
    if (!target.startsWith(agentRoot + "/") && target !== agentRoot) throw new Error("Transfer path escaped the agent workspace.");
    const data = Buffer.from(file.data, "base64");
    total += data.length;
    if (total > 1e8 || digest(data) !== file.checksum) throw new Error("Transfer checksum validation failed.");
    mkdirSync5(dirname(target), { recursive: true });
    writeFileSync5(target, data, { mode: 384 });
  }
  const checksum = digest([...bundle.files].sort((a, b) => a.path.localeCompare(b.path)).map((file) => `${file.path}:${file.checksum}`).join("\n"));
  if (checksum !== bundle.checksum) throw new Error("Transfer bundle checksum validation failed.");
  return { checksum, files: bundle.files.length };
}

// runtime/secrets.ts
import { chmodSync as chmodSync3, existsSync as existsSync5, mkdirSync as mkdirSync6, readFileSync as readFileSync3, unlinkSync, writeFileSync as writeFileSync6 } from "node:fs";
import { dirname as dirname2 } from "node:path";
import { spawnSync as spawnSync4 } from "node:child_process";
import { createHash as createHash3 } from "node:crypto";
var service = "dev.openharness.secrets";
function command2(name, args2, input) {
  return spawnSync4(name, args2, { input, encoding: "utf8", timeout: 8e3, windowsHide: true, maxBuffer: 2e6 });
}
var account = (path) => `open-harness-${createHash3("sha256").update(path).digest("hex").slice(0, 16)}`;
var DISABLED = { state: "unavailable", backend: "OS vault", reason: "OPEN_HARNESS_DISABLE_OS_VAULT=1 is set." };
function loadVault(path) {
  if (process.env.OPEN_HARNESS_DISABLE_OS_VAULT === "1") return DISABLED;
  try {
    if (process.platform === "darwin") {
      const backend = "macOS Keychain";
      const result = command2("security", ["find-generic-password", "-s", service, "-a", account(path), "-w"]);
      if (result.status === 0) return { state: "ok", value: result.stdout.trim(), backend };
      if (result.status === 44) return { state: "empty", backend };
      return { state: "unavailable", backend, reason: result.error ? result.error.message : (result.stderr || "").trim() || `security exited ${result.status}.` };
    }
    if (process.platform === "linux") {
      const backend = "system password vault";
      if (!process.env.DBUS_SESSION_BUS_ADDRESS) return { state: "unavailable", backend, reason: "No D-Bus session is available, so the password vault cannot be reached." };
      const result = command2("secret-tool", ["lookup", "application", service, "workspace", account(path)]);
      if (result.status === 0) return result.stdout.trim() ? { state: "ok", value: result.stdout.trim(), backend } : { state: "empty", backend };
      if (result.status === 1 && !(result.stderr || "").trim()) return { state: "empty", backend };
      return { state: "unavailable", backend, reason: result.error ? result.error.message : (result.stderr || "").trim() || `secret-tool exited ${result.status}.` };
    }
    if (process.platform === "win32") {
      const backend = "Windows account vault";
      const target = `${process.env.APPDATA || dirname2(process.execPath)}\\Open Harness\\${account(path)}.dpapi`;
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
function saveVault(path, value) {
  if (process.env.OPEN_HARNESS_DISABLE_OS_VAULT === "1") return null;
  try {
    if (process.platform === "darwin") return command2("security", ["add-generic-password", "-U", "-s", service, "-a", account(path), "-w", value]).status === 0 ? "macOS Keychain" : null;
    if (process.platform === "linux" && process.env.DBUS_SESSION_BUS_ADDRESS) return command2("secret-tool", ["store", "--label=Open Harness credentials", "application", service, "workspace", account(path)], value).status === 0 ? "system password vault" : null;
    if (process.platform === "win32") {
      const target = `${process.env.APPDATA || dirname2(process.execPath)}\\Open Harness\\${account(path)}.dpapi`;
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
  constructor(path) {
    this.path = path;
    this.backend = "restricted local file";
    mkdirSync6(dirname2(path), { recursive: true });
    this.markerPath = `${path.replace(/\.json$/, "")}.backend`;
    const recorded = existsSync5(this.markerPath) ? readFileSync3(this.markerPath, "utf8").trim() : "";
    const vaulted = loadVault(path);
    const onDisk = existsSync5(path);
    if (vaulted.state === "ok") {
      this.values = this.parse(vaulted.value, vaulted.backend);
      this.backend = vaulted.backend;
    } else if (onDisk) {
      this.values = this.parse(readFileSync3(path, "utf8"), path);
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
    if (existsSync5(path)) chmodSync3(path, 384);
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
      writeFileSync6(this.markerPath, this.backend === "restricted local file" ? "file" : `vault:${this.backend}`, { mode: 384 });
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
        if (existsSync5(this.path)) unlinkSync(this.path);
        return;
      }
    }
    this.backend = "restricted local file";
    writeFileSync6(this.path, JSON.stringify(this.values, null, 2), { mode: 384 });
    chmodSync3(this.path, 384);
    this.record();
  }
};

// lib/runner-crypto.ts
function bytes(value) {
  const binary = atob(value), output = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) output[index] = binary.charCodeAt(index);
  return output;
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
import { accessSync, constants, statSync } from "node:fs";
function validateComputerTarget(profile, capabilities2, requiredSecrets = [], hasSecret = () => true) {
  const issues = [];
  if (profile.computer.access === "private" && !capabilities2.container) issues.push("Container execution is unavailable. Install and start Docker, then retry the transfer.");
  if (profile.computer.access === "direct" && !capabilities2.direct) issues.push(capabilities2.detail || "The Hermes host runtime is unavailable. Finish direct-access setup, then retry the transfer.");
  if (profile.computer.desktop === "existing" && !capabilities2.desktop) issues.push("The existing desktop is unavailable. Sign in to a graphical session and grant the runner the requested desktop permissions.");
  if (profile.computer.desktop === "virtual" && !capabilities2.virtualDesktop) issues.push("A private virtual desktop requires a Linux runner with container support.");
  if (profile.computer.access === "folders") {
    for (const folder of profile.computer.folders) {
      try {
        if (!statSync(folder.path).isDirectory()) throw new Error("not a directory");
        accessSync(folder.path, constants.R_OK | (folder.mode === "write" ? constants.W_OK : 0));
      } catch {
        issues.push(`${folder.path} is not an accessible ${folder.mode === "write" ? "read/write" : "read-only"} folder on this computer.`);
      }
    }
  }
  for (const name of [...new Set(requiredSecrets.filter(Boolean))]) if (!hasSecret(name)) issues.push(`Credential ${name} is missing on this computer. Add it in Agent settings, then retry the transfer.`);
  if (issues.length) throw new Error(issues.join(" "));
  return { ok: true };
}

// runtime/profiles.ts
var ProfileError = class extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
};
function validId(id) {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(id)) throw new ProfileError("Invalid agent ID.");
  return id;
}
function short(value, name, max, required = false) {
  if (typeof value !== "string" || value.length > max || required && !value.trim()) throw new ProfileError(`${name} ${required ? "is required and " : ""}must be at most ${max} characters.`);
  return value;
}
function validateModel(value) {
  if (!value || typeof value !== "object") throw new ProfileError("Choose a model.");
  const model = { provider: short(value.provider, "Provider", 100, true), model: short(value.model, "Model ID", 200, true), credentialRef: short(value.credentialRef, "Credential reference", 80), baseUrl: short(value.baseUrl, "Endpoint", 2e3) };
  if (model.credentialRef && !/^[A-Z][A-Z0-9_]+$/.test(model.credentialRef)) throw new ProfileError("Credential references must use uppercase letters, digits, and underscores.");
  if (model.baseUrl) {
    let url;
    try {
      url = new URL(model.baseUrl);
    } catch {
      throw new ProfileError("Enter a valid endpoint URL.");
    }
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new ProfileError("Endpoint must be HTTP(S), without embedded credentials, query, or fragment.");
  }
  return model;
}
function validateProfile(value) {
  if (!value || !value.prompt || !value.model || !Array.isArray(value.allowedTools) || !Array.isArray(value.connectors)) throw new ProfileError("Invalid profile.");
  const harness = value.harness === void 0 ? DEFAULT_HARNESS : value.harness;
  if (!isHarnessId(harness)) throw new ProfileError("Choose a supported agent harness.");
  if (!Number.isInteger(value.revision) || value.revision < 0 || typeof value.prompt.enabled !== "boolean" || typeof value.model.inherit !== "boolean") throw new ProfileError("Invalid profile revision or switches.");
  if (!Number.isInteger(value.tone) || value.tone < 0 || value.tone > 5) throw new ProfileError("Choose an avatar color.");
  if (value.allowedTools.length > 3e3 || value.allowedTools.some((id) => typeof id !== "string" || !/^[a-zA-Z0-9_.:-]{1,200}$/.test(id))) throw new ProfileError("Invalid tool selection.");
  const names = /* @__PURE__ */ new Set();
  const connectors = value.connectors.map((c) => {
    if (!c || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/.test(c.name) || names.has(c.name) || c.name === "open_harness") throw new ProfileError("Connections need unique names using letters, numbers, dashes, or underscores.");
    names.add(c.name);
    if (c.kind !== void 0 && c.kind !== "slack") throw new ProfileError("Unknown connection type.");
    if (!Array.isArray(c.args) || c.args.length > 100 || c.args.some((a) => typeof a !== "string" || a.length > 4e3) || typeof c.enabled !== "boolean") throw new ProfileError("Invalid connection arguments.");
    if (c.secretRef && (typeof c.secretRef !== "string" || !/^[A-Z][A-Z0-9_]{1,79}$/.test(c.secretRef))) throw new ProfileError("Invalid connector secret reference.");
    if (c.kind === "slack") {
      if (c.enabled && !c.secretRef) throw new ProfileError("Choose a saved Slack bot token for this connection.");
      return { id: short(c.id, "Connection ID", 100, true), name: c.name, command: "node", args: ["/run/open-harness/slack.mjs"], secretRef: c.secretRef || "", enabled: c.enabled, kind: "slack" };
    }
    return { id: short(c.id, "Connection ID", 100, true), name: c.name, command: short(c.command, "Executable", 300, true), args: c.args, secretRef: c.secretRef || "", enabled: c.enabled };
  });
  if (harness !== "hermes") {
    const name = HARNESS_CATALOG.find((item) => item.id === harness).name, provider = harness === "claude-code" ? "anthropic" : "openai";
    if (value.model.inherit || value.model.provider !== provider) throw new ProfileError(`Choose an explicit ${provider === "anthropic" ? "Anthropic" : "OpenAI"} model for ${name} instead of inheriting the workspace model.`);
    if (connectors.some((connector) => connector.enabled)) throw new ProfileError(`${name} does not support configured MCP connections yet. Turn off these connections or choose Hermes.`);
    if (harness === "codex" && ["terminal", "read_file", "write_file", "patch", "search_files"].some((tool) => !value.allowedTools.includes(tool))) throw new ProfileError("Codex requires Terminal, Read file, Write file, Patch, and Search files permissions. Enable these tools or choose a harness that supports your tool selection.");
  }
  const computerInput = value.computer || DEFAULT_COMPUTER;
  if (!["private", "folders", "direct"].includes(computerInput.access) || !["none", "virtual", "existing"].includes(computerInput.desktop)) throw new ProfileError("Choose a valid computer access and desktop mode.");
  if (harness !== "hermes" && (computerInput.access === "direct" || computerInput.desktop !== "none")) throw new ProfileError(`${HARNESS_CATALOG.find((item) => item.id === harness).name} requires an isolated workspace with desktop access turned off. Choose Private workspace or Shared folders.`);
  if (computerInput.desktop === "existing" && computerInput.access !== "direct") throw new ProfileError("Existing desktop control requires direct computer access.");
  if (computerInput.desktop === "virtual" && computerInput.access === "direct") throw new ProfileError("A private virtual desktop requires an isolated workspace.");
  const resources = computerInput.resources || DEFAULT_COMPUTER.resources;
  if (![resources.cpu, resources.memoryMb, resources.concurrency].every(Number.isFinite) || resources.cpu < 0.25 || resources.cpu > 64 || resources.memoryMb < 256 || resources.memoryMb > 262144 || !Number.isInteger(resources.concurrency) || resources.concurrency < 1 || resources.concurrency > 32) throw new ProfileError("Computer resource limits are outside the supported range.");
  const folders = (computerInput.folders || []).slice(0, 50).map((folder) => {
    if (!folder || typeof folder.path !== "string" || !folder.path.trim() || folder.path.length > 4e3 || !["read", "write"].includes(folder.mode)) throw new ProfileError("Shared folders need a path and read or write access.");
    return { id: short(folder.id || crypto.randomUUID(), "Folder ID", 100, true), path: folder.path.trim(), mode: folder.mode };
  });
  const computer = { machineId: short(computerInput.machineId || "local", "Machine", 100, true), access: computerInput.access, desktop: computerInput.desktop, reserveMachine: Boolean(computerInput.reserveMachine), folders: computerInput.access === "folders" ? folders : [], resources: { cpu: Math.round(resources.cpu * 100) / 100, memoryMb: Math.round(resources.memoryMb), concurrency: resources.concurrency } };
  const board = { ...DEFAULT_BOARD, ...value.board || {} };
  if (![board.assignOthers, board.dispatch, board.manageProjects].every((permission) => typeof permission === "boolean")) throw new ProfileError("Invalid board permissions.");
  return { id: validId(value.id), revision: value.revision, name: short(value.name, "Name", 30, true).trim(), role: short(value.role, "Role", 60, true).trim(), description: short(value.description, "Description", 180), tone: value.tone, harness, prompt: { enabled: value.prompt.enabled, text: short(value.prompt.text, "System prompt", 12e3) }, model: { ...validateModel(value.model.inherit ? { ...DEFAULT_MODEL, ...value.model, model: value.model.model || DEFAULT_MODEL.model } : value.model), inherit: value.model.inherit }, allowedTools: [.../* @__PURE__ */ new Set([...normalizeToolIds(value.allowedTools, connectors.map((connector) => connector.name)), TASK_TOOL])].filter((id) => computer.desktop !== "none" || id !== "computer_use"), board, connectors, computer };
}

// runtime/runner.ts
var args = /* @__PURE__ */ new Map();
for (let i = 2; i < process.argv.length; i++) if (process.argv[i].startsWith("--")) args.set(process.argv[i].slice(2), process.argv[i + 1]?.startsWith("--") ? "" : process.argv[++i] || "");
var stateRoot = resolve5(process.env.OPEN_HARNESS_RUNNER_STATE_DIR || join7(homedir(), ".open-harness-runner"));
var credentialPath = join7(stateRoot, "connection.json");
var spool = join7(stateRoot, "spool");
mkdirSync7(spool, { recursive: true });
var harnessInstaller = new HarnessInstaller(stateRoot);
var runnerSecrets;
try {
  runnerSecrets = new SecretStore(join7(stateRoot, "secrets.json"));
} catch (error) {
  console.error(error instanceof Error ? error.message : "The runner could not open its credential store.");
  process.exit(1);
}
var pythons = [process.env.HERMES_PYTHON, process.platform === "win32" ? "python" : "python3", "python"].filter(Boolean);
function exitCode(command3, args2, timeout) {
  return new Promise((resolve6) => {
    let done = false;
    const settle = (code) => {
      if (!done) {
        done = true;
        resolve6(code);
      }
    };
    const child = spawn6(command3, args2, { stdio: "ignore", timeout, killSignal: "SIGKILL" });
    child.on("error", () => settle(null));
    child.on("exit", (code) => settle(code));
  });
}
async function probeCapabilities() {
  const [container, python] = await Promise.all([
    // Images are installed on demand; an available daemon can accept a new harness.
    process.env.OPEN_HARNESS_MOCK === "1" ? true : exitCode("docker", ["info", "--format", "{{.ServerVersion}}"], 5e3).then((code) => code === 0),
    Promise.all(pythons.map(async (name) => await exitCode(name, ["-c", "import hermes_cli, open_harness_policy"], 8e3) === 0)).then((found) => found.some(Boolean))
  ]);
  return { container, direct: python, desktop: Boolean(process.env.DISPLAY || process.env.WAYLAND_DISPLAY || process.platform === "darwin" || process.platform === "win32"), virtualDesktop: process.platform === "linux" && container, detail: python ? "Hermes host runtime is installed." : "Install the Hermes host runtime to enable direct access." };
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
  writeFileSync7(credentialPath, JSON.stringify(saved, null, 2), { mode: 384 });
  chmodSync4(credentialPath, 384);
  return saved;
}
var credentials = args.has("pairing-code") ? await pair() : existsSync6(credentialPath) ? JSON.parse(readFileSync4(credentialPath, "utf8")) : await pair();
if (!credentials.encryptionPrivateKey || !credentials.encryptionPublicKey) {
  const encryption = await generateRunnerKeyPair();
  credentials = { ...credentials, encryptionPublicKey: encryption.publicKey, encryptionPrivateKey: encryption.privateKey };
  writeFileSync7(credentialPath, JSON.stringify(credentials, null, 2), { mode: 384 });
  chmodSync4(credentialPath, 384);
}
var savedTarget = new URL(credentials.coordinator);
var savedLoopback = ["localhost", "127.0.0.1", "::1"].includes(savedTarget.hostname);
if (savedTarget.protocol !== "https:" && !(savedTarget.protocol === "http:" && savedLoopback)) throw new Error("The saved remote coordinator URL is not HTTPS. Pair this runner again using a secure URL.");
if (args.has("once")) {
  console.log(`Paired ${credentials.machineId}.`);
  process.exit(0);
}
var headers = { Authorization: `Bearer ${credentials.token}`, "X-Open-Harness-Machine": credentials.machineId, "Content-Type": "application/json" };
async function request(path, init = {}, retry = false) {
  for (; ; ) {
    try {
      const response = await fetch(credentials.coordinator + path, { ...init, headers: { ...headers, ...init.headers } });
      const value = await response.json();
      if (!response.ok) throw new Error(value.error || `Coordinator returned HTTP ${response.status}.`);
      return value;
    } catch (error) {
      if (!retry) throw error;
      await new Promise((resolve6) => setTimeout(resolve6, 2e3));
    }
  }
}
var active = /* @__PURE__ */ new Map();
var admittedCommands = /* @__PURE__ */ new Set();
async function deliver(record) {
  const file = join7(spool, `${record.id}.json`);
  if (!existsSync6(file)) writeFileSync7(file, JSON.stringify(record), { mode: 384 });
  await request(record.path, { method: "POST", body: JSON.stringify(record.body) }, true);
  if (existsSync6(file)) unlinkSync2(file);
}
async function flushSpool() {
  for (const name of readdirSync2(spool).filter((name2) => name2.endsWith(".json"))) {
    try {
      await deliver(JSON.parse(readFileSync4(join7(spool, name), "utf8")));
    } catch {
    }
  }
}
async function emit(command3, event) {
  const eventId = crypto.randomUUID();
  await deliver({ id: eventId, path: `/v1/runner/commands/${command3.id}/events`, body: { eventId, runId: command3.payload.runId, event } });
}
async function finish(command3, result, error) {
  await deliver({ id: `complete-${command3.id}`, path: `/v1/runner/commands/${command3.id}/complete`, body: error ? { error: error instanceof Error ? error.message : String(error) } : { result } });
}
async function finishActive(live, result, error) {
  if (live.completionSent) return;
  live.completionSent = true;
  active.delete(String(live.command.payload.runId));
  await finish(live.command, result, error);
}
async function openDispatchedSecrets(sealed) {
  if (!sealed) return {};
  const opened = await Promise.all(Object.entries(sealed).map(async ([name, payload]) => [name, await decryptRunnerSecret(credentials.encryptionPrivateKey, payload)]));
  return Object.fromEntries(opened);
}
async function run(command3) {
  const payload = command3.payload;
  const live = { gateway: null, sessionId: "", commandId: command3.id, command: command3, cancelled: false, completionSent: false };
  active.set(payload.runId, live);
  const assertRunning = () => {
    if (live.cancelled) throw Object.assign(new Error("This run was stopped before execution completed."), { interrupted: true });
  };
  try {
    const profile = { ...validateProfile(payload.snapshot), effectiveModel: payload.snapshot.effectiveModel }, direct = profile.computer.access === "direct";
    if (!direct) await harnessInstaller.ensure(profile.harness);
    assertRunning();
    const agentRoot = join7(stateRoot, "agents", profile.id), shared = join7(stateRoot, "shared");
    mkdirSync7(shared, { recursive: true });
    const needed = [profile.effectiveModel.credentialRef, ...profile.connectors.filter((item) => item.enabled).map((item) => item.secretRef)].filter(Boolean);
    const availableSecrets = { ...runnerSecrets.environment(), ...process.env };
    const localSecrets = Object.fromEntries(needed.filter((name) => availableSecrets[name]).map((name) => [name, availableSecrets[name]]));
    const dispatched = await openDispatchedSecrets(payload.encryptedSecrets);
    assertRunning();
    const ephemeralSecrets = { environment: () => ({ ...localSecrets, ...dispatched }) };
    const coordinatorForContainer = credentials.coordinator.replace("://localhost", "://host.docker.internal").replace("://127.0.0.1", "://host.docker.internal");
    if (profile.harness === "hermes") prepareProfile(stateRoot, profile, profile.effectiveModel, ephemeralSecrets, payload.coordinationToken, payload.runId, direct ? { cwd: shared, coordinationCommand: join7(import.meta.dirname, "hermes", "coordination.mjs"), controlUrl: credentials.coordinator } : { controlUrl: coordinatorForContainer });
    const gateway = profile.harness !== "hermes" ? await createCliGateway(stateRoot, profile, profile.effectiveModel, ephemeralSecrets) : direct ? new HermesGateway(`native-${profile.id}`, profile.allowedTools, { cwd: shared, entry: join7(import.meta.dirname, "hermes", "managed_entry.py"), env: { ...process.env, HERMES_HOME: join7(agentRoot, "profile"), HERMES_TUI: "1", HERMES_GATEWAY_SESSION: "1", PYTHONUNBUFFERED: "1", OPEN_HARNESS_POLICY_PATH: join7(agentRoot, "managed", "policy.json") } }) : new HermesGateway(ensureContainer(profile.id, stateRoot, profile.computer), profile.allowedTools);
    live.gateway = gateway;
    assertRunning();
    gateway.on("event", (event) => void emit(command3, event));
    await gateway.start();
    assertRunning();
    const session = await gateway.request("session.create", { cwd: direct ? shared : "/workspace/shared", profile: "default" });
    assertRunning();
    live.sessionId = String(session?.session_id || session?.id || "");
    if (!live.sessionId) throw new Error("The selected harness did not return a session ID.");
    const result = await gateway.submitPrompt(live.sessionId, payload.prompt);
    assertRunning();
    await finishActive(live, result);
  } catch (error) {
    if (live.cancelled) await live.gateway?.stop().catch(() => {
    });
    await finishActive(live, void 0, error);
  }
}
async function control(command3) {
  try {
    if (command3.kind === "install-harness") {
      const harness = command3.payload.harness;
      if (!isHarnessId(harness)) throw new Error("Choose a supported agent harness.");
      await finish(command3, await harnessInstaller.ensure(harness));
      return;
    }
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
      const profile = command3.payload.profile ? validateProfile(command3.payload.profile) : void 0;
      if (profile && profile.computer.access !== "direct") await harnessInstaller.ensure(profile.harness);
      if (profile) validateComputerTarget(profile, await capabilities(), Array.isArray(command3.payload.requiredSecrets) ? command3.payload.requiredSecrets.map(String) : [], (name) => runnerSecrets.has(name) || Boolean(process.env[name]));
      const bundle = command3.payload.bundle;
      if (!bundle) throw new Error("This transfer arrived without its file bundle. Start the move again from Agent settings.");
      const imported = importAgentFiles(stateRoot, command3.agentId, bundle);
      if (profile?.computer.desktop !== "none" && profile) {
        const check = { action: "computer", desktop: profile.computer.desktop };
        const result = profile.computer.desktop === "existing" ? nativeRuntimeProbe(join7(stateRoot, "agents", profile.id, "profile"), check) : await runtimeProbe(ensureContainer(profile.id, stateRoot, profile.computer), check);
        if (!result.ok) throw new Error(String(result.message || "Desktop control is not ready on the destination computer."));
      }
      await finish(command3, { ...imported, validated: true });
      return;
    }
    if (command3.kind.startsWith("probe-")) {
      const profile = { ...command3.payload.profile, harness: command3.payload.profile.harness ?? DEFAULT_HARNESS }, direct = profile.computer.access === "direct", shared = join7(stateRoot, "shared"), agentRoot = join7(stateRoot, "agents", profile.id);
      mkdirSync7(shared, { recursive: true });
      if (!isHarnessId(profile.harness)) throw new Error("Choose a supported agent harness.");
      if (profile.harness !== "hermes") {
        if (command3.kind === "probe-tools") await finish(command3, cliHarnessTools(profile.harness));
        else if (command3.kind === "probe-models") await finish(command3, { models: [], error: "Enter a model ID supported by this harness." });
        else if (command3.payload.input?.action === "computer") {
          await harnessInstaller.ensure(profile.harness);
          validateComputerTarget(profile, await capabilities());
          await finish(command3, { ok: true, message: "The selected harness is ready on this computer." });
        } else await finish(command3, { ok: false, message: "This harness checks its model credentials when the first task starts." });
        return;
      }
      if (!direct) await harnessInstaller.ensure(profile.harness);
      const availableSecrets = { ...runnerSecrets.environment(), ...process.env }, needed = [profile.effectiveModel.credentialRef, ...profile.connectors.filter((item) => item.enabled).map((item) => item.secretRef)].filter(Boolean), localSecrets = Object.fromEntries(needed.filter((name) => availableSecrets[name]).map((name) => [name, availableSecrets[name]])), dispatched = await openDispatchedSecrets(command3.payload.encryptedSecrets), secretSource = { environment: () => ({ ...localSecrets, ...dispatched }) };
      prepareProfile(stateRoot, profile, profile.effectiveModel, secretSource, command3.payload.coordinationToken || "", `probe-${command3.id}`, direct ? { cwd: shared, coordinationCommand: join7(import.meta.dirname, "hermes", "coordination.mjs"), controlUrl: credentials.coordinator } : {});
      if (command3.kind === "probe-runtime") {
        const probeInput = { ...command3.payload.input || {} };
        if (probeInput.action === "computer") probeInput.desktop = profile.computer.desktop;
        if (probeInput.action === "connection" && !probeInput.apiKey) probeInput.apiKey = localSecrets[profile.effectiveModel.credentialRef] || "";
        if (probeInput.action === "mcp" && probeInput.env) {
          for (const name of Object.keys(probeInput.env)) if (!probeInput.env[name] && localSecrets[name]) probeInput.env[name] = localSecrets[name];
        }
        if (direct) {
          const result = spawnSync5(process.env.HERMES_PYTHON || "python3", [join7(import.meta.dirname, "hermes", "inspect_runtime.py")], { input: JSON.stringify(probeInput) + "\n", encoding: "utf8", env: { ...process.env, HERMES_HOME: join7(agentRoot, "profile") }, maxBuffer: 5e6, timeout: 25e3 });
          if (result.status || !result.stdout) throw new Error(result.stderr || "Native runtime probe failed.");
          await finish(command3, JSON.parse(result.stdout));
        } else await finish(command3, await runtimeProbe(ensureContainer(profile.id, stateRoot, profile.computer), probeInput));
        return;
      }
      const gateway = direct ? new HermesGateway(`native-${profile.id}`, [], { cwd: shared, entry: join7(import.meta.dirname, "hermes", "managed_entry.py"), env: { ...process.env, HERMES_HOME: join7(agentRoot, "profile"), HERMES_TUI: "1", HERMES_GATEWAY_SESSION: "1", PYTHONUNBUFFERED: "1", OPEN_HARNESS_POLICY_PATH: join7(agentRoot, "managed", "policy.json") } }) : new HermesGateway(ensureContainer(profile.id, stateRoot, profile.computer), []);
      if (command3.kind === "probe-tools") {
        const input = direct ? (() => {
          const result = spawnSync5(process.env.HERMES_PYTHON || "python3", [join7(import.meta.dirname, "hermes", "inspect_runtime.py")], { input: '{"action":"catalog"}\n', encoding: "utf8", env: { ...process.env, HERMES_HOME: join7(agentRoot, "profile") }, maxBuffer: 5e6, timeout: 25e3 });
          if (result.status || !result.stdout) throw new Error(result.stderr || "Tool discovery failed.");
          return JSON.parse(result.stdout);
        })() : await runtimeProbe(ensureContainer(profile.id, stateRoot, profile.computer), { action: "catalog" });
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
    if (command3.payload.commandId && command3.payload.commandId !== live.commandId) throw new Error("This control request belongs to a different run command.");
    if (command3.kind === "stop") {
      live.cancelled = true;
      if (live.gateway) {
        if (live.sessionId) await live.gateway.request("session.interrupt", { session_id: live.sessionId }, 5e3).catch(() => {
        });
        await live.gateway.stop();
      }
      await finishActive(live, void 0, new Error("This run was stopped before execution completed."));
    } else {
      if (!live.gateway || !live.sessionId || live.cancelled) throw new Error("This run is still preparing its harness. Wait until it starts before sending this request.");
      if (command3.kind === "steer") await live.gateway.request("session.steer", { session_id: live.sessionId, text: String(command3.payload.text || "") });
      if (command3.kind === "approval") await live.gateway.request("approval.respond", { session_id: live.sessionId, request_id: command3.payload.requestId, choice: command3.payload.decision, all: false });
    }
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
  await new Promise((resolve6) => setTimeout(resolve6, 1e3));
}
