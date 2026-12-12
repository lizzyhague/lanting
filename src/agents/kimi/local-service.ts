import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import WebSocket from "ws";
import { groupExists } from "../../platform/process-group.ts";

export type ServiceOptions = {
  executable: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  startupTimeoutMs?: number;
  signal?: AbortSignal;
};

type Announcement = { origin: string; token: string; kimi_agent_protocol_version: string };

export class KapError extends Error {
  readonly status: number;
  readonly code: number | undefined;

  constructor(status: number, code: number | undefined, message: string) {
    super(message);
    this.name = "KapError";
    this.status = status;
    this.code = code;
  }
}

export class LocalKimiService {
  readonly #child: ChildProcessWithoutNullStreams;
  readonly #abort = new AbortController();
  readonly #sockets = new Set<WebSocket>();
  #announcement: Announcement | undefined;
  #alive = true;
  #closing: Promise<void> | undefined;

  private constructor(child: ChildProcessWithoutNullStreams) {
    this.#child = child;
    const exited = (reason: string) => {
      this.#alive = false;
      this.#abort.abort(new Error(reason));
      for (const socket of this.#sockets) socket.terminate();
      void this.close().catch(() => {});
    };
    child.once("exit", (code, signal) => exited(`Kimi service stopped (${signal ?? "exit " + code}).`));
    child.once("error", (error: NodeJS.ErrnoException) => exited(`Kimi process error (${error.code ?? "unknown"}).`));
    child.stderr.resume();
    child.stdout.on("error", () => {});
    child.stderr.on("error", () => {});
    child.stdin.on("error", () => {});
  }

  static async start(options: ServiceOptions): Promise<LocalKimiService> {
    options.signal?.throwIfAborted();
    const child = spawn(options.executable, ["web", "--host", "127.0.0.1", "--port", "0", "--json"], {
      cwd: options.cwd,
      env: options.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const service = new LocalKimiService(child);
    // Keep a bounded startup diagnostic for the server log only. stdout carries credentials.
    let stderr = "";
    const capture = (chunk: string) => {
      stderr += chunk;
      if (stderr.length > 4096) stderr = stderr.slice(-4096);
    };
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", capture);
    try {
      const timeout = AbortSignal.timeout(options.startupTimeoutMs ?? 30_000);
      const signal = AbortSignal.any([timeout, service.#abort.signal, ...(options.signal ? [options.signal] : [])]);
      service.#announcement = await service.#readAnnouncement(signal);
      if (service.#announcement.kimi_agent_protocol_version !== "1.0.0") {
        throw new Error("Unsupported Kimi Agent Protocol version.");
      }
      while (true) {
        signal.throwIfAborted();
        try {
          const response = await fetch(new URL("/api/v1/healthz", service.#announcement.origin), {
            signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]),
            redirect: "error",
          });
          const health: unknown = await response.json();
          if (response.ok && isRecord(health) && (health.ok === true || (isRecord(health.data) && health.data.ok === true))) {
            break;
          }
        } catch {
          signal.throwIfAborted();
        }
        await delay(200, undefined, { signal });
      }
      return service;
    } catch (error) {
      const token = service.#announcement?.token;
      await service.close();
      const diagnostic = startupDiagnostic(stderr, token);
      if (diagnostic && !options.signal?.aborted) console.error(`Kimi startup failed: ${diagnostic}`);
      if (error instanceof Error && error.name === "TimeoutError") throw new Error("Kimi startup timed out.");
      throw error;
    } finally {
      child.stderr.off("data", capture);
      stderr = "";
    }
  }

  get running(): boolean {
    return this.#alive && this.#announcement !== undefined && !this.#abort.signal.aborted;
  }

  async request<T>(method: "GET" | "POST", path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const connection = this.#ready();
    if (!path.startsWith("/api/v1/")) {
      throw new Error("Unsupported KAP route.");
    }
    const url = new URL(path, connection.origin);
    if (url.origin !== connection.origin) throw new Error("KAP requests must stay on the owned local service.");
    const headers: Record<string, string> = { Authorization: `Bearer ${connection.token}` };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const response = await fetch(url, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.any([this.#abort.signal, AbortSignal.timeout(70_000), ...(signal ? [signal] : [])]),
      redirect: "error",
    });
    const value: unknown = await response.json();
    if (!response.ok || (isRecord(value) && typeof value.code === "number" && value.code !== 0)) {
      const code = isRecord(value) && typeof value.code === "number" ? value.code : undefined;
      const detail = isRecord(value) && typeof value.msg === "string" ? value.msg.replaceAll(connection.token, "[redacted]") : "Request rejected";
      throw new KapError(response.status, code, `KAP ${method} failed (HTTP ${response.status}${code === undefined ? "" : `, code ${code}`}): ${detail}`);
    }
    return (isRecord(value) && value.code === 0 ? value.data : value) as T;
  }

  openSocket(): WebSocket {
    const connection = this.#ready();
    const url = new URL("/api/v1/ws", connection.origin);
    url.protocol = "ws:";
    const socket = new WebSocket(url, { headers: { Authorization: `Bearer ${connection.token}` }, handshakeTimeout: 10_000 });
    this.#sockets.add(socket);
    socket.once("close", () => this.#sockets.delete(socket));
    return socket;
  }

  close(): Promise<void> {
    return this.#closing ??= this.#stop();
  }

  async #stop(): Promise<void> {
    this.#abort.abort(new Error("Kimi service is closing."));
    for (const socket of this.#sockets) socket.terminate();
    if (this.#alive || groupExists(this.#child.pid ?? null)) this.#signal("SIGTERM");
    if (!(await this.#waitExit(5_000))) {
      this.#signal("SIGKILL");
      if (!(await this.#waitExit(5_000))) throw new Error("Owned Kimi process did not stop.");
    }
    this.#child.stdin.destroy();
    this.#child.stdout.destroy();
    this.#child.stderr.destroy();
    this.#announcement = undefined;
  }

  #signal(signal: NodeJS.Signals): void {
    if (this.#child.pid === undefined || this.#child.pid <= 1) return;
    try {
      if (process.platform === "win32") this.#child.kill(signal);
      else process.kill(-this.#child.pid, signal);
    } catch (error) {
      if (!isRecord(error) || error.code !== "ESRCH") throw error;
    }
  }

  async #waitExit(timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (this.#alive || groupExists(this.#child.pid ?? null)) {
      if (Date.now() >= deadline) return false;
      await delay(25);
    }
    return true;
  }

  #ready(): Announcement {
    if (!this.#announcement || !this.#alive || this.#abort.signal.aborted) throw new Error("Kimi service is not running.");
    return this.#announcement;
  }

  #readAnnouncement(signal: AbortSignal): Promise<Announcement> {
    return new Promise((resolve, reject) => {
      let buffer = "";
      const cleanup = () => {
        this.#child.stdout.off("data", data);
        signal.removeEventListener("abort", aborted);
        this.#child.stdout.resume();
      };
      const aborted = () => { cleanup(); reject(signal.reason); };
      const data = (chunk: Buffer) => {
        buffer += chunk.toString("utf8");
        if (buffer.length > 65_536) {
          cleanup();
          reject(new Error("Invalid Kimi startup announcement."));
          return;
        }
        const end = buffer.indexOf("\n");
        if (end === -1) return;
        cleanup();
        try {
          const value: unknown = JSON.parse(buffer.slice(0, end));
          if (!isRecord(value) || typeof value.origin !== "string" || typeof value.token !== "string" || value.token.length === 0 || typeof value.kimi_agent_protocol_version !== "string") {
            throw new Error();
          }
          const url = new URL(value.origin);
          if (url.protocol !== "http:" || url.hostname !== "127.0.0.1" || url.username || url.password || url.origin !== value.origin) throw new Error();
          resolve({ origin: value.origin, token: value.token, kimi_agent_protocol_version: value.kimi_agent_protocol_version });
        } catch {
          reject(new Error("Invalid Kimi startup announcement."));
        }
      };
      this.#child.stdout.on("data", data);
      signal.addEventListener("abort", aborted, { once: true });
      if (signal.aborted) aborted();
    });
  }
}

function startupDiagnostic(stderr: string, token?: string): string {
  const clean = stripVTControlCharacters(stderr);
  const lines = (token ? clean.replaceAll(token, "[redacted]") : clean).split(/\r?\n/u);
  return lines.map((line) => line.trim()).filter((line) =>
    line && !/token|authorization|bearer|secret|password|api[-_ ]?key|cookie|:\/\/|private key/iu.test(line)
  ).slice(-3).join(" | ").slice(0, 512);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
