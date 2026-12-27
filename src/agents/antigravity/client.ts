import { AgyError, AgyProcess, classifyError, isObject, type AgyOptions } from "./process.ts";

type Json = Record<string, unknown>;
type Id = number | string;
type RequestOptions = { signal?: AbortSignal; timeoutMs?: number };
type ClientOptions = AgyOptions & {
  useProxy?: boolean;
  args?: readonly string[];
  onNotification?: (method: string, params: Json) => void;
  /** Return a selected option ID, or null to cancel. */
  onPermission?: (params: Json, signal: AbortSignal) => Promise<string | null>;
};
type Pending = {
  sessionId?: string;
  finish: (error: AgyError | null, result?: unknown) => void;
};

export class AcpClient {
  readonly #process: AgyProcess;
  readonly #onNotification: ClientOptions["onNotification"];
  readonly #onPermission: ClientOptions["onPermission"];
  readonly #pending = new Map<number, Pending>();
  readonly #approvals = new Map<Id, { sessionId: string; controller: AbortController }>();
  #next = 1;
  #buffer = "";
  #failure?: AgyError;
  #closing?: Promise<void>;

  constructor(options: ClientOptions) {
    this.#onNotification = options.onNotification;
    this.#onPermission = options.onPermission;
    const proc = this.#process = new AgyProcess(options, options.useProxy, ["acp", ...(options.args ?? [])]);
    proc.child.stdout.on("data", (chunk: string) => this.#receive(chunk));
    // A live process can close stdout, and a dead one's tools can hold its pipes open.
    const disconnected = () => setTimeout(() => this.#fail(proc.failure()), 30).unref();
    proc.child.stdout.once("end", disconnected);
    proc.child.once("exit", disconnected);
    void proc.result.then(error => this.#fail(error ?? proc.failure()));
  }

  get closed() { return this.#failure !== undefined; }

  async initialize(options?: RequestOptions) {
    try {
      const result = await this.request("initialize", {
        protocolVersion: 1,
        clientInfo: { name: "lanting", title: "lanting", version: "0.1.0" },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, options);
      if (!isObject(result) || result.protocolVersion !== 1) throw new AgyError("incompatible");
      return result;
    } catch (error) {
      await this.close();
      throw error;
    }
  }

  request(method: string, params: Json, options: RequestOptions = {}): Promise<unknown> {
    if (this.#failure) return Promise.reject(this.#failure);
    const { signal, timeoutMs = method === "session/prompt" ? 0 : 30_000 } = options;
    if (signal?.aborted) return Promise.reject(new AgyError("cancelled"));
    const id = this.#next++;
    const sessionId = method === "session/prompt" && typeof params.sessionId === "string" ? params.sessionId : undefined;
    return new Promise((resolve, reject) => {
      const finish = (error: AgyError | null, result?: unknown) => {
        if (!this.#pending.delete(id)) return;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (sessionId) this.#cancelApprovals(sessionId);
        if (error) reject(error);
        else resolve(result);
      };
      const interrupt = (reason: "timeout" | "cancelled") => {
        if (sessionId) this.#write({ method: "session/cancel", params: { sessionId } });
        finish(new AgyError(reason));
      };
      const abort = () => interrupt("cancelled");
      const timer = timeoutMs > 0 ? setTimeout(() => interrupt("timeout"), timeoutMs) : undefined;
      signal?.addEventListener("abort", abort, { once: true });
      this.#pending.set(id, { finish, ...(sessionId ? { sessionId } : {}) });
      this.#write({ id, method, params });
    });
  }

  cancel(sessionId: string) {
    if (this.closed) return;
    this.#write({ method: "session/cancel", params: { sessionId } });
    this.#cancelApprovals(sessionId);
    for (const pending of this.#pending.values()) {
      if (pending.sessionId === sessionId) pending.finish(new AgyError("cancelled"));
    }
  }

  #write(message: Json) {
    try {
      const line = JSON.stringify({ jsonrpc: "2.0", ...message }).replaceAll("\u2028", "\\u2028").replaceAll("\u2029", "\\u2029");
      this.#process.child.stdin.write(line + "\n");
    } catch {
      this.#fail(new AgyError("rpc"));
    }
  }

  #receive(chunk: string) {
    if (this.closed) return;
    // Split only at LF. Unicode line and paragraph separators are valid in a JSON string.
    this.#buffer += chunk;
    let end: number;
    while (!this.closed && (end = this.#buffer.indexOf("\n")) >= 0) {
      const line = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 1);
      let message: unknown;
      try { message = JSON.parse(line); } catch { continue; }
      if (!isObject(message) || message.jsonrpc !== "2.0") continue;
      const { method, id, params, result, error } = message;
      if (typeof method === "string") {
        if (id === undefined) {
          try { this.#onNotification?.(method, isObject(params) ? params : {}); }
          catch { this.#fail(new AgyError("rpc")); }
        } else if (typeof id === "number" || typeof id === "string") {
          if (method === "session/request_permission" && isObject(params)) void this.#permission(id, params);
          else this.#write({ id, error: { code: -32601, message: "Method not found" } });
        }
      } else if (typeof id === "number") {
        const pending = this.#pending.get(id);
        if (!pending) continue;
        if (isObject(error) && typeof error.code === "number") {
          pending.finish(classifyError(typeof error.message === "string" ? error.message : "", error.code));
        } else if ("result" in message && !("error" in message)) pending.finish(null, result);
        else pending.finish(new AgyError("incompatible"));
      }
    }
    if (this.#buffer.length > 16 * 1024 * 1024) this.#fail(new AgyError("incompatible"));
  }

  async #permission(id: Id, params: Json) {
    const { sessionId } = params;
    if (this.#approvals.has(id)) return;
    if (!this.#onPermission || typeof sessionId !== "string" ||
        ![...this.#pending.values()].some(p => p.sessionId === sessionId)) {
      this.#replyPermission(id, null);
      return;
    }
    const controller = new AbortController();
    this.#approvals.set(id, { sessionId, controller });
    let selected: string | null = null;
    try { selected = await this.#onPermission(params, controller.signal); }
    catch { /* A failed or interrupted approval cannot grant permission. */ }
    if (controller.signal.aborted) return;
    this.#approvals.delete(id);
    const offered = Array.isArray(params.options) && params.options.some(o => isObject(o) && o.optionId === selected);
    this.#replyPermission(id, offered ? selected : null);
  }

  #replyPermission(id: Id, optionId: string | null) {
    const outcome = optionId ? { outcome: "selected", optionId } : { outcome: "cancelled" };
    this.#write({ id, result: { outcome } });
  }

  #cancelApprovals(sessionId: string) {
    for (const [id, pending] of this.#approvals) {
      if (pending.sessionId !== sessionId) continue;
      this.#approvals.delete(id);
      pending.controller.abort();
      this.#replyPermission(id, null);
    }
  }

  #fail(error: AgyError) {
    if (this.closed) return;
    this.#failure = error;
    void this.close().catch(() => {}); // Explicit close still reports termination failures.
  }

  close(): Promise<void> {
    this.#failure ??= new AgyError("closed");
    for (const pending of this.#pending.values()) pending.finish(this.#failure);
    return this.#closing ??= this.#process.close();
  }
}
