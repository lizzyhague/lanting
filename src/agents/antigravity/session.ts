import type { AgentEvent, AgentSession, SessionOptions } from "../types.ts";
import { AcpClient } from "./client.ts";
import { parseConfigOptions } from "./models.ts";
import { AgyError, isObject, type AgyOptions } from "./process.ts";
import { validNativeId } from "./queries.ts";
import { applySettings, type Config } from "./settings.ts";
import { Turn } from "./turn.ts";

type Context = { used: number; max: number };
export type ConversationState = { model: string; context: Context | null };
export type AntigravitySessionOptions = SessionOptions & { nativeId: string | null };
type ProcessOptions = AgyOptions & { additionalDirectories: readonly string[] };

/** One ACP process per active group session; native IDs survive process shutdown. */
export class AntigravitySession implements AgentSession {
  readonly #process: ProcessOptions;
  readonly #options: AntigravitySessionOptions;
  readonly #observe: (config: Config) => void;
  readonly #release: () => void;
  readonly #stateFor: (id: string, model: string) => ConversationState;
  #state?: ConversationState;
  #openingContext: { id: string; context: Context } | undefined;
  #client: AcpClient | undefined;
  #nativeId: string | null = null;
  #turn: Turn | undefined;
  #closing?: Promise<void>;

  constructor(process: ProcessOptions, options: AntigravitySessionOptions, observe: (config: Config) => void,
    stateFor: (id: string, model: string) => ConversationState, release: () => void) {
    this.#process = process;
    this.#options = options;
    this.#observe = observe;
    this.#release = release;
    this.#stateFor = stateFor;
  }

  #connect() {
    const options = this.#options;
    return new AcpClient({
      ...this.#process,
      ...(options.useProxy === undefined ? {} : { useProxy: options.useProxy }),
      args: this.#process.additionalDirectories.flatMap(directory => ["--add-dir", directory]),
      onNotification: (method, params) => {
        if (method !== "session/update" || !isObject(params.update)) return;
        const expected = this.#nativeId ?? options.nativeId;
        if (expected && params.sessionId !== expected) return;
        const { sessionUpdate, used, size } = params.update;
        if (sessionUpdate === "usage_update" && typeof params.sessionId === "string" &&
            typeof used === "number" && typeof size === "number" &&
            Number.isSafeInteger(used) && used >= 0 && Number.isSafeInteger(size) && size > 0) {
          const context = { used, max: size };
          if (this.#state) this.#state.context = context;
          else this.#openingContext = { id: params.sessionId, context };
        }
        this.#turn?.update(params.update);
      },
      onPermission: async (params, signal) => {
        if (params.sessionId !== this.#nativeId || !this.#turn) return null;
        return this.#turn.permission(params, this.#options, signal);
      },
    });
  }

  get nativeId() { return this.#nativeId; }
  get alive() { return !this.#closing && !!this.#client && !this.#client.closed; }

  async open() {
    if (this.#closing) throw new AgyError("closed");
    const { nativeId, cwd, systemPrompt } = this.#options;
    this.#client = this.#connect();
    await this.#client.initialize();
    const result = await this.#client.request(nativeId ? "session/resume" : "session/new", {
      cwd, mcpServers: [], ...(nativeId ? { sessionId: nativeId } : {}),
      _meta: { antigravity: { systemPrompt: { append: systemPrompt.trim() } } },
    });
    if (!isObject(result)) throw new AgyError("incompatible");
    const id = result.sessionId ?? nativeId;
    if (!validNativeId(id) || (nativeId && id !== nativeId)) throw new AgyError("missing");
    this.#nativeId = id;
    const initial = parseConfigOptions(result.configOptions);
    const config = await applySettings(this.#client, id, initial, this.#options.settings, this.#observe);
    this.#state = this.#stateFor(id, config.model.currentValue);
    // Usage may arrive before the response containing the new session ID.
    if (this.#openingContext?.id === id && initial.model.currentValue === config.model.currentValue) {
      this.#state.context = this.#openingContext.context;
    }
    this.#openingContext = undefined;
  }

  async *send(text: string): AsyncIterable<AgentEvent> {
    if (!this.alive || !this.#client || !this.#nativeId || !this.#state) throw new AgyError("closed");
    if (this.#turn) throw new AgyError("busy");
    if (/^\s*\/compact(?:\s|$)/u.test(text)) throw new AgyError("unsupported");
    const turn = this.#turn = new Turn();
    let rejected: unknown;
    let finished = false;
    const done = this.#client.request("session/prompt", {
      sessionId: this.#nativeId, prompt: [{ type: "text", text }],
    }).then(result => {
      finished = true;
      turn.finish(result);
    }, error => {
      finished = true;
      const kind = error instanceof AgyError ? error.kind : "rpc";
      if (kind !== "cancelled" && kind !== "closed") console.error(`Antigravity prompt failed (${kind}).`);
      if (!turn.accepted && error instanceof AgyError && error.kind !== "cancelled") rejected = error;
      turn.finish(null, error);
    });
    try {
      for await (const event of turn.events) {
        if (rejected) throw rejected;
        yield event;
      }
    } finally {
      if (!finished) await this.interrupt();
      await done;
      this.#turn = undefined;
    }
  }

  async interrupt() {
    if (this.#turn && this.#nativeId) this.#client?.cancel(this.#nativeId);
  }

  close() {
    return this.#closing ??= (this.#client?.close() ?? Promise.resolve()).finally(this.#release);
  }
}
