import { chmod, lstat, mkdir, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { groupAttachmentBinding } from "../attachments/binding.ts";
import type { StoredAttachment } from "../attachments/prompt.ts";
import type { SharedUploadClient } from "../attachments/shared-upload-client.ts";
import { SharedUploadError } from "../attachments/types.ts";
import { canExportGroup, canonicalProjectRoot, exportDirectoryForGroup, resolveGroupExportPolicy, type ExportPolicy } from "../group/export-policy.ts";
import type { Group, Speaker, TranscriptEntry } from "../group/types.ts";
import type { GroupStore } from "../state/group-store.ts";

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const MESSAGES_ROUTE = new RegExp(`^/v1/groups/(${UUID})/messages$`, "u");
const ATTACHMENT_ROUTE = new RegExp(`^/v1/groups/(${UUID})/attachments/(${UUID})$`, "u");

export type ExportGroup = Pick<Group,
  "id" | "title" | "username" | "members" | "archived" | "createdAt" | "updatedAt"
> & {
  directory: string;
  lastMessageSeq: number;
  lastMessageAt: string | null;
};

type ExportableEntry = TranscriptEntry & { from: Exclude<Speaker, { role: "notice" }> };

export type ExportMessage = Pick<ExportableEntry, "seq" | "at" | "from" | "text" | "status"> & {
  attachments?: (StoredAttachment & { contentPath: string })[];
};

export type ExportServerOptions = {
  socketPath: string;
  projectRoot?: string;
  store: Pick<GroupStore, "list" | "get" | "transcript">;
  getPolicy: () => ExportPolicy;
  uploads?: Pick<SharedUploadClient, "getContent">;
};

/** HTTP over a private Unix socket; export routes are never mounted on the browser server. */
export class ExportServer {
  readonly #socketPath: string;
  readonly #projectRoot: string | undefined;
  readonly #store: ExportServerOptions["store"];
  readonly #getPolicy: ExportServerOptions["getPolicy"];
  readonly #uploads: ExportServerOptions["uploads"];
  readonly #http: Server;
  #listening = false;
  #starting: Promise<void> | null = null;
  #closing: Promise<void> | null = null;
  #socketIdentity: { dev: number; ino: number } | null = null;

  constructor(options: ExportServerOptions) {
    this.#socketPath = path.resolve(options.socketPath);
    this.#projectRoot = options.projectRoot === undefined ? undefined : canonicalProjectRoot(options.projectRoot);
    this.#store = options.store;
    this.#getPolicy = options.getPolicy;
    this.#uploads = options.uploads;
    this.#http = createServer((request, response) => {
      response.setHeader("cache-control", "no-store");
      response.setHeader("x-content-type-options", "nosniff");
      void this.#handle(request, response).catch((error: unknown) => {
        if (response.destroyed) return;
        if (response.headersSent) { response.destroy(); return; }
        const known = error instanceof ExportError ? error : new ExportError(500, "internal_error", "The export request failed.");
        sendJson(response, known.status, { error: { code: known.code, message: known.message } });
      });
    });
    this.#http.headersTimeout = 15_000;
    this.#http.requestTimeout = 30_000;
  }

  listen(): Promise<void> {
    if (this.#listening || this.#starting || this.#closing) {
      return Promise.reject(new Error("The export server is already starting, listening or closing."));
    }
    this.#starting = this.#listen();
    return this.#starting.finally(() => { this.#starting = null; });
  }

  close(): Promise<void> {
    if (this.#closing) return this.#closing;
    this.#closing = this.#close().finally(() => { this.#closing = null; });
    return this.#closing;
  }

  async #listen(): Promise<void> {
    const directory = path.dirname(this.#socketPath);
    await prepareSocketDirectory(directory);
    await removeStaleSocket(this.#socketPath);
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        this.#http.off("listening", onListening);
        reject(error);
      };
      const onListening = () => {
        this.#http.off("error", onError);
        this.#listening = true;
        resolve();
      };
      this.#http.once("error", onError);
      this.#http.once("listening", onListening);
      this.#http.listen(this.#socketPath);
    });
    try {
      const info = await lstat(this.#socketPath);
      this.#socketIdentity = { dev: info.dev, ino: info.ino };
      await chmod(this.#socketPath, 0o600);
    } catch (error) {
      await this.#stop();
      throw error;
    }
  }

  async #close(): Promise<void> {
    await this.#starting?.catch(() => undefined);
    await this.#stop();
  }

  async #stop(): Promise<void> {
    if (!this.#listening) return;
    this.#listening = false;
    const identity = this.#socketIdentity;
    this.#socketIdentity = null;
    await new Promise<void>((resolve, reject) => {
      this.#http.close((error) => error ? reject(error) : resolve());
      this.#http.closeAllConnections();
    });
    const current = await lstat(this.#socketPath).catch((error: unknown) => {
      if (isErrno(error, "ENOENT")) return null;
      throw error;
    });
    if (current?.isSocket() && current.dev === identity?.dev && current.ino === identity.ino) {
      await rm(this.#socketPath, { force: true });
    }
  }

  async #handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const url = URL.parse(request.url ?? "/", "http://lanting-export.local");
    if (!url) throw new ExportError(400, "invalid_request", "The request URL is malformed.");
    if (url.pathname === "/healthz") {
      requireMethod(request, response, ["GET"]);
      sendJson(response, 200, { status: "ok" });
      return;
    }
    if (url.pathname === "/v1/groups") {
      requireMethod(request, response, ["GET"]);
      const policy = this.#getPolicy();
      const groups = this.#store.list().filter((group) => canExportGroup(policy, group, this.#projectRoot))
        .sort((a, b) => b.updatedAt - a.updatedAt || b.id.localeCompare(a.id))
        .map((group) => this.#metadata(group));
      sendJson(response, 200, { groups });
      return;
    }
    const messages = MESSAGES_ROUTE.exec(url.pathname);
    if (messages) {
      requireMethod(request, response, ["GET"]);
      const group = this.#requireExportableGroup(messages[1]!);
      const afterSeq = queryInteger(url.searchParams, "afterSeq", 0, 0, Number.MAX_SAFE_INTEGER);
      const limit = queryInteger(url.searchParams, "limit", 200, 1, 500);
      const entries = this.#store.transcript(group.id)
        .filter(isExportableEntry).filter((entry) => entry.seq > afterSeq);
      sendJson(response, 200, {
        group: this.#metadata(group),
        messages: entries.slice(0, limit).map((entry) => exportMessage(group.id, entry)),
        hasMore: entries.length > limit,
      });
      return;
    }
    const attachment = ATTACHMENT_ROUTE.exec(url.pathname);
    if (attachment) {
      requireMethod(request, response, ["GET", "HEAD"]);
      await this.#serveAttachment(request, response, attachment[1]!, attachment[2]!);
      return;
    }
    throw new ExportError(404, "not_found", "The export endpoint does not exist.");
  }

  #requireExportableGroup(groupId: string): Group {
    const group = this.#store.get(groupId);
    if (!group || group.trashedAt !== null || group.deletingAt !== null) {
      throw new ExportError(404, "group_not_found", "The group does not exist.");
    }
    if (resolveGroupExportPolicy(this.#getPolicy(), group, this.#projectRoot) !== "allow") {
      throw new ExportError(403, "export_forbidden", "Export is disabled for this group.");
    }
    return group;
  }

  #metadata(group: Group): ExportGroup {
    const last = this.#store.transcript(group.id).findLast(isExportableEntry);
    return {
      id: group.id,
      title: group.title,
      directory: exportDirectoryForGroup(group.cwd, this.#projectRoot),
      username: group.username,
      members: group.members,
      archived: group.archived,
      createdAt: group.createdAt,
      updatedAt: group.updatedAt,
      lastMessageSeq: last?.seq ?? 0,
      lastMessageAt: last?.at ?? null,
    };
  }

  async #serveAttachment(request: IncomingMessage, response: ServerResponse, groupId: string, attachmentId: string): Promise<void> {
    const group = this.#requireExportableGroup(groupId);
    const attachment = this.#store.transcript(groupId).filter(isExportableEntry)
      .flatMap((entry) => entry.attachments ?? []).find((item) => item.id === attachmentId);
    if (!attachment) throw new ExportError(404, "attachment_not_found", "The attachment does not exist in this group.");
    if (!this.#uploads) throw new ExportError(503, "upload_service_unavailable", "The shared upload service is unavailable.");
    const controller = new AbortController();
    const disconnected = () => controller.abort();
    response.once("close", disconnected);
    let source: IncomingMessage | undefined;
    try {
      source = await this.#uploads.getContent(groupAttachmentBinding(group), attachmentId, controller.signal);
      if (controller.signal.aborted) return;
      // Policy or group lifecycle may have changed while the upload service was opening the content.
      this.#requireExportableGroup(groupId);
      const rawLength = source.headers["content-length"];
      const length = typeof rawLength === "string" && /^\d+$/u.test(rawLength) ? Number(rawLength) : NaN;
      if (!Number.isSafeInteger(length) || length < 0 || length !== attachment.size) {
        throw new ExportError(502, "invalid_attachment_metadata", "The shared upload service returned invalid file metadata.");
      }
      response.writeHead(200, { "content-type": "application/octet-stream", "content-length": length });
      if (request.method === "HEAD") response.end();
      else await pipeline(source, response, { signal: controller.signal });
    } catch (error) {
      if (response.destroyed || controller.signal.aborted) return;
      if (error instanceof ExportError) throw error;
      if (error instanceof SharedUploadError && error.status === 404 && error.code === "attachment_unavailable") {
        throw new ExportError(410, "attachment_unavailable", "The attachment has expired or is no longer available.");
      }
      if (error instanceof SharedUploadError && (error.status === 404 || error.status === 503)) {
        throw new ExportError(503, "upload_service_unavailable", "The shared upload service is unavailable.");
      }
      throw new ExportError(502, "attachment_read_failed", "The attachment could not be read.");
    } finally {
      source?.destroy();
      response.off("close", disconnected);
    }
  }
}

export function resolveExportSocketPath(
  environment: NodeJS.ProcessEnv = process.env,
  homeDirectory: string = homedir(),
): string | null {
  const configured = environment.LANTING_EXPORT_SOCKET?.trim();
  if (configured?.toLowerCase() === "off") return null;
  if (configured) return path.resolve(expandHome(configured, homeDirectory));
  const configuredDataHome = environment.XDG_DATA_HOME?.trim();
  const dataHome = configuredDataHome
    ? path.resolve(expandHome(configuredDataHome, homeDirectory))
    : path.join(homeDirectory, ".local", "share");
  return path.join(dataHome, "ai-remote", "lanting-export.sock");
}

function expandHome(value: string, homeDirectory: string): string {
  if (value === "~") return homeDirectory;
  return value.startsWith("~/") ? path.join(homeDirectory, value.slice(2)) : value;
}

function isExportableEntry(entry: TranscriptEntry): entry is ExportableEntry {
  return entry.from.role !== "notice";
}

function exportMessage(groupId: string, entry: ExportableEntry): ExportMessage {
  return {
    seq: entry.seq,
    at: entry.at,
    from: entry.from,
    text: entry.text,
    ...(entry.status === undefined ? {} : { status: entry.status }),
    ...(entry.attachments?.length ? { attachments: entry.attachments.map((attachment) => ({
      id: attachment.id,
      originalName: attachment.originalName,
      mimeType: attachment.mimeType,
      kind: attachment.kind,
      size: attachment.size,
      path: attachment.path,
      contentPath: `/v1/groups/${groupId}/attachments/${encodeURIComponent(attachment.id)}`,
    })) } : {}),
  };
}

class ExportError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function requireMethod(request: IncomingMessage, response: ServerResponse, allowed: string[]): void {
  if (allowed.includes(request.method ?? "")) return;
  response.setHeader("allow", allowed.join(", "));
  throw new ExportError(405, "method_not_allowed", `Only ${allowed.join(" or ")} is allowed.`);
}

function queryInteger(params: URLSearchParams, name: string, fallback: number, minimum: number, maximum: number): number {
  const values = params.getAll(name);
  if (values.length === 0) return fallback;
  const value = values[0]!;
  const number = /^\d+$/u.test(value) ? Number(value) : NaN;
  if (values.length !== 1 || !Number.isSafeInteger(number) || number < minimum || number > maximum) {
    throw new ExportError(400, "invalid_query", "The pagination parameters are invalid.");
  }
  return number;
}

async function prepareSocketDirectory(directory: string): Promise<void> {
  let info = await lstat(directory).catch((error: unknown) => {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  });
  if (!info) {
    await mkdir(path.dirname(directory), { recursive: true, mode: 0o700 });
    // Create the final directory separately so EEXIST cannot authorize chmod on an existing directory.
    let created = false;
    try {
      await mkdir(directory, { mode: 0o700 });
      created = true;
    } catch (error) {
      if (!isErrno(error, "EEXIST")) throw error;
    }
    if (created) await chmod(directory, 0o700);
    info = await lstat(directory);
  }
  if (!info.isDirectory()) {
    throw new Error(`The export socket directory must be a real directory, not a file or symbolic link: ${directory}`);
  }
  if (process.geteuid && info.uid !== process.geteuid()) {
    throw new Error(`The export socket directory must be owned by the current user: ${directory}`);
  }
  if ((info.mode & 0o077) !== 0) {
    throw new Error(`The export socket directory must not grant group or other access; use a private directory: ${directory}`);
  }
}

async function removeStaleSocket(socketPath: string): Promise<void> {
  const info = await lstat(socketPath).catch((error: unknown) => {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  });
  if (!info) return;
  if (!info.isSocket()) throw new Error(`The export socket path is occupied by another file: ${socketPath}`);
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath);
    const finish = (error?: unknown) => {
      socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    socket.once("connect", () => finish(new Error(`The export socket already has a listener: ${socketPath}`)));
    socket.once("error", (error) => {
      if (isErrno(error, "ECONNREFUSED") || isErrno(error, "ENOENT")) finish();
      else finish(error);
    });
    // A timeout or permission failure doesn't establish that the listener is gone.
    socket.setTimeout(2_000, () => finish(new Error(`The export socket probe timed out: ${socketPath}`)));
  });
  const current = await lstat(socketPath).catch((error: unknown) => {
    if (isErrno(error, "ENOENT")) return null;
    throw error;
  });
  if (!current) return;
  if (!current.isSocket() || current.dev !== info.dev || current.ino !== info.ino) {
    throw new Error(`The export socket path changed during startup: ${socketPath}`);
  }
  await rm(socketPath);
}

function isErrno(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = Buffer.from(`${JSON.stringify(value)}\n`);
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": body.byteLength,
  });
  response.end(body);
}
