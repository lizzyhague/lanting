import { setTimeout as delay } from "node:timers/promises";
import type { UsagePart } from "../../features/index.ts";
import { englishText, localText } from "../../i18n/text.ts";
import { EventChannel } from "../event-channel.ts";
import {
  type AgentEvent, type AgentSession, type SessionOptions, type ToolName,
  deniedMessage, genericTool, toolNameOr,
} from "../types.ts";
import { KapClient, type KapEvent, type KapSubscription } from "./kap-client.ts";
import { isRecord, KapError } from "./local-service.ts";

const LOGIN_REQUIRED = localText("error.kimiLogin");
const CANCEL_TIMEOUT = 10_000;

type Turn = {
  channel: EventChannel<AgentEvent>;
  approvals: Map<string, AbortController>;
  tools: Map<string, ToolActivity>;
  id?: string;
  assistantId?: string;
  assistantStart: number;
  segment: string;
  interrupted: boolean;
  posted: Promise<void>;
};

type UsageListener = (id: string, parts: UsagePart[]) => void;
type ToolActivity = ToolName & { kind: "tool"; detail: string };

type Compaction = {
  started: boolean;
  result?: Record<string, unknown>;
  failure?: Error;
  done: PromiseWithResolvers<void>;
  controller: AbortController;
};

export function loginRequired(error: unknown): boolean {
  return (error instanceof KapError && (error.status === 401 || error.code === 40101))
    || (error instanceof Error && /authentication required|not logged in|kimi login|unauthorized/iu.test(error.message));
}

export class KimiSession implements AgentSession {
  readonly nativeId: string;
  readonly #client: KapClient;
  readonly #options: SessionOptions;
  readonly #usage: UsageListener;
  #subscription?: KapSubscription;
  #turn: Turn | null = null;
  #compacting = false;
  #compaction: Compaction | undefined;
  #closed = false;
  #cleanup?: Promise<unknown>;

  private constructor(client: KapClient, id: string, options: SessionOptions, usage: UsageListener) {
    this.nativeId = id;
    this.#client = client;
    this.#options = options;
    this.#usage = usage;
  }

  static async open(client: KapClient, id: string, options: SessionOptions, usage: UsageListener): Promise<KimiSession> {
    const session = new KimiSession(client, id, options, usage);
    session.#subscription = await client.subscribe(id, (event) => session.#onEvent(event));
    void session.#subscription.closed.then((error) => {
      if (error && session.#turn) session.#fail(session.#turn, error);
      if (error) session.#abortCompaction(error);
    });
    return session;
  }

  get alive(): boolean {
    return !this.#closed && this.#client.service.running && !!this.#subscription?.connected;
  }

  #requireIdle(): void {
    if (!this.alive) throw new Error("The Kimi connection is closed.");
    if (this.#turn) throw new Error("Kimi is still handling the previous round.");
    if (this.#compaction || this.#compacting) throw new Error("Kimi is already compacting.");
  }

  async compact(timeoutMs = 120_000): Promise<void> {
    this.#requireIdle();
    // KAP can emit the start and completion events before the POST response arrives.
    const done = Promise.withResolvers<void>();
    const controller = new AbortController();
    this.#compaction = { started: false, done, controller };
    const timer = setTimeout(() => {
      this.#abortCompaction(this.#compaction?.failure ?? new Error("Timed out waiting for Kimi to confirm compaction."));
    }, timeoutMs);
    try {
      await Promise.all([done.promise, this.#client.compact(this.nativeId, controller.signal)]);
    } finally {
      clearTimeout(timer);
      controller.abort();
      this.#compaction = undefined;
    }
  }

  #abortCompaction(error: Error): void {
    this.#compaction?.done.reject(error);
    this.#compaction?.controller.abort(error);
  }

  async *send(text: string): AsyncIterable<AgentEvent> {
    this.#requireIdle();
    const turn: Turn = {
      channel: new EventChannel(), approvals: new Map(), tools: new Map(),
      assistantStart: 0, segment: "", interrupted: false,
      posted: this.#client.send(this.nativeId, text),
    };
    this.#turn = turn;
    void turn.posted.catch((error) => this.#fail(turn, error));
    yield* turn.channel;
  }

  async interrupt(): Promise<void> {
    const turn = this.#turn;
    if (!turn) return;
    turn.interrupted = true;
    this.#clearApprovals(turn);
    // A cancel sent before the prompt is accepted could miss it entirely.
    const signal = AbortSignal.timeout(CANCEL_TIMEOUT);
    try {
      await Promise.race([turn.posted, delay(CANCEL_TIMEOUT, undefined, { signal, ref: false })]);
      if (this.#turn !== turn) return;
      await this.#client.cancel(this.nativeId, signal);
      while (this.#turn === turn) await delay(25, undefined, { signal });
    } catch (error) {
      this.#fail(turn, error);
    }
  }

  async close(): Promise<void> {
    this.#closed = true;
    this.#abortCompaction(new Error("Kimi session closed during compaction."));
    await this.interrupt();
    this.#subscription?.close();
    await this.#cleanup;
    if (this.#client.service.running) await this.#client.settleBackground(this.nativeId);
  }

  #clearApprovals(turn: Turn): void {
    for (const controller of turn.approvals.values()) controller.abort();
    turn.approvals.clear();
  }

  #finish(turn: Turn, outcome: "completed" | "interrupted" | "failed", error?: unknown): void {
    if (this.#turn !== turn) return;
    this.#turn = null;
    this.#clearApprovals(turn);
    if (turn.interrupted) outcome = "interrupted";
    const failure = loginRequired(error)
      ? { error: englishText(LOGIN_REQUIRED), errorText: LOGIN_REQUIRED }
      : { error: error instanceof Error ? error.message : "Kimi failed to complete the turn." };
    turn.channel.push({ type: "end", outcome, text: turn.segment, ...(outcome === "failed" ? failure : {}) });
    turn.channel.end();
  }

  #fail(turn: Turn, error: unknown): void {
    if (this.#turn !== turn) return;
    this.#closed = true;
    // A dropped subscription may leave KAP running a turn with no one to handle approvals.
    if (this.#client.service.running) {
      this.#cleanup = this.#client.cancel(this.nativeId, AbortSignal.timeout(CANCEL_TIMEOUT)).catch(() => {});
    }
    this.#finish(turn, "failed", error);
  }

  #onEvent(event: KapEvent): void {
    if (event.type === "agent" && typeof event.compacting === "boolean") this.#compacting = event.compacting;
    if (event.type === "context") {
      const { context_tokens: used, max_context_tokens: size } = event;
      if (typeof used === "number" && typeof size === "number" && size > 0) {
        this.#usage(this.nativeId, [{ kind: "context", percent: Math.max(0, Math.min(100, used / size * 100)) }]);
      }
      return;
    }
    if (this.#compaction) {
      this.#onCompaction(this.#compaction, event);
      return;
    }
    const turn = this.#turn;
    if (!turn) return;
    if (event.type === "turn.started" || event.type === "turn.ended") {
      const summary = event.turn;
      if (!isRecord(summary) || summary.kind === "system" || typeof summary.turn_id !== "string") return;
      if (event.type === "turn.started") {
        turn.id ??= summary.turn_id;
      } else if (turn.id === summary.turn_id) {
        const outcome = summary.outcome;
        const detail = isRecord(summary.error) ? summary.error.message : undefined;
        this.#finish(turn, outcome === "completed" || outcome === "interrupted" ? outcome : "failed",
          typeof detail === "string" ? new Error(detail) : undefined);
      }
      return;
    }
    if (event.turn_id && turn.id && event.turn_id !== turn.id) return;
    if (event.type === "interaction") {
      this.#interaction(turn, event);
    } else if (event.type === "item.delta") {
      if (turn.assistantId && event.item_id === turn.assistantId && event.field === "text" && typeof event.delta === "string") {
        this.#text(turn, event.delta);
      }
    } else if (["item.started", "item.updated", "item.ended"].includes(event.type) && isRecord(event.item)) {
      const item = event.item;
      if (typeof item.item_id !== "string") return;
      if (item.type === "assistant_message") {
        if (turn.assistantId !== item.item_id) {
          turn.assistantId = item.item_id;
          turn.assistantStart = turn.segment.length;
        }
        if (typeof item.text === "string" && item.text) {
          const current = turn.segment.slice(turn.assistantStart);
          if (item.text.startsWith(current)) this.#text(turn, item.text.slice(current.length));
          else turn.segment = turn.segment.slice(0, turn.assistantStart) + item.text;
        }
      } else if (item.type === "tool_call") {
        this.#tool(turn, item.item_id, item);
      }
    }
  }

  #onCompaction(compaction: Compaction, event: KapEvent): void {
    const { done } = compaction;
    if (event.type === "notice" && event.level === "error") {
      const message = event.detail || event.title;
      compaction.failure = new Error(typeof message === "string" ? message : "Kimi compaction failed.");
      if (!compaction.started) done.reject(compaction.failure);
    } else if (event.type === "turn.ended" && isRecord(event.turn) && event.turn.kind === "system"
      && (event.turn.outcome === "failed" || event.turn.outcome === "interrupted")) {
      compaction.failure ??= new Error("Kimi did not complete compaction.");
      if (!compaction.started) done.reject(compaction.failure);
    } else if (["item.started", "item.updated", "item.ended"].includes(event.type)
      && isRecord(event.item) && event.item.type === "system" && event.item.kind === "compaction"
      && event.item.trigger !== "auto") {
      compaction.result = event.item;
    } else if (event.type === "agent") {
      if (event.compacting === true) compaction.started = true;
      // An initial idle snapshot alone cannot confirm completion.
      if (event.compacting !== false || !(compaction.started || compaction.result)) return;
      const item = compaction.result;
      if (compaction.failure) {
        done.reject(compaction.failure);
      } else if (item && (item.status !== "ended" || item.outcome === "failed" || item.outcome === "interrupted")) {
        done.reject(new Error("Kimi did not complete compaction."));
      } else {
        done.resolve();
      }
    }
  }

  #text(turn: Turn, delta: string): void {
    if (!delta) return;
    turn.segment += delta;
    turn.channel.push({ type: "text", delta });
  }

  #tool(turn: Turn, id: string, item: Record<string, unknown>): void {
    const previous = turn.tools.get(id);
    const tool = toolActivity(typeof item.name === "string" ? item.name : previous?.toolName ?? "", item.input);
    if (previous && !tool.detail) tool.detail = previous.detail;
    if (previous?.toolName === tool.toolName && previous.detail === tool.detail) return;
    turn.tools.set(id, tool);
    const activity = { ...tool, toolCallId: id };
    if (previous) {
      turn.channel.push({ type: "activity.update", toolCallId: id, activity });
    } else {
      if (turn.segment.trim()) turn.channel.push({ type: "activity", activity: { kind: "note", text: turn.segment } });
      turn.segment = "";
      delete turn.assistantId;
      turn.channel.push({ type: "activity", activity });
    }
  }

  #interaction(turn: Turn, event: KapEvent): void {
    const id = event.interaction_id;
    if (typeof id !== "string") return;
    if (event.status === "ended") {
      turn.approvals.get(id)?.abort();
      turn.approvals.delete(id);
      return;
    }
    if (turn.interrupted || turn.approvals.has(id) || !isRecord(event.request)) return;
    const controller = new AbortController();
    turn.approvals.set(id, controller);
    const request = event.request;
    if (event.kind === "question" && Array.isArray(request.questions)) {
      const ids = request.questions.map((q: unknown) => isRecord(q) ? q.id : undefined);
      if (!ids.length || !ids.every((id): id is string => typeof id === "string" && !!id)
        || new Set(ids).size !== ids.length) {
        this.#fail(turn, new Error("Invalid Kimi question identifiers."));
        return;
      }
      turn.channel.push({ type: "activity", activity: {
        kind: "denied", ...genericTool("tool.question"), ...deniedMessage(localText("denied.askInReply")),
      } });
      void this.#client.skip(this.nativeId, id, ids).catch((error) => {
        if (!controller.signal.aborted) this.#fail(turn, error);
      });
      return;
    }
    if (event.kind !== "approval" || typeof request.tool_name !== "string") {
      this.#fail(turn, new Error("Unsupported Kimi interaction."));
      return;
    }
    const { kind: _kind, ...ask } = toolActivity(request.tool_name, request.tool_input_display);
    if (!ask.detail && typeof request.action === "string") ask.detail = request.action.slice(0, 240);
    const answer = this.#options.settings.permission === "always-approve"
      ? Promise.resolve(true)
      : this.#options.requestApproval(ask, controller.signal).then((value) => value.decision === "allow", () => false);
    void answer.then(async (allow) => {
      if (!controller.signal.aborted) await this.#client.approve(this.nativeId, id, allow ? "approved" : "rejected");
    }).catch((error) => {
      if (!controller.signal.aborted) this.#fail(turn, error);
    });
  }
}

export function toolActivity(name: string, input: unknown): ToolActivity {
  if (typeof input === "string") {
    try { input = JSON.parse(input); } catch { /* KAP also sends plain text descriptions. */ }
  }
  const fields = isRecord(input) ? input : {};
  const value = (keys: string[]) => keys.map((key) => fields[key])
    .find((entry): entry is string => typeof entry === "string" && entry.trim().length > 0)?.trim() ?? "";
  const command = value(["command", "cmd"]);
  const path = value(["path", "file_path", "absolute_path", "file", "directory"]);
  const query = value(["pattern", "query", "regex", "glob"]);
  const detail = (command || [query, path].filter(Boolean).join(" · ") || (typeof input === "string" ? input : ""))
    .replaceAll(/\s+/gu, " ").trim().slice(0, 240);
  return { kind: "tool", ...toolNameOr(name.toLowerCase() === "bash" ? "bash" : name, "tool.generic"), detail };
}
