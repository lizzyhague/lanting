import { proxyEnvironment } from "../proxy.ts";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { readdir, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { AgentFeatures, UsagePart, UsageWindow } from "../../features/index.ts";
import { LocalizedError, localText } from "../../i18n/text.ts";
import { CatalogCache } from "../catalog-cache.ts";
import { EventChannel } from "../event-channel.ts";
import {
  type AgentAdapter,
  type AgentCatalog,
  type AgentEvent,
  type AgentSession,
  type ApprovalAnswer,
  deniedMessage,
  genericTool,
  localizedMode,
  localizedPermission,
  type ModeOption,
  type ModelOption,
  type PermissionOption,
  type SessionOptions,
  type ToolName,
  toolNameOr,
} from "../types.ts";
import { AcpClient, type AcpPermissionRequest, type AcpUpdate } from "./acp-client.ts";

export type GrokAdapterOptions = {
  executable: string;
  /** Root directory where Grok stores sessions; defaults to GROK_HOME, otherwise ~/.grok. */
  grokHome?: string;
  /** Deadline for `grok usage --json`. */
  usageTimeoutMs?: number;
  /** Best-effort context lookups must not hold up a reply or compaction. */
  contextTimeoutMs?: number;
  /** Deadline for `grok sessions delete`. */
  deleteTimeoutMs?: number;
};

/** If the round hasn't ended this long after session/cancel, the Grok process is closed outright. */
const INTERRUPT_TIMEOUT_MS = 10_000;
const EXIT_WAIT_MS = 8_000;
const CLI_EXIT_WAIT_MS = 500;
const DESCENDANT_WAIT_MS = 500;
const KILL_WAIT_MS = 2_000;
const USAGE_TIMEOUT_MS = 20_000;
const CONTEXT_TIMEOUT_MS = 2_000;
const DELETE_TIMEOUT_MS = 30_000;
const MAX_CLI_STDOUT_BYTES = 1024 * 1024;
const MAX_CLI_STDERR_BYTES = 16 * 1024;

/** Grok tools that ask the user a question directly. In the group chat questions go in the reply, so these requests are always cancelled. */
const HUMAN_TOOL_NAMES = new Set(["ask_user_question", "ask_user", "request_user_input", "elicitation"]);

const PERMISSION_ASK = "ask";
const PERMISSION_ACCEPT_EDITS = "acceptEdits";
const PERMISSION_AUTO = "auto";
const PERMISSION_DONT_ASK = "dontAsk";
const ALWAYS_APPROVE = "always-approve";

type ActiveGrokPermission =
  | typeof PERMISSION_ASK
  | typeof PERMISSION_ACCEPT_EDITS
  | typeof PERMISSION_AUTO
  | typeof ALWAYS_APPROVE;

const ACTIVE_PERMISSIONS = new Set<string>([
  PERMISSION_ASK,
  PERMISSION_ACCEPT_EDITS,
  PERMISSION_AUTO,
  ALWAYS_APPROVE,
]);

/**
 * Five permission levels: ask (default), acceptEdits (via --permission-mode acceptEdits),
 * auto (via ACP _meta.autoMode), dontAsk (kept visible but disabled until Grok CLI stops prompting),
 * and always-approve (yoloMode plus automatic allow_once for remaining non-question approvals).
 */
export const GROK_PERMISSIONS: readonly PermissionOption[] = [
  localizedPermission({ id: PERMISSION_ASK, label: localText("permission.ask"), description: localText("permission.grok.ask") }),
  localizedPermission({ id: PERMISSION_ACCEPT_EDITS, label: "Accept edits", description: localText("permission.grok.acceptEdits") }),
  localizedPermission({ id: PERMISSION_AUTO, label: "Auto", description: localText("permission.grok.auto") }),
  localizedPermission({
    id: PERMISSION_DONT_ASK,
    label: localText("permission.grok.dontAskUnavailable"),
    description: localText("permission.grok.dontAsk"),
    disabled: true,
  }),
  localizedPermission({
    id: ALWAYS_APPROVE,
    label: "Always approve",
    description: localText("permission.grok.alwaysApprove"),
    danger: true,
  }),
];

const DEFAULT_MODE = "default";

/** Native session modes applied through ACP session/set_mode independently of permission levels. */
export const GROK_MODES: readonly ModeOption[] = [
  localizedMode({ id: DEFAULT_MODE, label: "Agent", description: localText("mode.grok.default") }),
  localizedMode({ id: "plan", label: "Plan", description: localText("mode.grok.plan") }),
  localizedMode({ id: "ask", label: "Ask", description: localText("mode.grok.ask") }),
];

const ACTIVE_MODES = new Set<string>(GROK_MODES.filter((item) => !item.disabled).map((item) => item.id));
const COMMON_LATEST_FAMILIES = ["claude-opus", "claude-fable"] as const;

export class GrokAdapter implements AgentAdapter {
  readonly kind = "grok";
  /** As in Grok Remote: the Grok process is closed after every round. */
  readonly closeAfterTurn = true;
  readonly features: AgentFeatures = {
    compact: (session) => asOwnSession(session).compact(),
    deleteSession: (nativeId, cwd, useProxy) => this.#deleteSession(nativeId, cwd, useProxy),
    models: async (cwd, useProxy) => (await this.#catalog(cwd, useProxy)).models,
    modes: async (cwd, useProxy) => (await this.#catalog(cwd, useProxy)).modes ?? [],
    permissions: async (cwd, useProxy) => (await this.#catalog(cwd, useProxy)).permissions,
    usage: (request) => this.#usage(request.nativeId, request.cwd, request.useProxy),
  };
  readonly #options: GrokAdapterOptions;
  readonly #catalogs = new CatalogCache();
  readonly #quota = new Map<boolean, Promise<UsagePart[]>>();
  readonly #contexts = new Map<string, number>();
  readonly #onContext = (nativeId: string, percent: number) => this.#contexts.set(nativeId, percent);

  constructor(options: GrokAdapterOptions) {
    this.#options = options;
  }

  /** As in Grok Remote: the model list comes in the initialize response, no session needed. */
  #catalog(cwd: string, useProxy?: boolean): Promise<AgentCatalog> {
    return this.#catalogs.get(String(useProxy), async () => {
      const child = spawnGrok(this.#options.executable, cwd, useProxy, this.#options.grokHome);
      const client = new AcpClient(child);
      try {
        if (child.pid === undefined) throw new Error("Cannot start Grok.");
        return {
          models: modelOptions(await client.initialize()),
          permissions: [...GROK_PERMISSIONS],
          modes: [...GROK_MODES],
        };
      } finally {
        await client.close();
        await terminateGroup(child);
      }
    });
  }

  async #usage(nativeId: string, cwd: string, useProxy?: boolean): Promise<UsagePart[]> {
    const key = useProxy !== false;
    let pending = this.#quota.get(key);
    if (!pending) {
      pending = this.#readQuota(cwd, useProxy).finally(() => {
        if (this.#quota.get(key) === pending) this.#quota.delete(key);
      });
      this.#quota.set(key, pending);
    }
    const quota = await pending;
    return [{ kind: "context", percent: this.#contexts.get(nativeId) ?? null }, ...quota];
  }

  async #readQuota(cwd: string, useProxy?: boolean): Promise<UsagePart[]> {
    try {
      const result = await runGrokCommand(
        this.#options.executable,
        ["usage", "--json"],
        cwd,
        useProxy,
        this.#options.usageTimeoutMs ?? USAGE_TIMEOUT_MS,
        this.#options.grokHome,
      );
      if (result.code !== 0 || result.signal !== null) {
        const detail = (result.stderr || result.stdout).trim();
        throw new Error(detail || `Grok usage exited (${result.signal ?? result.code ?? "unknown"}).`);
      }
      return usageParts(JSON.parse(result.stdout));
    } catch (error) {
      console.error(`Reading the Grok quota failed: ${error instanceof Error ? error.message : String(error)}`);
      return [{ kind: "unavailable" }];
    }
  }

  /**
   * Grok Build 2.x manages sessions through agent-host and exposes `grok sessions delete <id>`.
   * Also cleans up any legacy 1.x session directory left under `<GROK_HOME>/sessions/<group>/<id>`.
   */
  async #deleteSession(nativeId: string, cwd: string, useProxy?: boolean): Promise<void> {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(nativeId) || nativeId.includes("..")) {
      throw new Error(`Malformed Grok session id: ${nativeId}`);
    }
    const result = await runGrokCommand(
      this.#options.executable,
      ["sessions", "delete", nativeId],
      cwd,
      useProxy,
      this.#options.deleteTimeoutMs ?? DELETE_TIMEOUT_MS,
      this.#options.grokHome,
    );
    if (result.code !== 0 || result.signal !== null) {
      const detail = (result.stderr || result.stdout).trim();
      throw new Error(detail || `Deleting the Grok session failed (${result.signal ?? result.code ?? "unknown"}).`);
    }
    const root = path.join(this.#options.grokHome ?? resolveGrokHome(), "sessions");
    for (const group of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      if (!group.isDirectory()) continue;
      const directory = path.join(root, group.name, nativeId);
      const info = await stat(directory).catch(() => null);
      if (info?.isDirectory()) await rm(directory, { recursive: true, force: true });
    }
    this.#contexts.delete(nativeId);
  }

  startSession(options: SessionOptions): Promise<AgentSession> {
    return GrokSession.open(null, options, this.#options, this.#onContext);
  }

  resumeSession(nativeId: string, options: SessionOptions): Promise<AgentSession> {
    return GrokSession.open(nativeId, options, this.#options, this.#onContext);
  }
}

function asOwnSession(session: AgentSession): GrokSession {
  if (!(session instanceof GrokSession)) throw new Error("The session does not belong to Grok Build.");
  return session;
}

type Turn = {
  channel: EventChannel<AgentEvent>;
  /** The current agent_message segment; becomes progress info when the next tool call appears. */
  segment: string;
  /** The group owner has asked to interrupt; the round that ends afterwards counts as interrupted. */
  interrupted: boolean;
};

type ContextListener = (nativeId: string, percent: number) => void;

/**
 * One separate `grok agent stdio` subprocess (in its own process group) per native session.
 * The plain reply is the round's last agent_message; earlier interim text becomes progress info.
 */
class GrokSession implements AgentSession {
  readonly #process: ChildProcessWithoutNullStreams;
  readonly #client: AcpClient;
  readonly #options: SessionOptions;
  readonly #onContext: ContextListener;
  readonly #contextTimeoutMs: number;
  readonly #approvals = new Set<AbortController>();
  #sessionId = "";
  #turn: Turn | null = null;
  #exited = false;
  #stderrTail = "";

  private constructor(
    child: ChildProcessWithoutNullStreams,
    options: SessionOptions,
    onContext: ContextListener,
    contextTimeoutMs: number,
  ) {
    this.#process = child;
    this.#client = new AcpClient(child);
    this.#options = options;
    this.#onContext = onContext;
    this.#contextTimeoutMs = contextTimeoutMs;
    this.#client.on("update", (payload: AcpUpdate) => this.#onUpdate(payload));
    this.#client.on("permission", (request: AcpPermissionRequest) => this.#onPermission(request));
    this.#client.on("stderr", (text: string) => {
      this.#stderrTail = `${this.#stderrTail}\n${text}`.slice(-8_192);
    });
    this.#client.on("exit", () => {
      this.#exited = true;
      for (const controller of this.#approvals) controller.abort();
      this.#finish({ type: "end", outcome: "failed", text: this.#turn?.segment ?? "", error: "The Grok process exited." });
    });
  }

  static async open(
    sessionId: string | null,
    options: SessionOptions,
    adapter: GrokAdapterOptions,
    onContext: ContextListener,
  ): Promise<GrokSession> {
    const permission = resolvePermission(options.settings.permission);
    const mode = resolveMode(options.settings.mode);
    const child = spawnGrok(adapter.executable, options.cwd, options.useProxy, adapter.grokHome, permission);
    const session = new GrokSession(child, options, onContext, adapter.contextTimeoutMs ?? CONTEXT_TIMEOUT_MS);
    const yolo = permission === ALWAYS_APPROVE;
    const auto = permission === PERMISSION_AUTO;
    try {
      if (child.pid === undefined) throw new Error("Cannot start Grok.");
      await session.#client.initialize();
      if (sessionId) {
        await session.#client.sessionResume(sessionId, options.cwd, yolo, auto);
        session.#sessionId = sessionId;
      } else {
        session.#sessionId = await session.#client.sessionNew(options.cwd, yolo, options.systemPrompt, auto);
      }
      // Explicitly apply the target mode (including "default") so resumed sessions don't retain an older mode.
      await session.#client.sessionSetMode(session.#sessionId, mode);
      const { model, effort } = options.settings;
      if (model) await session.#client.sessionSetModel(session.#sessionId, model, effort);
      return session;
    } catch (error) {
      if (session.#stderrTail.trim()) console.error(`Grok stderr: ${session.#stderrTail.trim()}`);
      await session.close();
      throw error;
    }
  }

  get nativeId(): string {
    return this.#sessionId;
  }

  get alive(): boolean {
    return !this.#exited;
  }

  async *send(text: string): AsyncIterable<AgentEvent> {
    if (!this.alive) throw new Error("The Grok process is closed.");
    if (this.#turn) throw new Error("Grok is still handling the previous round.");
    const turn: Turn = { channel: new EventChannel<AgentEvent>(), segment: "", interrupted: false };
    this.#turn = turn;
    void this.#client.sessionPrompt(this.#sessionId, text).then(
      async (result) => {
        const stop = result?.stopReason ?? "end_turn";
        if (turn.interrupted || stop === "cancelled") {
          this.#finish({ type: "end", outcome: "interrupted", text: turn.segment });
        } else if (stop === "end_turn") {
          await this.#recordContext();
          if (this.#turn !== turn) return;
          this.#finish({ type: "end", outcome: turn.interrupted ? "interrupted" : "completed", text: turn.segment });
        } else {
          this.#finish({ type: "end", outcome: "failed", text: turn.segment, error: `Grok ended the round early (${stop}).` });
        }
      },
      (error: unknown) => {
        this.#finish({
          type: "end",
          outcome: turn.interrupted ? "interrupted" : "failed",
          text: turn.segment,
          ...(turn.interrupted ? {} : { error: error instanceof Error ? error.message : String(error) }),
        });
      },
    );
    yield* turn.channel;
  }

  async compact(): Promise<void> {
    if (!this.alive) throw new Error("The Grok process is closed.");
    if (this.#turn) throw new Error("Grok is still handling the previous round.");
    await this.#client.sessionCompact(this.#sessionId);
    await this.#recordContext();
  }

  async #recordContext(): Promise<void> {
    if (!this.alive) return;
    const info = await withTimeout(this.#client.sessionInfo(this.#sessionId), this.#contextTimeoutMs);
    const percent = sessionContextPercent(info);
    if (this.alive && percent !== null) this.#onContext(this.#sessionId, percent);
  }

  async interrupt(): Promise<void> {
    const turn = this.#turn;
    if (!turn) return;
    turn.interrupted = true;
    for (const controller of this.#approvals) controller.abort();
    this.#client.sessionCancel(this.#sessionId);
    const ended = await new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), INTERRUPT_TIMEOUT_MS);
      void (async () => {
        while (this.#turn === turn && this.alive) await new Promise((r) => setTimeout(r, 50));
        clearTimeout(timer);
        resolve(true);
      })();
    });
    if (!ended) {
      this.#finish({ type: "end", outcome: "interrupted", text: turn.segment });
      await this.close();
    }
  }

  async close(): Promise<void> {
    for (const controller of this.#approvals) controller.abort();
    if (this.#sessionId && this.alive) await withTimeout(this.#client.sessionClose(this.#sessionId), 2_000);
    await this.#client.close();
    await terminateGroup(this.#process);
  }

  #finish(event: Extract<AgentEvent, { type: "end" }>): void {
    const turn = this.#turn;
    if (!turn) return;
    this.#turn = null;
    turn.channel.push(event);
    turn.channel.end();
  }

  #onUpdate(payload: AcpUpdate): void {
    const turn = this.#turn;
    if (!turn || payload.sessionId !== this.#sessionId) return;
    const update = payload.update;
    const kind = typeof update.sessionUpdate === "string" ? update.sessionUpdate : "";
    if (kind === "agent_message_chunk") {
      const text = contentText(update.content);
      if (!text) return;
      turn.segment += text;
      turn.channel.push({ type: "text", delta: text });
      return;
    }
    if (kind === "tool_call") {
      const activity = toolActivity(update);
      if (!activity) return;
      if (turn.segment.trim()) turn.channel.push({ type: "activity", activity: { kind: "note", text: turn.segment } });
      turn.segment = "";
      turn.channel.push({ type: "activity", activity });
    }
  }

  #onPermission(request: AcpPermissionRequest): void {
    if (request.sessionId !== this.#sessionId || !this.#turn || this.#turn.interrupted) {
      this.#client.respondPermission(request.rpcId, { outcome: "cancelled" });
      return;
    }
    if (isHumanRequired(request.toolCall)) {
      this.#client.respondPermission(request.rpcId, { outcome: "cancelled" });
      this.#turn.channel.push({
        type: "activity",
        activity: { kind: "denied", ...genericTool("tool.question"), ...deniedMessage(localText("denied.askInReply")) },
      });
      return;
    }
    if (this.#options.settings.permission === ALWAYS_APPROVE) {
      this.#client.respondPermission(request.rpcId, permissionOutcome(request, { decision: "allow", message: "" }));
      return;
    }
    const controller = new AbortController();
    this.#approvals.add(controller);
    const tool = toolActivity(request.toolCall);
    void this.#options.requestApproval({
      ...(tool ? (tool.toolKey ? { toolName: tool.toolName, toolKey: tool.toolKey } : { toolName: tool.toolName })
        : genericTool("tool.action")),
      detail: [tool?.detail, permissionReason(request.toolCall)].filter(Boolean).join("\n"),
    }, controller.signal).then((answer) => {
      this.#approvals.delete(controller);
      this.#client.respondPermission(request.rpcId, permissionOutcome(request, answer));
    });
  }
}

function resolveGrokHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.GROK_HOME?.trim() || path.join(os.homedir(), ".grok");
}

function grokEnvironment(useProxy?: boolean, grokHome?: string): NodeJS.ProcessEnv {
  const env = withoutWebLoginToken(proxyEnvironment(useProxy));
  if (grokHome) env.GROK_HOME = grokHome;
  return env;
}

function resolvePermission(permission: string | null): ActiveGrokPermission {
  if (permission === null) return PERMISSION_ASK;
  if (ACTIVE_PERMISSIONS.has(permission)) return permission as ActiveGrokPermission;
  throw new LocalizedError(localText("error.grokPermissionUnavailable", { permission }));
}

function resolveMode(mode: string | null | undefined): string {
  if (mode === undefined || mode === null) return DEFAULT_MODE;
  if (ACTIVE_MODES.has(mode)) return mode;
  throw new LocalizedError(localText("error.grokModeUnavailable", { mode }));
}

function grokAgentArgs(permission?: ActiveGrokPermission): string[] {
  const prefix = permission === PERMISSION_ACCEPT_EDITS ? ["--permission-mode", PERMISSION_ACCEPT_EDITS] : [];
  return [...prefix, "agent", "--no-leader", "stdio"];
}

function spawnGrok(
  executable: string,
  cwd: string,
  useProxy?: boolean,
  grokHome?: string,
  permission?: ActiveGrokPermission,
): ChildProcessWithoutNullStreams {
  const child = spawn(executable, grokAgentArgs(permission), {
    cwd,
    env: grokEnvironment(useProxy, grokHome),
    stdio: ["pipe", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  }) as ChildProcessWithoutNullStreams;
  // On a failed launch (e.g. wrong path) pid is empty and the caller reports "can't start Grok";
  // without catching the error event, the whole service would exit on an unhandled error.
  child.on("error", (error) => console.error(`Grok process error: ${error.message}`));
  return child;
}

type CommandResult = {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
};

async function existingCwd(cwd: string): Promise<string> {
  return (await stat(cwd).then((info) => info.isDirectory(), () => false)) ? cwd : os.homedir();
}

async function runGrokCommand(
  executable: string,
  args: readonly string[],
  cwd: string,
  useProxy: boolean | undefined,
  timeoutMs: number,
  grokHome?: string,
): Promise<CommandResult> {
  const workdir = await existingCwd(cwd);
  const child = spawn(executable, [...args], {
    cwd: workdir,
    env: grokEnvironment(useProxy, grokHome),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
    windowsHide: true,
  });
  let stdout = "";
  let stderr = "";
  let timer: NodeJS.Timeout | undefined;
  let settled = false;

  try {
    return await new Promise<CommandResult>((resolve, reject) => {
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        reject(error);
      };
      timer = setTimeout(() => fail(new Error(`Grok ${args[0] ?? "command"} timed out.`)), timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        if (stdout.length + chunk.length > MAX_CLI_STDOUT_BYTES) {
          fail(new Error(`Grok ${args[0] ?? "command"} output exceeded limit.`));
          return;
        }
        stdout += chunk;
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        if (stderr.length < MAX_CLI_STDERR_BYTES) {
          stderr = (stderr + chunk).slice(0, MAX_CLI_STDERR_BYTES);
        }
      });
      child.on("error", (error) => fail(error));
      child.on("close", (code, signal) => {
        if (settled) return;
        settled = true;
        resolve({ code, signal, stdout, stderr });
      });
    });
  } finally {
    clearTimeout(timer);
    await terminateGroup(child, CLI_EXIT_WAIT_MS);
  }
}

/** Reads `_meta.modelState.availableModels` from the initialize response, preserving order and tagging common models. */
export function modelOptions(initialize: unknown): ModelOption[] {
  const models = objectField(objectField(objectField(initialize)._meta).modelState).availableModels;
  if (!Array.isArray(models)) return [];
  const parsed = models.flatMap((entry) => {
    const model = objectField(entry);
    if (typeof model.modelId !== "string" || !model.modelId) return [];
    const efforts = objectField(model._meta).reasoningEfforts;
    return [{
      id: model.modelId,
      label: typeof model.name === "string" && model.name ? model.name : model.modelId,
      description: typeof model.description === "string" ? model.description : "",
      efforts: Array.isArray(efforts)
        ? efforts.map((effort) => objectField(effort).id).filter((id): id is string => typeof id === "string" && !!id)
        : [],
    }];
  });
  const commonIds = selectCommonModelIds(parsed.map((model) => model.id));
  return parsed.map((model) => ({
    ...model,
    group: commonIds.has(model.id) ? "common" : "more",
  }));
}

type ParsedVersion = {
  parts: number[];
  /** True when non-version tags or 8-digit calendar dates follow the numeric version. */
  hasSuffix: boolean;
};

function selectCommonModelIds(ids: readonly string[]): Set<string> {
  const common = new Set<string>();
  for (const id of ids) {
    const lower = id.toLowerCase();
    if (lower === "default" || lower === "grok" || lower.startsWith("grok-")) common.add(id);
  }
  for (const family of COMMON_LATEST_FAMILIES) {
    const latest = latestModelIdInFamily(ids, family);
    if (latest) common.add(latest);
  }
  return common;
}

function matchesFamily(id: string, family: string): boolean {
  const lower = id.toLowerCase();
  return lower === family || lower.startsWith(`${family}-`);
}

function parseFamilyVersion(id: string, family: string): ParsedVersion | null {
  const lower = id.toLowerCase();
  if (!lower.startsWith(`${family}-`)) return null;
  const rest = lower.slice(family.length + 1);
  if (!rest) return null;
  const tokens = rest.split(/[.-]/u);
  const parts: number[] = [];
  let index = 0;
  for (; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    // Stop before 8-digit calendar date snapshots (YYYYMMDD) or non-numeric tags.
    if (!/^\d+$/u.test(token) || token.length >= 8) break;
    parts.push(Number(token));
  }
  if (parts.length === 0) return null;
  return { parts, hasSuffix: index < tokens.length };
}

function compareParsedVersion(a: ParsedVersion, b: ParsedVersion): number {
  const length = Math.max(a.parts.length, b.parts.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (a.parts[i] ?? 0) - (b.parts[i] ?? 0);
    if (diff !== 0) return diff;
  }
  // Prefer bare canonical ids over suffixed variants when numeric versions match.
  if (a.hasSuffix !== b.hasSuffix) return a.hasSuffix ? -1 : 1;
  return 0;
}

function latestModelIdInFamily(ids: readonly string[], family: string): string | null {
  const candidates = ids.filter((id) => matchesFamily(id, family));
  if (candidates.length === 0) return null;
  let bestId: string | null = null;
  let bestVersion: ParsedVersion | null = null;
  for (const id of candidates) {
    const parsed = parseFamilyVersion(id, family);
    if (!parsed) continue;
    if (!bestVersion || compareParsedVersion(parsed, bestVersion) > 0) {
      bestId = id;
      bestVersion = parsed;
    }
  }
  return bestId ?? candidates[0]!;
}

/** Parses `grok usage --json` plan quota. Missing percentage stays unknown when period or reset time is present. */
export function usageParts(usage: unknown): UsagePart[] {
  const data = objectField(usage);
  if (typeof data.status === "string" && data.status !== "ok") return [{ kind: "unavailable" }];
  const used = finiteNumber(data.usedPercent);
  const end = timestamp(data.resetsAt);
  const period = typeof data.period === "string" ? data.period.trim() : "";
  if (used === null && end === null && !period) return [{ kind: "unavailable" }];
  const normalized = period.toLowerCase();
  const window: UsageWindow = normalized === "weekly" ? { minutes: 7 * 24 * 60 }
    : normalized === "daily" ? { minutes: 24 * 60 }
    : normalized === "monthly" ? { name: "Monthly" }
    : { name: period || "Grok" };
  return [{
    kind: "quota",
    window,
    left: used === null ? null : 100 - Math.max(0, Math.min(100, used)),
    ...(end === null ? {} : { resetsAt: new Date(end).toISOString() }),
  }];
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function sessionContextPercent(info: unknown): number | null {
  const context = objectField(objectField(objectField(info).result).context);
  return contextPercent(context.used, context.total, context.usagePct);
}

function contextPercent(usedValue: unknown, totalValue: unknown, fallbackValue: unknown): number | null {
  const used = finiteNumber(usedValue);
  const total = finiteNumber(totalValue);
  // Persisted signals can contain zero defaults before the context size is known.
  if (total !== null && total <= 0) return null;
  if (used !== null && used >= 0 && total !== null) return Math.min(100, used / total * 100);
  const percent = finiteNumber(fallbackValue);
  return percent !== null && percent >= 0 ? Math.min(100, percent) : null;
}

function timestamp(value: unknown): number | null {
  if (typeof value !== "string" || !value.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function permissionOutcome(
  request: AcpPermissionRequest,
  answer: ApprovalAnswer,
): { outcome: "cancelled" } | { outcome: "selected"; optionId: string } {
  // Only one-time allow or reject; no long-term grant rules are created.
  const pick = (kind: string, pattern: RegExp) =>
    request.options.find((option) => option.kind === kind) ??
    request.options.find((option) => pattern.test(option.optionId) && !/always/i.test(option.optionId));
  const option = answer.decision === "allow" ? pick("allow_once", /allow/i) : pick("reject_once", /reject|deny/i);
  return option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" };
}

/** Progress info details are taken from the command, then path-like arguments, then the search term. */
const DETAIL_KEYS = [
  "command",
  "path",
  "file_path",
  "target_file",
  "target_directory",
  "filename",
  "output_file",
  "uri",
  "resource_uri",
  "href",
  "url",
  "pattern",
  "query",
  "keyword",
  "keywords",
];

/** Condenses an ACP tool_call into one line of progress info. */
export function toolActivity(toolCall: Record<string, unknown>): ({ kind: "tool"; detail: string } & ToolName) | null {
  const toolKind = typeof toolCall.kind === "string" ? toolCall.kind : "";
  if (toolKind === "think") return null;
  const title = typeof toolCall.title === "string" && toolCall.title.trim() ? toolCall.title.trim() : "";
  const input = objectField(toolCall.rawInput);
  const detail = DETAIL_KEYS
    .map((key) => input[key])
    .find((value): value is string => typeof value === "string" && value.trim().length > 0) ?? "";
  return {
    kind: "tool",
    ...toolNameOr(title || toolKind, "tool.generic"),
    detail: detail === title ? "" : detail.replaceAll(/\s+/gu, " ").trim().slice(0, 240),
  };
}

function permissionReason(toolCall: Record<string, unknown>): string {
  const input = objectField(toolCall.rawInput);
  const tool = objectField(objectField(toolCall._meta)["x.ai/tool"]);
  const description = input.description ?? objectField(tool.input).description;
  return typeof description === "string" ? description.slice(0, 600) : "";
}

function isHumanRequired(toolCall: Record<string, unknown>): boolean {
  const tool = objectField(objectField(toolCall._meta)["x.ai/tool"]);
  return [toolCall.name, toolCall.toolName, tool.name, toolCall.title].some((candidate) =>
    typeof candidate === "string" &&
    HUMAN_TOOL_NAMES.has(candidate.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, ""))
  );
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  const text = objectField(content).text;
  return typeof text === "string" ? text : "";
}

function objectField(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The CLI has no use for the web login token; keeping it would only give every tool subprocess control of the web side.
 * Claude's long-lived OAuth token isn't handed to other CLIs or their tool subprocesses either.
 */
function withoutWebLoginToken(environment: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const childEnvironment = { ...environment };
  delete childEnvironment.ACCESS_TOKEN;
  delete childEnvironment.CLAUDE_CODE_OAUTH_TOKEN;
  return childEnvironment;
}

function processGroupAlive(pid: number): boolean {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

async function waitForGroupExit(child: ChildProcess, pid: number, graceMs: number): Promise<boolean> {
  let deadline = Date.now() + graceMs;
  let mainExitedAt: number | null = null;
  for (;;) {
    const mainExited = child.exitCode !== null || child.signalCode !== null;
    if (mainExited && !processGroupAlive(pid)) return true;
    if (mainExited && mainExitedAt === null) {
      mainExitedAt = Date.now();
      deadline = Math.min(deadline, mainExitedAt + DESCENDANT_WAIT_MS);
    }
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** SIGTERM the whole process group first, then SIGKILL if the process or any group descendant remains alive. */
async function terminateGroup(child: ChildProcess, graceMs = EXIT_WAIT_MS): Promise<void> {
  const pid = child.pid;
  if (pid === undefined) return;
  const mainExited = child.exitCode !== null || child.signalCode !== null;
  if (mainExited && !processGroupAlive(pid)) return;
  const signal = (name: NodeJS.Signals) => {
    try {
      process.kill(-pid, name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
        try {
          child.kill(name);
        } catch {
          // The process is already gone.
        }
      }
    }
  };
  signal("SIGTERM");
  if (await waitForGroupExit(child, pid, graceMs)) return;
  signal("SIGKILL");
  await waitForGroupExit(child, pid, KILL_WAIT_MS);
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.catch(() => undefined),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
