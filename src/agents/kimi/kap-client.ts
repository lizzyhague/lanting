import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import WebSocket from "ws";
import { isRecord, LocalKimiService } from "./local-service.ts";

export type Session = {
  id: string;
  activity: "idle" | "turn" | "background";
};

export type AgentConfig = {
  model?: string;
  thinking?: string;
};

export type KapModel = {
  provider: string;
  model: string;
  display_name?: string;
  capabilities?: string[];
  support_efforts?: string[];
  default_effort?: string;
};

export type KapEvent = { type: string; [key: string]: unknown };

export class KapClient {
  readonly service: LocalKimiService;

  constructor(service: LocalKimiService) {
    this.service = service;
  }

  createSession(options: { cwd: string; profile?: string; config?: AgentConfig }): Promise<Session> {
    return this.service.request("POST", "/api/v1/sessions", {
      cwd: options.cwd,
      title: "lanting",
      metadata: { client: "lanting" },
      agent_config: { permission_mode: "manual", ...options.config, ...(options.profile ? { profile: options.profile } : {}) },
    });
  }

  getSession(sessionId: string, signal?: AbortSignal): Promise<Session> {
    return this.service.request("GET", sessionPath(sessionId), undefined, signal);
  }

  updateConfig(sessionId: string, config: AgentConfig): Promise<unknown> {
    return this.service.request("POST", `${sessionPath(sessionId)}/profile`, { agent_config: { ...config, permission_mode: "manual" } });
  }

  deleteSession(sessionId: string): Promise<{ deleted: boolean }> {
    return this.service.request("POST", `${sessionPath(sessionId)}:delete`, {});
  }

  async send(sessionId: string, text: string): Promise<void> {
    const result = await this.service.request<{ status: string }>("POST", `${sessionPath(sessionId)}/prompts`, {
      prompt_id: randomUUID(), content: [{ type: "text", text }],
    });
    if (result.status !== "running" && result.status !== "queued") throw new Error("Kimi did not accept the prompt.");
  }

  usage(): Promise<unknown> {
    return this.service.request("GET", "/api/v1/oauth/usage", undefined, AbortSignal.timeout(15_000));
  }

  compact(sessionId: string, signal: AbortSignal): Promise<unknown> {
    return this.service.request("POST", `${sessionPath(sessionId)}:compact`, {}, signal);
  }

  approve(sessionId: string, interactionId: string, decision: "approved" | "rejected" | "cancelled"): Promise<unknown> {
    return this.service.request("POST", `${sessionPath(sessionId)}/interactions/${segment(interactionId)}`, {
      kind: "approval", decision,
    });
  }

  skip(sessionId: string, interactionId: string, questionIds: string[]): Promise<unknown> {
    return this.service.request("POST", `${sessionPath(sessionId)}/interactions/${segment(interactionId)}`, {
      kind: "question", answers: Object.fromEntries(questionIds.map((id) => [id, { kind: "skipped" }])),
    });
  }

  cancel(sessionId: string, signal?: AbortSignal): Promise<unknown> {
    return this.service.request("POST", `${sessionPath(sessionId)}:cancel`, { include_background: true }, signal);
  }

  /** Turns must not leave unattended work running between calls from the group. */
  async settleBackground(sessionId: string): Promise<void> {
    const signal = AbortSignal.timeout(10_000);
    const { activity } = await this.getSession(sessionId, signal);
    if (activity === "idle") return;
    if (activity !== "background") throw new Error("Kimi is still handling the previous round.");
    await this.cancel(sessionId, signal);
    while ((await this.getSession(sessionId, signal)).activity !== "idle") {
      await delay(100, undefined, { signal });
    }
  }

  reload(sessionId: string): Promise<unknown> {
    return this.service.request("POST", `${sessionPath(sessionId)}:reload`, {});
  }

  models(): Promise<{ items: KapModel[] }> {
    return this.service.request("GET", "/api/v1/models");
  }

  subscribe(sessionId: string, onEvent: (event: KapEvent) => void): Promise<KapSubscription> {
    return KapSubscription.open(this.service.openSocket(), sessionId, onEvent);
  }
}

export class KapSubscription {
  readonly closed: Promise<Error | undefined>;
  readonly #socket: WebSocket;
  #close: (error?: Error) => void;

  private constructor(socket: WebSocket, close: (error?: Error) => void, closed: Promise<Error | undefined>) {
    this.#socket = socket;
    this.#close = close;
    this.closed = closed;
  }

  static open(socket: WebSocket, sessionId: string, onEvent: (event: KapEvent) => void): Promise<KapSubscription> {
    return new Promise((resolve, reject) => {
      const requestId = randomUUID();
      let accepted = false;
      let snapshot = false;
      let ready = false;
      let finished = false;
      let lastFrame = Date.now();
      let finishClosed!: (error?: Error) => void;
      const closed = new Promise<Error | undefined>((resolveClosed) => { finishClosed = resolveClosed; });
      const startupTimer = setTimeout(() => finish(new Error("KAP subscription timed out.")), 15_000);
      const heartbeat = setInterval(() => {
        if (Date.now() - lastFrame > 25_000) finish(new Error("KAP heartbeat timed out; subscribe again to restore history."));
      }, 5_000);
      heartbeat.unref();
      const finish = (error?: Error) => {
        if (finished) return;
        finished = true;
        clearTimeout(startupTimer);
        clearInterval(heartbeat);
        if (!ready) reject(error ?? new Error("KAP subscription closed before its history arrived."));
        finishClosed(error);
        socket.terminate();
      };
      const subscription = new KapSubscription(socket, finish, closed);
      const checkReady = () => {
        if (accepted && snapshot && !ready) {
          ready = true;
          clearTimeout(startupTimer);
          resolve(subscription);
        }
      };
      socket.on("open", () => socket.send(JSON.stringify({ type: "subscribe", request_id: requestId, session_id: sessionId, agent_ids: ["main"] })));
      socket.on("message", (data) => {
        if (finished) return;
        lastFrame = Date.now();
        try {
          const event: unknown = JSON.parse(data.toString());
          if (!isRecord(event) || typeof event.type !== "string") throw new Error("Invalid KAP event.");
          if (event.type === "ping") {
            socket.send(JSON.stringify({ type: "pong" }));
            return;
          }
          if (event.type === "response" && event.request_id === requestId) {
            if (event.code !== 0) throw new Error(`KAP subscription rejected (code ${String(event.code)}).`);
            accepted = true;
            checkReady();
            return;
          }
          if (event.session_id !== sessionId) return;
          if (event.type === "turns.failed") throw new Error("KAP could not restore conversation history.");
          onEvent(event as KapEvent);
          if (event.type === "turns") snapshot = true;
          checkReady();
        } catch (error) {
          finish(error instanceof Error ? error : new Error("KAP event processing failed."));
        }
      });
      socket.on("error", () => finish(new Error("KAP WebSocket connection failed.")));
      socket.on("close", () => finish(ready ? new Error("KAP WebSocket disconnected; subscribe again to restore history.") : undefined));
    });
  }

  close(): void {
    this.#close();
  }

  get connected(): boolean {
    return this.#socket.readyState === WebSocket.OPEN;
  }
}

function segment(value: string): string {
  if (!value || value === "." || value === "..") throw new Error("A non-empty KAP identifier is required.");
  return encodeURIComponent(value);
}

function sessionPath(sessionId: string): string {
  return `/api/v1/sessions/${segment(sessionId)}`;
}
