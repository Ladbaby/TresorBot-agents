// Codex adapter.
//
// Drives OpenAI Codex through `@openai/codex-sdk`, which wraps the `codex exec`
// CLI. The reference implementation in t3code takes a different route: it spawns
// `codex app-server` and speaks a hand-rolled JSON-RPC 2.0 protocol (an 8.4k-line
// adapter plus a generated 56k-line schema package). The SDK exposes the same
// engine behind startThread()/resumeThread() -> runStreamed(), so this adapter is
// a fraction of that size.
//
// Three structural differences from the claude-code adapter matter:
//
//   1. The SDK spawns **one process per turn**, not one per session. Memory cost
//      is a short-lived child rather than a resident session, so this adapter
//      declares no `limits.max_sessions` and inherits the host ceiling.
//
//   2. There are **no text deltas**. The stream yields whole items, so claiming
//      the `streaming` capability would be a lie; text arrives as
//      `assistant.message` per completed agent_message item.
//
//   3. There is **no approval callback**. Codex's approval policy is a setting
//      rather than a function we can answer, so an unattended bot must use
//      `never`; every other policy waits for a human and stalls the turn.
//
// Sandbox strategy: follow the operator's own `~/.codex/config.toml` (Codex reads
// it itself), and only when a value is absent fall back to something that works
// with nobody watching — `danger-full-access` + `approval_policy = "never"`.
// That mirrors the claude-code decision to honour the operator's own settings
// instead of imposing ours.

import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  CODEX_SDK_PKG,
  describesCodexCli,
  resolveCodexBinary,
  resolveCodexLauncher,
  resolveCodexSdkDir,
} from "./resolve.mjs";

/** Approval policies that cannot run with nobody to answer the prompt. */
const UNATTENDED_UNSAFE_APPROVALS = new Set(["on-request", "on-failure", "untrusted"]);

/** Fallbacks when the operator's config.toml says nothing. */
const FALLBACK_SANDBOX = "danger-full-access";
const FALLBACK_APPROVAL = "never";

/** Env var Codex reads the API key from, named by the provider block's env_key. */
const API_KEY_ENV = "CODEX_API_KEY";

/** Structural failure the host reports as a typed protocol reason. */
class AdapterError extends Error {
  constructor(reason, message) {
    super(message);
    this.name = "AdapterError";
    this.reason = reason;
  }
}

/** Loads the SDK once per host, not once per session. */
let sdkPromise = null;
let lastResolution = null;

async function loadSdk(settings) {
  if (!sdkPromise) {
    sdkPromise = (async () => {
      const hint = settings.cli_path || "";
      const { dir, source } = resolveCodexSdkDir({ hint });
      if (dir) {
        lastResolution = { dir, source };
        const manifest = JSON.parse(await readFile(join(dir, "package.json"), "utf8"));
        const entry = resolve(dir, manifest.main ?? "dist/index.js");
        return import(pathToFileURL(entry).href);
      }
      // A copy installed beside the adapter is the last resort; the install
      // command puts one there when npm was available.
      try {
        lastResolution = { dir: null, source: "package resolution" };
        return await import(CODEX_SDK_PKG);
      } catch {
        throw new AdapterError(
          "codex_unavailable",
          `could not find ${CODEX_SDK_PKG}. Install it, or set "cli_path" in config.json to the codex command or its package directory.`,
        );
      }
    })();
  }
  return sdkPromise;
}

/**
 * Reads the operator's own sandbox and approval settings from config.toml.
 *
 * Deliberately a light parser rather than a TOML dependency: only two top-level
 * scalar keys are needed, and a missing or unreadable file simply means "unset".
 * Section headers are skipped so `[model_providers.proxy]`-style blocks cannot be
 * mistaken for top-level values.
 */
export async function configuredSandbox({ env = process.env } = {}) {
  const home = env.HOME || env.USERPROFILE || "";
  const codexHome = env.CODEX_HOME || (home ? join(home, ".codex") : "");
  if (!codexHome) return {};
  let raw;
  try {
    raw = await readFile(join(codexHome, "config.toml"), "utf8");
  } catch {
    return {};
  }
  const found = {};
  let inSection = false;
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    if (trimmed.startsWith("[")) {
      inSection = true;
      continue;
    }
    if (inSection) continue;
    const match = /^([A-Za-z0-9_]+)\s*=\s*"([^"]*)"\s*$/.exec(trimmed);
    if (!match) continue;
    if (match[1] === "sandbox_mode") found.sandbox_mode = match[2];
    if (match[1] === "approval_policy") found.approval_policy = match[2];
  }
  return found;
}

/**
 * Decides sandbox and approval policy, and explains the choice.
 *
 * An explicit adapter setting wins; otherwise the operator's config.toml is
 * honoured; otherwise the unattended fallback applies. An approval policy that
 * cannot work unattended is overridden with a diagnostic rather than left to
 * stall, because a stalled turn looks like a frozen bot.
 */
export async function chooseSandboxPolicy({ explicitSandbox, explicitApproval, env = process.env }) {
  const configured = await configuredSandbox({ env });
  const notes = [];

  let sandbox = explicitSandbox || configured.sandbox_mode || FALLBACK_SANDBOX;
  if (explicitSandbox) notes.push("sandbox from adapter setting");
  else if (configured.sandbox_mode) notes.push("sandbox from ~/.codex/config.toml");
  else notes.push(`no sandbox configured; using "${FALLBACK_SANDBOX}"`);

  let approval = explicitApproval || configured.approval_policy || FALLBACK_APPROVAL;
  if (explicitApproval) {
    notes.push("approval from adapter setting");
  } else if (configured.approval_policy && !UNATTENDED_UNSAFE_APPROVALS.has(configured.approval_policy)) {
    notes.push("approval from ~/.codex/config.toml");
  } else if (configured.approval_policy) {
    notes.push(
      `config.toml uses "${configured.approval_policy}", which waits for a human; using "${FALLBACK_APPROVAL}"`,
    );
    approval = FALLBACK_APPROVAL;
  } else {
    notes.push(`no approval policy configured; using "${FALLBACK_APPROVAL}"`);
  }

  // An explicitly requested unsafe policy is honoured but flagged: the operator
  // may have a human-in-the-loop arrangement we cannot see.
  if (explicitApproval && UNATTENDED_UNSAFE_APPROVALS.has(explicitApproval)) {
    notes.push(`warning: "${explicitApproval}" requires approval no bot can give`);
  }

  return { sandbox, approval, reason: notes.join("; ") };
}

/**
 * Maps Codex usage onto the canonical shape Earth understands.
 *
 * Codex reports cached input separately from input, so unlike Claude there is
 * nothing to add back: `input_tokens` is already the whole prompt.
 * `reasoning_output_tokens` is a *subset* of `output_tokens`, not additional, so
 * adding it would double-count.
 */
export function toCanonicalUsage(usage, modelName) {
  if (!usage || typeof usage !== "object") return null;
  const num = (value) => (typeof value === "number" && value >= 0 ? value : 0);

  const input = num(usage.input_tokens);
  const cacheRead = num(usage.cached_input_tokens);
  const output = num(usage.output_tokens);
  const total = input + output;

  const models = {};
  models[`/${modelName || ""}`] = {
    provider: "",
    model: modelName || "",
    input,
    output,
    cache_read: cacheRead,
    cache_write: 0,
    total,
  };

  return { input, output, cache_read: cacheRead, cache_write: 0, total, models };
}

/**
 * Exposes Earth's tool gateway to Codex as a streamable-HTTP MCP server.
 *
 * This is forced rather than chosen: Codex is a separate CLI process, and the
 * SDK exposes no custom-tool API, so MCP is its only channel for tools defined
 * outside itself. The pi adapter registers tools natively because pi runs
 * in-process; that route does not exist here.
 *
 * The token goes through an environment variable (`bearer_token_env_var`) rather
 * than a config value so it never lands in a process listing or a config file.
 */
/**
 * Locates the stdio MCP bridge.
 *
 * The bridge ships inside the Earth binary, not in this bundle: it adapts Earth's
 * tool gateway to MCP, so it versions with the gateway rather than with any
 * adapter. Earth extracts it and advertises the path in TRESORBOT_MCP.
 *
 * A file beside this module is still honoured as a fallback, so an adapter
 * installed outside Earth (tests, a hand-rolled setup) keeps working.
 */
export function resolveBridgePath() {
  const advertised = process.env.TRESORBOT_MCP || "";
  if (advertised) return advertised;
  return fileURLToPath(new URL("./tresorbot-mcp.mjs", import.meta.url));
}

export function buildHostTools({ toolUrl, toolToken, bridgePath }) {
  if (!toolUrl || !toolToken) return { config: undefined, env: {}, discover: async () => [] };

  // A **stdio** MCP server, not an HTTP one. Earth's gateway speaks a plain JSON
  // API (`/definitions`, `/execute`), not MCP, so pointing an MCP client at it
  // fails: the client's `initialize` gets a 404 and Codex aborts the turn. The
  // bridge translates between the two, and stdio avoids needing Earth to listen
  // on anything the agent can reach.
  const config = {
    mcp_servers: {
      tresorbot: {
        command: process.execPath,
        args: [bridgePath],
        env: {
          TRESORBOT_TOOL_URL: toolUrl,
          TRESORBOT_TOOL_TOKEN: toolToken,
        },
        startup_timeout_sec: 30,
        tool_timeout_sec: 120,
      },
    },
  };

  async function call(path, body) {
    const response = await fetch(toolUrl + path, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${toolToken}` },
      body: JSON.stringify(body),
    });
    const payload = await response.json();
    if (!response.ok) throw new Error(payload?.error?.code || "Bot tool unavailable");
    return payload;
  }

  return {
    config,
    env: {},
    /** Reports the tool names Sun offers, so a diagnostic can name them. */
    async discover() {
      try {
        const definitions = await call("/definitions", {});
        return (definitions.tools ?? []).map((tool) => tool.name);
      } catch {
        return [];
      }
    },
  };
}

/**
 * Builds the `model_providers` override for an OpenAI-compatible proxy.
 *
 * Exported so the transport choice can be unit-tested: getting
 * `supports_websockets` wrong is invisible at this layer and only shows up as a
 * bare "exited with code 1" at run time.
 */
export function proxyProviderConfig(baseUrl, { apiKeyEnv = API_KEY_ENV } = {}) {
  if (!baseUrl) return {};
  return {
    model_providers: {
      proxy: {
        name: "proxy",
        base_url: baseUrl,
        env_key: apiKeyEnv,
        wire_api: "responses",
        // Codex 0.169 prefers a Responses *WebSocket*, falling back to plain
        // HTTP only after a failed connect. Our proxy is HTTP-only, so that
        // fallback never completes and the turn dies as "exited with code 1"
        // with no useful stderr. An OpenAI-compatible HTTP endpoint cannot
        // speak the socket, so decline it explicitly.
        supports_websockets: false,
      },
    },
    model_provider: "proxy",
  };
}

/**
 * Builds the child environment explicitly.
 *
 * This is not optional. The SDK skips inheriting `process.env` whenever `env` is
 * provided, so passing only the token would leave the child with no PATH, no
 * HOME and no CODEX_HOME — Codex would fail to start with a misleading error.
 */
export function childEnv({ base = process.env, extra = {} } = {}) {
  const env = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === "string") env[key] = value;
  }
  return { ...env, ...extra };
}

/**
 * Reads the conversation pointer.
 *
 * Two identifiers are stored because they are not the same thing: `sessionID` is
 * the TresorBot handle Earth recorded as process evidence, and `threadID` is
 * Codex's own thread id, which only exists once a turn has started. A missing or
 * unreadable pointer means "start fresh" — treating it as fatal is what wedged
 * conversations in the pi adapter before that bug was fixed.
 */
async function readPointer(stateDir, conversationId) {
  try {
    const raw = await readFile(join(stateDir, "session.json"), "utf8");
    const pointer = JSON.parse(raw);
    if (pointer?.conversationID !== conversationId) return null;
    if (typeof pointer.sessionID !== "string" || pointer.sessionID.length === 0) return null;
    return {
      sessionID: pointer.sessionID,
      threadID: typeof pointer.threadID === "string" && pointer.threadID.length > 0 ? pointer.threadID : null,
    };
  } catch {
    return null;
  }
}

/**
 * Commits the conversation pointer. Called only after a turn has run, so the
 * pointer can never name a thread that does not exist.
 */
async function commitPointer(stateDir, conversationId, sessionID, threadID) {
  const pointerPath = join(stateDir, "session.json");
  const temp = `${pointerPath}.${process.pid}.tmp`;
  const body = JSON.stringify({ conversationID: conversationId, sessionID, threadID: threadID ?? null });
  await writeFile(temp, body, { mode: 0o600 });
  await rename(temp, pointerPath);
}

/**
 * Maps a completed or failed turn onto the canonical stop reason.
 *
 * `usage_limit` is a distinct outcome in Earth's vocabulary, and Codex reports
 * rate limiting as an ordinary failure, so the message is inspected rather than
 * lumped in with every other error.
 */
export function normaliseStop({ failed, errorMessage, aborted }) {
  if (aborted) return "aborted";
  if (!failed) return "stop";
  const text = String(errorMessage ?? "");
  if (/usage ?limit|rate ?limit|quota|429|insufficient_quota/i.test(text)) return "usage_limit";
  return "error";
}

/** Text of every agent_message item seen this turn. */
function joinAssistantText(parts) {
  return parts.filter(Boolean).join("");
}

/**
 * Maps one thread item onto the canonical event vocabulary.
 *
 * `command_execution` and `file_change` are Codex's built-in tools, so they are
 * reported as tool calls even though Sun did not define them: an operator
 * watching a task should see the shell commands either way.
 */
function emitForItem(item, emit, seen) {
  if (!item || typeof item !== "object") return;
  const id = String(item.id ?? "");
  switch (item.type) {
    case "agent_message":
      // Emitted by the caller so the accumulated text stays in one place.
      return;
    case "reasoning":
      if (item.text) emit({ type: "thinking.delta", text: item.text });
      return;
    case "command_execution":
      if (!seen.has(id)) {
        seen.set(id, "shell");
        emit({ type: "tool.call", call_id: id, name: "shell" });
      }
      if (item.status === "completed" || item.status === "failed") {
        emit({ type: "tool.result", call_id: id, name: "shell", ok: item.status !== "failed" });
      }
      return;
    case "file_change":
      if (!seen.has(id)) {
        seen.set(id, "patch");
        emit({ type: "tool.call", call_id: id, name: "patch" });
      }
      if (item.status === "completed" || item.status === "failed") {
        emit({ type: "tool.result", call_id: id, name: "patch", ok: item.status !== "failed" });
      }
      return;
    case "mcp_tool_call": {
      const name = String(item.tool ?? "mcp");
      if (!seen.has(id)) {
        seen.set(id, name);
        emit({ type: "tool.call", call_id: id, name });
      }
      if (item.status === "completed" || item.status === "failed") {
        emit({ type: "tool.result", call_id: id, name, ok: item.status !== "failed" });
      }
      return;
    }
    case "todo_list": {
      const items = Array.isArray(item.items) ? item.items : [];
      const done = items.filter((entry) => entry?.completed).length;
      if (items.length > 0) emit({ type: "status", text: `plan ${done}/${items.length}` });
      return;
    }
    case "error":
      if (item.message) emit({ type: "error", message: String(item.message) });
      return;
    default:
      return;
  }
}

async function createCodexSession(ctx) {
  const settings = ctx.settings ?? {};
  const workspace = ctx.workspace;
  const stateDir = ctx.state_dir;
  const conversationId = ctx.conversation_id;
  const instructions = ctx.instructions ?? "";
  const history = ctx.history ?? [];
  const emit = ctx.emit ?? (() => {});
  const log = ctx.log ?? (() => {});

  const sdk = await loadSdk(settings);
  const crypto = await import("node:crypto");
  await mkdir(join(stateDir), { recursive: true });

  const policy = await chooseSandboxPolicy({
    explicitSandbox: settings.sandbox_mode,
    explicitApproval: settings.approval_policy,
  });
  const binary = resolveCodexBinary({ sdkDir: lastResolution?.dir, hint: settings.cli_path || "" });
  const launcher = resolveCodexLauncher({ sdkDir: lastResolution?.dir });
  const hostTools = buildHostTools({
    toolUrl: ctx.tool_url,
    toolToken: ctx.tool_token,
    bridgePath: resolveBridgePath(),
  });
  const toolNames = await hostTools.discover();

  const diagnostics = [];
  if (lastResolution?.dir) diagnostics.push(`codex sdk: ${lastResolution.dir} (${lastResolution.source})`);
  else if (lastResolution?.source) diagnostics.push(`codex sdk: ${lastResolution.source}`);
  if (binary.path) diagnostics.push(`codex binary: ${binary.path} (${binary.source})`);
  else diagnostics.push("codex binary: relying on the SDK's own resolution");
  if (launcher.path) diagnostics.push(`codex cli: ${launcher.path}`);
  diagnostics.push(`sandbox: ${policy.sandbox}; approval: ${policy.approval} (${policy.reason})`);
  if (toolNames.length > 0) diagnostics.push(`host tools: ${toolNames.join(", ")}`);

  // Resume only when a previous turn actually completed.
  const pointer = await readPointer(stateDir, conversationId);
  const resumeThreadId = pointer?.threadID ?? null;
  // Earth records a session reference as process evidence *before* the turn
  // starts, and refuses an assignment without one. Codex does not name a thread
  // until `thread.started`, so the reference is a TresorBot handle minted here
  // and the pointer file maps it to Codex's thread id afterwards.
  let sessionRef = pointer?.sessionID ?? crypto.randomUUID();
  if (!resumeThreadId && history.length > 0) {
    diagnostics.push(`imported ${history.length} history message(s)`);
  }

  // A resumed thread already holds prior turns; a fresh one receives the imported
  // history as a single prompt so the model sees the same context.
  const promptForTurn = (text) => {
    const parts = [];
    if (instructions && instructions.trim()) parts.push(instructions.trim());
    if (!resumeThreadId) {
      for (const item of history) {
        const role = item.role === "assistant" ? "Assistant" : "User";
        if (item.content) parts.push(`${role}: ${item.content}`);
      }
    }
    parts.push(text);
    return parts.join("\n\n");
  };

  // The endpoint can come from config.json (per adapter) or from the service
  // environment (shared by every bot on this Earth). The environment is the
  // friendlier default: an operator sets it once rather than per adapter.
  const baseUrl = settings.base_url || process.env.TRESORBOT_CODEX_BASE_URL || "";

  const baseConfig = {
    ...(hostTools.config ?? {}),
    // The proxy endpoint is a provider, not the built-in OpenAI default, so the
    // base URL has to be named. `env_key` keeps the secret out of the config.
    ...proxyProviderConfig(baseUrl),
  };

  const threadOptions = {
    workingDirectory: workspace,
    skipGitRepoCheck: true,
    sandboxMode: policy.sandbox,
    approvalPolicy: policy.approval,
    ...(settings.model ? { model: settings.model } : {}),
    ...(settings.reasoning_effort ? { modelReasoningEffort: settings.reasoning_effort } : {}),
  };
  let activeThread = null;
  let activeController = null;
  let settled = null;
  let settleResolve = null;
  let settledFlag = false;
  let aborted = false;
  let closed = false;
  let turnFailed = false;
  let errorMessage = "";
  let assistantParts = [];
  let usage = null;
  let model = settings.model ?? "";

  /** Resolves the settled promise exactly once, whichever signal arrives first. */
  function settle() {
    if (!settled) {
      settled = new Promise((res) => {
        settleResolve = res;
      });
    }
    return settled;
  }

  function finish() {
    if (settledFlag) return;
    settledFlag = true;
    settleResolve?.(true);
  }

  /**
   * Runs one turn. A fresh Codex instance per turn keeps the child process
   * lifetime equal to the turn's, which is what the SDK does anyway.
   */
  async function runTurn(text) {
    assistantParts = [];
    turnFailed = false;
    errorMessage = "";

    const controller = new AbortController();
    activeController = controller;

    let codex;
    try {
      const Codex = sdk.Codex ?? sdk.default?.Codex;
      if (typeof Codex !== "function") {
        throw new AdapterError("codex_unavailable", "the Codex SDK did not export a Codex class");
      }
      codex = new Codex({
        ...(binary.path ? { codexPathOverride: binary.path } : {}),
        config: baseConfig,
        // Built explicitly: providing `env` stops the SDK inheriting process.env.
        env: childEnv({ extra: hostTools.env }),
      });
      activeThread = resumeThreadId
        ? codex.resumeThread(resumeThreadId, threadOptions)
        : codex.startThread(threadOptions);
    } catch (cause) {
      errorMessage = cause?.message ?? String(cause);
      turnFailed = true;
      finish();
      return;
    }

    emit({ type: "turn.started" });
    const seen = new Map();
    let threadId = resumeThreadId;

    try {
      const { events } = await activeThread.runStreamed(promptForTurn(text), { signal: controller.signal });
      for await (const event of events) {
        switch (event?.type) {
          case "thread.started": {
            threadId = event.thread_id ?? threadId;
            diagnostics.push(`turn thread: ${threadId}`);
            break;
          }
          case "item.completed":
          case "item.updated":
          case "item.started": {
            const item = event.item;
            if (item?.type === "agent_message" && event.type === "item.completed") {
              const body = String(item.text ?? "");
              if (body) {
                assistantParts.push(body);
                emit({ type: "assistant.message", text: body });
              }
            }
            emitForItem(item, emit, seen);
            break;
          }
          case "turn.completed":
            usage = toCanonicalUsage(event.usage, model) ?? usage;
            break;
          case "turn.failed":
            turnFailed = true;
            errorMessage = String(event.error?.message ?? "codex turn failed");
            break;
          case "error":
            errorMessage = String(event.message ?? errorMessage);
            break;
          default:
            break;
        }
      }
    } catch (cause) {
      // An abort surfaces as a thrown error; that is the expected path, so it
      // must not be reported as a failure.
      if (!aborted) {
        turnFailed = true;
        errorMessage = cause?.message ?? String(cause);
      }
    } finally {
      // A turn that yielded nothing at all — a child killed mid-stream, an auth
      // failure before the first frame — must still settle. Leaving it open
      // hangs the assignment forever, which reads to an operator as a frozen
      // bot rather than a failed one.
      if (!aborted && !turnFailed && assistantParts.length === 0 && !errorMessage) {
        turnFailed = true;
        errorMessage = "codex produced no response; the agent process ended unexpectedly";
      }
    }

    // Persist the pointer only now: the turn ran, so the thread exists.
    if (threadId) {
      try {
        await commitPointer(stateDir, conversationId, sessionRef, threadId);
      } catch (cause) {
        log("warn", `could not record codex session pointer: ${cause?.message ?? cause}`);
      }
    }
    activeController = null;
    finish();
  }

  return {
    // A getter, not a copy: the host reads this once when opening, and the
    // settled report must carry the same handle it already recorded.
    get sessionRef() {
      return sessionRef;
    },
    diagnostics,
    async prompt(text) {
      if (settledFlag) throw new AdapterError("turn_finished", "this session already finished its turn");
      if (typeof text !== "string" || text.trim() === "") {
        throw new AdapterError("bad_request", "text is required");
      }
      settle();
      // Acceptance, not completion: the turn continues in the background and is
      // reported through session/settled. Blocking here would hang cancellation.
      void runTurn(text).catch((cause) => {
        errorMessage = cause?.message ?? String(cause);
        turnFailed = true;
        finish();
      });
      return true;
    },
    async wait() {
      if (!settled) return null;
      await settled;
      return this.settleReport();
    },
    settleReport() {
      const reason = normaliseStop({ failed: turnFailed, errorMessage, aborted });
      const text = joinAssistantText(assistantParts);
      return {
        stop_reason: reason,
        text,
        usage: usage ?? undefined,
        model: model || undefined,
        provider: "OpenAI",
        session_ref: sessionRef || undefined,
        error: reason === "stop" ? "" : withHint(errorMessage || text) || undefined,
        evidence: evidenceFor(reason, { threadId: resumeThreadId, usage }),
      };
    },
    async cancel() {
      aborted = true;
      if (!activeController) {
        finish();
        return true;
      }
      try {
        activeController.abort();
      } catch (cause) {
        log("warn", `abort failed: ${cause?.message ?? cause}`);
        // A refused abort means we cannot prove the turn stopped.
        finish();
        return false;
      }
      finish();
      return true;
    },
    async close() {
      if (closed) return;
      closed = true;
      try {
        activeController?.abort();
      } catch (cause) {
        log("warn", `close failed: ${cause?.message ?? cause}`);
      }
    },
  };

  /**
   * Evidence the outcome is trustworthy. Codex has no result frame, so a clean
   * stop is evidenced by usage or assistant text actually having arrived.
   */
  function evidenceFor(reason, { usage: seenUsage, threadId }) {
    const evidence = [];
    if (threadId) evidence.push("thread observed");
    if (seenUsage) evidence.push("usage reported");
    if (reason === "stop") evidence.push("clean stop");
    if (reason === "aborted") evidence.push("abort signalled");
    return evidence;
  }
}

/**
 * Turns Codex's terse failure text into something actionable.
 *
 * "Not logged in" and a bare 401 are what a headless bot reports when the service
 * environment lacks the credentials an interactive shell has, and the message
 * alone gives an operator nothing to act on.
 */
export function withHint(message) {
  const text = String(message ?? "");
  if (!text) return "";
  if (/not logged in|please run `?codex login|incorrect api key|401 unauthorized|missing bearer/i.test(text)) {
    return `${text}: the Earth service environment has no usable Codex credentials. Set ${API_KEY_ENV} (and the provider base_url for a proxy) in the unit's EnvironmentFile.`;
  }
  if (/Codex Exec exited with code 1|status.compiled|turn.failed/i.test(text)) {
    return `${text}: Codex exited before producing a turn. The usual causes are a model the endpoint does not serve (set "model" in config.json) and a provider that cannot speak the Responses API over plain HTTP.`;
  }
  if (/unable to locate codex cli binaries/i.test(text)) {
    return `${text}: the SDK could not find its native binary. Set "cli_path" in config.json to the codex package directory, or install @openai/codex with its optional dependencies.`;
  }
  return text;
}

export default async function createAdapter() {
  return {
    async createSession(ctx) {
      return createCodexSession(ctx);
    },
  };
}
