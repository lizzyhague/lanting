import { localText } from "../../i18n/text.ts";
import { localizedPermission, type AgentSettings, type PermissionOption } from "../types.ts";
import type { AcpClient } from "./client.ts";
import { parseConfigOptions } from "./models.ts";
import { AgyError, isObject } from "./process.ts";

export type Config = ReturnType<typeof parseConfigOptions>;
export const ALWAYS_APPROVE = "always-approve";
const modes = [
  ["default", "Default", "permission.agyDefaultDescription"],
  ["accept-edits", "Accept edits", "permission.agyAcceptEditsDescription"],
  ["auto", "Auto", "permission.agyAutoDescription"],
  ["plan", "Plan", "permission.agyPlanDescription"],
] as const;

export function permissions(config?: Config): PermissionOption[] {
  const available = config?.mode?.options;
  const choices = modes.map(([id, label, descriptionKey]) => {
    const offered = available?.find(option => option.value === id);
    if (id === "auto" && !offered) return localizedPermission({
      id, label: localText("permission.agyAutoUnavailable"), description: localText("permission.agyAutoHelp"), disabled: true,
    });
    return localizedPermission({
      id, label: offered?.name ?? label, description: localText(descriptionKey), disabled: !!config && !offered,
    });
  });
  choices.push(localizedPermission({
    id: ALWAYS_APPROVE, label: "Always approve", description: localText("permission.agyAlwaysHelp"),
    danger: true, disabled: !!config && !available?.some(option => option.value === "default"),
  }));
  return choices;
}

export async function applySettings(client: AcpClient, sessionId: string, initial: Config, settings: AgentSettings,
  observe: (config: Config) => void) {
  let config = initial;
  observe(config);
  async function set(key: keyof Config, value: string) {
    const selector = config[key];
    const error = new AgyError(key === "mode" ? "permission" : key);
    if (!selector?.options.some(item => item.value === value)) throw error;
    if (selector.currentValue === value) return;
    const response = await client.request("session/set_config_option", { sessionId, configId: selector.id, value }).catch(cause => {
      if (cause instanceof AgyError && cause.kind === "rpc") throw error;
      throw cause;
    });
    if (!isObject(response)) throw error;
    config = parseConfigOptions(response.configOptions);
    observe(config);
    if (config[key]?.currentValue !== value) throw error;
  }
  const { model, effort, permission } = settings;
  if (model) await set("model", model);
  if (effort) await set("effort", effort);
  const mode = !permission || permission === ALWAYS_APPROVE ? "default" : permission;
  if (!modes.some(([id]) => id === mode)) throw new AgyError("permission");
  await set("mode", mode);
  // Changing a later selector can reset earlier selections.
  if (model && config.model.currentValue !== model) throw new AgyError("model");
  if (effort && config.effort?.currentValue !== effort) throw new AgyError("effort");
  return config;
}
