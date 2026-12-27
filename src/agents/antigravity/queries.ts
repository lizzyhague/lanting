import { proxyAvailable } from "../proxy.ts";
import { parseModels } from "./models.ts";
import { AgyError, AgyProcess, agyEnvironment, classifyError, type AgyOptions } from "./process.ts";
import { parseUsage } from "./usage.ts";

type Command = "models" | "usage";
type Flight = { controller: AbortController; result: Promise<string>; readers: number };

async function run(options: AgyOptions, args: string[], useProxy: boolean | undefined, signal: AbortSignal, timeoutMs: number) {
  const proc = new AgyProcess(options, useProxy, args);
  const stop = Promise.withResolvers<never>();
  const abort = () => stop.reject(new AgyError("cancelled"));
  const timer = setTimeout(() => stop.reject(new AgyError("timeout")), timeoutMs);
  signal.addEventListener("abort", abort, { once: true });
  let output = "";
  proc.child.stdout.on("data", (chunk: string) => {
    if (output.length + chunk.length > 2 * 1024 * 1024) stop.reject(new AgyError("incompatible"));
    else output += chunk;
  });
  proc.child.stdin.end();
  try {
    const error = await Promise.race([proc.result, stop.promise]);
    if (error) throw error.kind === "exited" ? classifyError(output) : error;
    return output;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    await proc.close();
  }
}

/** Share the CLI invocation only. Each caller selects its own quota group and may cancel independently. */
export class AgyQueries {
  readonly #options: AgyOptions;
  readonly #timeoutMs: number;
  readonly #flights = new Map<string, Flight>();
  #closed = false;

  constructor(options: AgyOptions, timeoutMs = 15_000) {
    this.#options = options;
    this.#timeoutMs = timeoutMs;
  }

  async models(useProxy?: boolean, signal?: AbortSignal) {
    return parseModels(await this.#query("models", useProxy, signal));
  }

  async usage(useProxy?: boolean, modelId?: string | null, modelLabel?: string, signal?: AbortSignal) {
    return parseUsage(await this.#query("usage", useProxy, signal), modelId, modelLabel);
  }

  async #query(command: Command, useProxy: boolean | undefined, signal?: AbortSignal) {
    if (this.#closed) throw new AgyError("closed");
    if (signal?.aborted) throw new AgyError("cancelled");
    const channel = proxyAvailable(agyEnvironment(useProxy, this.#options.environment));
    const key = command + ":" + channel;
    let flight = this.#flights.get(key);
    if (!flight) {
      const controller = new AbortController();
      const args = command === "models" ? ["models"] : ["usage", "--json"];
      const result = run(this.#options, args, useProxy, controller.signal, this.#timeoutMs)
        .finally(() => {
          if (this.#flights.get(key)?.controller === controller) this.#flights.delete(key);
        });
      flight = { controller, result, readers: 0 };
      this.#flights.set(key, flight);
    }
    flight.readers++;
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(new AgyError("cancelled"));
    signal?.addEventListener("abort", abort, { once: true });
    try {
      return await Promise.race([flight.result, cancelled.promise]);
    } finally {
      signal?.removeEventListener("abort", abort);
      if (--flight.readers === 0 && signal?.aborted) {
        if (this.#flights.get(key) === flight) this.#flights.delete(key);
        flight.controller.abort();
        await flight.result.catch(() => {});
      }
    }
  }

  async close() {
    this.#closed = true;
    const flights = [...this.#flights.values()];
    for (const flight of flights) flight.controller.abort();
    await Promise.allSettled(flights.map(flight => flight.result));
  }
}

export function validNativeId(id: unknown): id is string {
  return typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);
}

export async function deleteConversation(options: AgyOptions, useProxy: boolean | undefined, id: string) {
  if (!validNativeId(id)) throw new AgyError("deletion");
  try {
    const output = await run(options, ["conversations", "clean", "--yes", id], useProxy, new AbortController().signal, 30_000);
    const result = classifyError(output);
    if (result.kind === "busy") throw result;
    if (result.kind !== "missing" && /\b(?:failed|error|skipped)\b/i.test(output)) throw new AgyError("deletion");
  } catch (error) {
    if (error instanceof AgyError && error.kind === "missing") return;
    if (error instanceof AgyError && error.kind === "exited") throw new AgyError("deletion");
    throw error;
  }
}
