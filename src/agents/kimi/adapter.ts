import { proxyAvailable, proxyEnvironment } from "../proxy.ts";
import type { AgentFeatures, UsagePart } from "../../features/index.ts";
import { localText, LocalizedError } from "../../i18n/text.ts";
import { CatalogCache } from "../catalog-cache.ts";
import { ensurePrivateDirectory } from "../../state/atomic-json.ts";
import {
  type AgentAdapter,
  type AgentCatalog,
  type AgentSession,
  localizedPermission,
  type ModelOption,
  type PermissionOption,
  type SessionOptions,
} from "../types.ts";
import { KapClient, type KapModel } from "./kap-client.ts";
import { isRecord, KapError, LocalKimiService } from "./local-service.ts";
import { writeProfile } from "./profile.ts";
import { KimiSession, loginRequired } from "./session.ts";

export type KimiAdapterOptions = { executable: string; stateDirectory: string };

export const KIMI_PERMISSIONS: readonly PermissionOption[] = [
  localizedPermission({
    id: "ask",
    label: localText("permission.ask"),
    description: localText("permission.kimi.ask"),
  }),
  localizedPermission({
    id: "always-approve",
    label: "Always approve",
    description: localText("permission.kimi.alwaysApprove"),
    danger: true,
  }),
];

type Resident = {
  client: KapClient;
  profiles: Map<string, Set<string>>;
  quota?: Promise<UsagePart[]>;
};

export class KimiAdapter implements AgentAdapter {
  readonly kind = "kimi";
  // Release the group's WebSocket after a turn. The shared service and native session survive.
  readonly closeAfterTurn = true;
  readonly #options: KimiAdapterOptions;
  readonly #catalog = new CatalogCache();
  readonly #usage = new Map<string, UsagePart[]>();
  readonly #residents = new Map<boolean, Promise<Resident>>();
  readonly #closing = new AbortController();
  #creating = Promise.resolve();

  readonly features: AgentFeatures = {
    compact: async (session) => {
      if (!(session instanceof KimiSession)) throw new Error("Expected a Kimi session.");
      await session.compact();
    },
    models: async (_cwd, useProxy) => {
      const key = this.#proxied(useProxy) ? "proxy" : "direct";
      return (await this.#catalog.get(key, () => this.#loadCatalog(useProxy))).models;
    },
    permissions: async () => [...KIMI_PERMISSIONS],
    usage: async ({ nativeId, useProxy }) => {
      const quota = await this.#readQuota(useProxy);
      const context = this.#usage.get(nativeId) ?? [{ kind: "context" as const, percent: null }];
      return [...context, ...quota];
    },
    deleteSession: async (id, _cwd, useProxy) => {
      const { client } = await this.#resident(useProxy);
      try {
        await client.deleteSession(id);
      } catch (error) {
        if (!(error instanceof KapError && error.code === 40401)) throw error;
      }
      this.#usage.delete(id);
    },
  };

  constructor(options: KimiAdapterOptions) {
    this.#options = options;
  }

  async close(): Promise<void> {
    this.#closing.abort();
    await Promise.all([...this.#residents.values()].map(async (pending) => {
      const resident = await pending.catch(() => null);
      await resident?.client.service.close();
    }));
  }

  #proxied(useProxy?: boolean): boolean {
    return useProxy !== false && proxyAvailable();
  }

  async #resident(useProxy?: boolean): Promise<Resident> {
    const proxied = this.#proxied(useProxy);
    const previous = this.#residents.get(proxied);
    if (previous) {
      const resident = await previous;
      this.#closing.signal.throwIfAborted();
      if (resident.client.service.running) return resident;
      await resident.client.service.close();
      // Another caller may have installed a replacement while we awaited the same exit.
      if (this.#residents.get(proxied) !== previous) return this.#resident(useProxy);
    }
    this.#closing.signal.throwIfAborted();
    const pending = this.#launch(proxied);
    this.#residents.set(proxied, pending);
    try {
      return await pending;
    } catch (error) {
      this.#residents.delete(proxied);
      throw error;
    }
  }

  async #launch(proxied: boolean): Promise<Resident> {
    const { executable, stateDirectory } = this.#options;
    await ensurePrivateDirectory(stateDirectory);
    const env = proxyEnvironment(proxied);
    delete env.ACCESS_TOKEN;
    delete env.CLAUDE_CODE_OAUTH_TOKEN;
    const service = await LocalKimiService.start({ executable, cwd: stateDirectory, env, signal: this.#closing.signal });
    return { client: new KapClient(service), profiles: new Map() };
  }

  async #loadCatalog(useProxy?: boolean): Promise<AgentCatalog> {
    const { client } = await this.#resident(useProxy);
    const { items } = await client.models();
    return { models: modelOptions(items), permissions: [...KIMI_PERMISSIONS] };
  }

  async #readQuota(useProxy?: boolean): Promise<UsagePart[]> {
    try {
      const resident = await this.#resident(useProxy);
      // Share in-flight account queries only. Each group's context is read separately.
      resident.quota ??= resident.client.usage().then(quotaParts).finally(() => {
        delete resident.quota;
      });
      return await resident.quota;
    } catch {
      return [{ kind: "unavailable" }];
    }
  }

  startSession(options: SessionOptions): Promise<AgentSession> {
    return this.#open(null, options);
  }

  resumeSession(nativeId: string, options: SessionOptions): Promise<AgentSession> {
    return this.#open(nativeId, options);
  }

  async #open(nativeId: string | null, options: SessionOptions): Promise<AgentSession> {
    const resident = await this.#resident(options.useProxy);
    const { client, profiles } = resident;
    const { cwd, settings } = options;
    const config = {
      ...(settings.model ? { model: settings.model } : {}),
      ...(settings.effort ? { thinking: settings.effort } : {}),
    };
    let id = nativeId;
    try {
      if (id === null) {
        // Serialize profile writes and discovery, never the conversations themselves.
        const pending = this.#creating.then(async () => {
          const profile = await writeProfile(cwd, options.systemPrompt);
          const known = profiles.get(cwd);
          if (known && !known.has(profile)) {
            // Reload through an empty session so another group's active turn is never disturbed.
            const scratch = await client.createSession({ cwd });
            try {
              await client.reload(scratch.id);
            } finally {
              await client.deleteSession(scratch.id);
            }
          }
          const created = await client.createSession({ cwd, profile, config });
          profiles.set(cwd, (known ?? new Set<string>()).add(profile));
          return created.id;
        });
        this.#creating = pending.then(() => {}, () => {});
        id = await pending;
      } else {
        if (!profiles.has(cwd)) profiles.set(cwd, new Set());
        await client.settleBackground(id);
        await client.updateConfig(id, config);
      }
      return await KimiSession.open(client, id, options, (key, usage) => this.#usage.set(key, usage));
    } catch (error) {
      if (nativeId === null && id) await client.deleteSession(id).catch(() => {});
      throw loginRequired(error) ? new LocalizedError(localText("error.kimiLogin")) : error;
    }
  }
}

export function quotaParts(response: unknown): UsagePart[] {
  const parts: UsagePart[] = [];
  if (isRecord(response) && response.kind === "ok" && isRecord(response.quota) && isRecord(response.quota.usages)) {
    // monthCode is a breakdown of monthTotal, not a separate allowance.
    for (const key of ["limit5h", "monthTotal"]) {
      const value = response.quota.usages[key];
      if (!isRecord(value) || typeof value.usedRatio !== "number" || !Number.isFinite(value.usedRatio)) continue;
      const reset = typeof value.resetAt === "string" ? Date.parse(value.resetAt) : NaN;
      parts.push({
        kind: "quota",
        window: key === "limit5h" ? { minutes: 300 } : { name: "Monthly" },
        left: Math.max(0, Math.min(100, 100 - value.usedRatio * 100)),
        ...(Number.isFinite(reset) ? { resetsAt: new Date(reset).toISOString() } : {}),
      });
    }
  }
  return parts.length ? parts : [{ kind: "unavailable" }];
}

export function modelOptions(items: KapModel[]): ModelOption[] {
  return items.map((item) => ({
    id: item.model,
    label: item.display_name || item.model,
    description: item.provider ?? "",
    efforts: item.support_efforts ?? [],
    ...(item.default_effort ? { defaultEffort: item.default_effort } : {}),
  }));
}
