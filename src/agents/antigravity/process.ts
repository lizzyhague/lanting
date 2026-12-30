import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { proxyAvailable, proxyEnvironment } from "../proxy.ts";
import { hasText, localText } from "../../i18n/text.ts";

const messages = {
  authentication: "Sign in to Antigravity CLI first.",
  incompatible: "Unsupported Antigravity CLI version or response format.",
  proxy: "Antigravity proxy is unavailable.",
  network: "Could not reach Antigravity service. Check network or proxy.",
  unavailable: "Antigravity did not return available models. Check network, proxy, or service availability.",
  timeout: "Antigravity request timed out.",
  cancelled: "Antigravity request cancelled.",
  exited: "Antigravity process stopped unexpectedly.",
  closed: "Antigravity connection closed.",
  rpc: "Antigravity request failed.",
  shutdown: "Antigravity process group did not stop.",
  missing: "Antigravity session not found.",
  busy: "Antigravity session is in use.",
  deletion: "Could not delete the Antigravity session.",
  model: "Antigravity could not apply the selected model.",
  effort: "Antigravity could not apply the selected thinking level.",
  permission: "Antigravity could not apply the selected permission mode.",
  unsupported: "This feature is unavailable in Antigravity.",
};

// Never include raw stderr, RPC data or request parameters in user-facing errors.
export class AgyError extends Error {
  readonly kind: keyof typeof messages;
  readonly code: number | undefined;

  constructor(kind: keyof typeof messages, code?: number) {
    super(messages[kind]);
    this.name = "AgyError";
    this.kind = kind;
    this.code = code;
  }

  get text() {
    const key = "error.antigravity_" + this.kind;
    return hasText(key) ? localText(key) : undefined;
  }
}

const networkError =
  /\b(?:connection (?:reset|refused|aborted|closed|timed out)|broken pipe|network is unreachable|host is unreachable|no such host|dial tcp|i\/o timeout|tls handshake|remote end closed connection|unexpected eof|inference connection failed|ccpa connection error|ccpa_connection_error|ccpa api|502\s+bad gateway|503\s+service unavailable|504\s+gateway timeout|ECONNRESET|ECONNREFUSED|EHOSTUNREACH|ENETUNREACH|ETIMEDOUT|ENOTFOUND|EPIPE)\b|\btls:\s|https?:\/\/[^\s"'<>]+["']?:\s*EOF\b|:\s*(?:unexpected )?EOF(?:\s|$)/i;

export function classifyError(detail: string, code?: number): AgyError {
  if (code === -32002) return new AgyError("missing", code);
  if (/\b(?:conversation|session)\b[^\n]{0,90}\b(?:not found|does not exist|already deleted)\b|no matching conversations?\b/i.test(detail)) return new AgyError("missing", code);
  if (/\b(?:conversation|session)\b[^\n]{0,90}\b(?:in use|locked|busy|active|running)\b/i.test(detail)) return new AgyError("busy", code);
  if (/\bproxy(?:connect)?\b|tunnel connection failed/i.test(detail)) return new AgyError("proxy", code);
  if (code === -32000 || /unauthenticated|authentication required|not (?:logged|signed) in|please (?:log|sign) in|login required|unauthorized/i.test(detail)) {
    return new AgyError("authentication", code);
  }
  if (networkError.test(detail)) return new AgyError("network", code);
  if (code === -32601 || /unknown (?:command|flag|option)|unsupported (?:protocol|version)|incompatible version/i.test(detail)) {
    return new AgyError("incompatible", code);
  }
  return new AgyError(code === undefined ? "exited" : "rpc", code);
}

export type AgyOptions = {
  executable: string;
  cwd: string;
  environment?: NodeJS.ProcessEnv;
};

export function agyEnvironment(useProxy: boolean | undefined, source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  if (useProxy && !proxyAvailable(source)) throw new AgyError("proxy");
  const env = proxyEnvironment(useProxy, source);
  // Keep the group tools' environment while using the CLI's own login.
  for (const key of ["ACCESS_TOKEN", "CLAUDE_CODE_OAUTH_TOKEN", "TERM", "BROWSER"]) delete env[key];
  if (proxyAvailable(env)) {
    const bypass = [env.NO_PROXY, env.no_proxy, "127.0.0.1", "localhost", "::1"]
      .flatMap(value => value?.split(",") ?? []).map(value => value.trim()).filter(Boolean);
    env.NO_PROXY = env.no_proxy = [...new Set(bypass)].join(",");
  }
  return env;
}

export function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function signalGroup(pid: number, signal: NodeJS.Signals | 0): boolean {
  try {
    process.kill(-pid, signal);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw new AgyError("shutdown");
  }
}

/** One isolated group per invocation, including tools which outlive their parent. */
export class AgyProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly result: Promise<AgyError | null>;
  #stderr = "";
  #closed = false;
  #closing?: Promise<void>;

  constructor(options: AgyOptions, useProxy: boolean | undefined, args: string[]) {
    const env = agyEnvironment(useProxy, options.environment);
    const child = this.child = spawn(options.executable, args, { cwd: options.cwd, env, detached: true });
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      this.#stderr = (this.#stderr + chunk).slice(-8192);
    });
    child.stdout.setEncoding("utf8");
    this.result = new Promise(resolve => {
      const fail = () => resolve(this.failure());
      child.on("error", fail);
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on("error", fail);
      child.once("close", code => {
        this.#closed = true;
        resolve(code === 0 ? null : this.failure());
      });
    });
  }

  failure() { return classifyError(this.#stderr); }

  close(): Promise<void> {
    return this.#closing ??= this.#stop();
  }

  async #stop() {
    this.child.stdin.end();
    const pid = this.child.pid;
    if (!pid) { await this.result; return; }
    for (const [signal, wait] of [[null, 300], ["SIGTERM", 500], ["SIGKILL", 2000]] as const) {
      if (signal) {
        try { signalGroup(pid, signal); }
        catch (error) {
          // The group can exit while a signal is being delivered. Only accept
          // shutdown after both the child close event and a confirmed absent group.
          if (await this.#waitForExit(pid, wait)) return;
          throw error;
        }
      }
      if (await this.#waitForExit(pid, wait)) return;
    }
    throw new AgyError("shutdown");
  }

  async #waitForExit(pid: number, wait: number) {
    const deadline = Date.now() + wait;
    for (;;) {
      if (this.#closed && !signalGroup(pid, 0)) return true;
      if (Date.now() >= deadline) return false;
      await delay(20);
    }
  }
}
