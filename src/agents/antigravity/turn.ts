import { localText } from "../../i18n/text.ts";
import { EventChannel } from "../event-channel.ts";
import { deniedMessage, toolNameOr, type AgentEvent, type SessionOptions, type ToolName } from "../types.ts";
import { AgyError, isObject } from "./process.ts";
import { ALWAYS_APPROVE } from "./settings.ts";

type Json = Record<string, unknown>;
type Tool = ToolName & { kind: "tool"; toolCallId: string; detail: string; status: string; output?: string };

export function textChunk(update: Json) {
  const { content } = update;
  return isObject(content) && content.type === "text" && typeof content.text === "string" ? content.text : "";
}

function firstText(...values: unknown[]): string {
  return values.find((value): value is string => typeof value === "string" && !!value.trim())?.trim() ?? "";
}

function toolInput(call: Json): Json {
  return { ...(isObject(call.args) ? call.args : {}), ...(isObject(call.rawInput) ? call.rawInput : {}) };
}

function mergeCall(previous: Json | undefined, update: Json): Json {
  const call = { ...previous, ...update };
  if (previous) {
    for (const key of ["name", "kind", "title"]) {
      if (!firstText(update[key])) call[key] = previous[key];
    }
    if (!Array.isArray(update.locations) || !update.locations.length) call.locations = previous.locations;
  }
  for (const key of ["rawInput", "args"]) {
    const old = previous?.[key], next = update[key];
    if (isObject(old) || isObject(next)) call[key] = { ...(isObject(old) ? old : {}), ...(isObject(next) ? next : {}) };
  }
  return call;
}

/** agy formats search titles with Go's %q, whose escapes also include \xNN and \UNNNNNNNN. */
function searchTitle(title: string): string {
  const match = /^"(.*)" on (?:Web|Code Search|Moma)$/su.exec(title);
  if (!match) return title;
  const escapes: Record<string, string> = { a: "\x07", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t", v: "\v", '"': '"', "\\": "\\" };
  return match[1]!.replaceAll(/\\(x[\da-fA-F]{2}|u[\da-fA-F]{4}|U[\da-fA-F]{8}|[abfnrtv"\\])/gu, (escape: string, value: string) => {
    if (escapes[value] !== undefined) return escapes[value];
    const code = Number.parseInt(value.slice(1), 16);
    return code <= 0x10ffff ? String.fromCodePoint(code) : escape;
  });
}

/** Preserve native tool names and useful display fields; never stringify arbitrary tool data. */
export function toolActivity(call: Json): ToolName & { kind: "tool"; detail: string } {
  const tool = toolNameOr(firstText(call.name, call.kind), "tool.generic");
  const title = firstText(call.title);
  const input = toolInput(call);
  const read = (...keys: string[]) => firstText(...keys.map(key => input[key]));
  const location = Array.isArray(call.locations) && isObject(call.locations[0]) ? call.locations[0] : {};
  const pattern = read("query", "Query", "pattern", "Pattern", "regex", "glob");
  const scope = read("searchPath", "SearchPath", "searchDirectory", "SearchDirectory", "directoryPath", "DirectoryPath", "path", "Path") || firstText(location.path);
  const targets = Array.isArray(input.targets) ? input.targets.map(value => firstText(value)).filter(Boolean).join(", ") : "";
  const detail = read("CommandLine", "commandLine", "command_line", "command", "cmd") ||
    (pattern ? [pattern, scope].filter(Boolean).join(" · ") : "") ||
    read("url", "Url", "uri", "Uri") ||
    read("Path", "TargetFile", "targetFile", "target_file", "absolutePath", "absolute_path", "file_path", "path",
      "directoryPath", "DirectoryPath", "notebookPath", "NotebookPath") || firstText(location.path) ||
    read("input", "Input") || targets || (title === tool.toolName ? "" : searchTitle(title));
  return { kind: "tool", ...tool, detail: detail.replaceAll(/\s+/gu, " ").trim().slice(0, 240) };
}

function approvalDetails(call: Json) {
  const { kind: _kind, ...tool } = toolActivity(call);
  const input = toolInput(call);
  const cwd = firstText(input.Cwd, input.cwd, input.working_dir);
  return { ...tool, detail: [tool.detail, cwd ? `Working directory: ${cwd}` : ""]
    .filter(Boolean).join("\n") };
}

export class Turn {
  readonly events = new EventChannel<AgentEvent>();
  readonly #tools = new Map<string, Tool>();
  readonly #calls = new Map<string, Json>();
  #text = "";
  #accepted = false;

  get accepted() { return this.#accepted; }

  #activity(activity: Json) {
    if (this.#text.trim()) this.events.push({ type: "activity", activity: { kind: "note", text: this.#text } });
    this.#text = "";
    this.events.push({ type: "activity", activity });
  }

  update(update: Json) {
    const type = update.sessionUpdate;
    // lanting has no reasoning event; thoughts must never be mistaken for the end of a turn.
    if (type === "agent_thought_chunk") return;
    if (type === "agent_message_chunk") {
      const delta = textChunk(update);
      if (!delta) return;
      this.#accepted = true;
      this.#text += delta;
      this.events.push({ type: "text", delta });
      return;
    }
    if (type !== "tool_call" && type !== "tool_call_update") return;
    const id = update.toolCallId;
    if (typeof id !== "string" || !id) return;
    this.#accepted = true;
    const previous = this.#calls.get(id);
    const call = mergeCall(previous, update);
    this.#calls.set(id, call);
    const old = this.#tools.get(id);
    const details = toolActivity(call);
    const tool: Tool = { ...details, toolCallId: old?.toolCallId ?? String(this.#tools.size + 1), status: old?.status ?? "running",
      ...(old?.output ? { output: old.output } : {}) };
    if (update.status === "completed" || update.status === "failed") tool.status = update.status;
    if (Array.isArray(update.content)) {
      const output = update.content.filter(isObject).map(textChunk).join("\n").slice(0, 2000);
      if (output) tool.output = output;
    }
    this.#tools.set(id, tool);
    if (old) this.events.push({ type: "activity.update", toolCallId: tool.toolCallId, activity: tool });
    else this.#activity(tool);
  }

  async permission(params: Json, options: SessionOptions, signal: AbortSignal) {
    const call = params.toolCall;
    if (!isObject(call) || typeof call.toolCallId !== "string" || !call.toolCallId.trim() ||
        !Array.isArray(params.options) || signal.aborted) return null;
    const choices = params.options.filter(isObject);
    const ids = choices.map(o => o.optionId);
    if (choices.length !== params.options.length || ids.some(id => typeof id !== "string" || !id.trim()) ||
        new Set(ids).size !== ids.length) return null;
    const once = (kind: string) => {
      const matching = choices.filter(o => o.kind === kind);
      return matching.length === 1 ? matching[0]!.optionId as string : null;
    };
    const allow = once("allow_once"), deny = once("reject_once");
    const original = this.#calls.get(call.toolCallId);
    if (!original && !firstText(call.name, call.title, call.kind)) return null;
    this.#accepted = true;
    const merged = mergeCall(original, call);
    this.#calls.set(call.toolCallId, merged);
    if (allow) {
      const approved = options.settings.permission === ALWAYS_APPROVE ||
        (await options.requestApproval(approvalDetails(merged), signal)).decision === "allow";
      if (signal.aborted) return null;
      if (approved) return allow;
    }
    const tool = toolActivity(merged);
    this.#activity({ ...tool, kind: "denied", ...deniedMessage(localText("denied.permission")) });
    return deny;
  }

  finish(result: unknown, error?: unknown) {
    const reason = isObject(result) ? result.stopReason : null;
    const cancelled = reason === "cancelled" || (error instanceof AgyError && error.kind === "cancelled");
    const failure = error instanceof AgyError ? error : new AgyError("rpc");
    if (reason === "end_turn") this.events.push({ type: "end", text: this.#text, outcome: "completed" });
    else if (cancelled) this.events.push({ type: "end", text: this.#text, outcome: "interrupted" });
    else this.events.push({ type: "end", text: this.#text, outcome: "failed", error: failure.message,
      ...(failure.text ? { errorText: failure.text } : {}) });
    this.events.end();
  }
}
