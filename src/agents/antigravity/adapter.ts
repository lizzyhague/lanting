import { proxyAvailable } from "../proxy.ts";
import type { AgentFeatures, UsagePart, UsageRequest } from "../../features/index.ts";
import type { AgentAdapter, SessionOptions } from "../types.ts";
import { reconcileModels } from "./models.ts";
import { AgyError, agyEnvironment, type AgyOptions } from "./process.ts";
import { AgyQueries, deleteConversation, validNativeId } from "./queries.ts";
import { AntigravitySession, type ConversationState } from "./session.ts";
import { permissions, type Config } from "./settings.ts";

export type AntigravityAdapterOptions = Omit<AgyOptions, "cwd"> & {
  additionalDirectories?: readonly string[];
  /** Shortened by tests for query timeout and shutdown checks. */
  queryTimeoutMs?: number;
};

export class AntigravityAdapter implements AgentAdapter {
  readonly kind = "antigravity";
  readonly closeAfterTurn = true;
  readonly features: AgentFeatures = {
    models: (cwd, useProxy) => this.#models(cwd, useProxy),
    permissions: async (cwd, useProxy) => {
      if (this.#closed) throw new AgyError("closed");
      return permissions(this.#configs.get(this.#configKey(cwd, useProxy)));
    },
    usage: request => this.#usage(request),
    deleteSession: (id, cwd, useProxy) => this.#deleteSession(id, cwd, useProxy),
  };
  readonly #options: Omit<AgyOptions, "cwd">;
  readonly #additionalDirectories: readonly string[];
  readonly #queryTimeoutMs: number | undefined;
  readonly #queries = new Map<string, AgyQueries>();
  readonly #configs = new Map<string, Config>();
  readonly #conversations = new Map<string, ConversationState>();
  readonly #sessions = new Set<AntigravitySession>();
  #closed = false;
  #closing?: Promise<void>;

  constructor({ additionalDirectories = [], queryTimeoutMs, ...options }: AntigravityAdapterOptions) {
    this.#options = options;
    this.#additionalDirectories = [...additionalDirectories];
    this.#queryTimeoutMs = queryTimeoutMs;
  }

  #configKey(cwd: string, useProxy?: boolean) {
    const channel = proxyAvailable(agyEnvironment(useProxy, this.#options.environment));
    return channel + "\0" + cwd;
  }

  #queriesFor(cwd: string) {
    if (this.#closed) throw new AgyError("closed");
    let queries = this.#queries.get(cwd);
    if (!queries) {
      queries = new AgyQueries({ ...this.#options, cwd }, this.#queryTimeoutMs);
      this.#queries.set(cwd, queries);
    }
    return queries;
  }

  async #models(cwd: string, useProxy?: boolean) {
    const candidates = await this.#queriesFor(cwd).models(useProxy);
    const config = this.#configs.get(this.#configKey(cwd, useProxy));
    return config ? reconcileModels(candidates, config) : candidates;
  }

  async #usage({ nativeId, cwd, useProxy, model }: UsageRequest): Promise<UsagePart[]> {
    const queries = this.#queriesFor(cwd);
    const state = this.#conversations.get(nativeId);
    const id = model ?? state?.model;
    let label = this.#configs.get(this.#configKey(cwd, useProxy))?.model.options.find(o => o.value === id)?.name;
    if (id && !label) {
      const catalog = await queries.models(useProxy).catch(() => []);
      label = catalog.find(o => o.id === id)?.label;
    }
    const quota = await queries.usage(useProxy, id, label).catch(() => [{ kind: "unavailable" } as const]);
    const context = state?.context;
    const percent = context ? Math.min(100, context.used * 100 / context.max) : null;
    return [{ kind: "context", percent }, ...quota];
  }

  startSession(options: SessionOptions) { return this.#openSession(null, options); }
  resumeSession(nativeId: string, options: SessionOptions) { return this.#openSession(nativeId, options); }

  async #openSession(nativeId: string | null, options: SessionOptions) {
    if (this.#closed) throw new AgyError("closed");
    if (nativeId !== null && !validNativeId(nativeId)) throw new AgyError("missing");
    const key = this.#configKey(options.cwd, options.useProxy);
    const session = new AntigravitySession({ ...this.#options, cwd: options.cwd, additionalDirectories: this.#additionalDirectories },
      { ...options, nativeId }, config => this.#configs.set(key, config),
      (id, model) => {
        let state = this.#conversations.get(id);
        if (!state) {
          state = { model, context: null };
          this.#conversations.set(id, state);
        }
        if (state.model !== model) {
          state.model = model;
          state.context = null;
        }
        return state;
      }, () => this.#sessions.delete(session));
    this.#sessions.add(session);
    try {
      await session.open();
      return session;
    } catch (error) {
      const kind = error instanceof AgyError ? error.kind : "unknown";
      if (kind !== "cancelled" && kind !== "closed") {
        console.error(`Antigravity session ${nativeId === null ? "start" : "resume"} failed (${kind}).`);
      }
      await session.close();
      if (nativeId === null && session.nativeId) {
        try {
          await deleteConversation({ ...this.#options, cwd: options.cwd }, options.useProxy, session.nativeId);
        } catch {
          // Preserve the original opening failure when cleanup cannot complete.
        }
        this.#conversations.delete(session.nativeId);
      }
      throw error;
    }
  }

  async #deleteSession(nativeId: string, cwd: string, useProxy?: boolean) {
    if (this.#closed) throw new AgyError("closed");
    if ([...this.#sessions].some(session => session.nativeId === nativeId)) throw new AgyError("busy");
    await deleteConversation({ ...this.#options, cwd }, useProxy, nativeId);
    this.#conversations.delete(nativeId);
  }

  close(): Promise<void> {
    this.#closed = true;
    return this.#closing ??= Promise.all([...this.#queries.values(), ...this.#sessions].map(resource => resource.close()))
      .then(() => { this.#conversations.clear(); this.#configs.clear(); this.#queries.clear(); });
  }
}
