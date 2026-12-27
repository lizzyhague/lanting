import { stripVTControlCharacters } from "node:util";
import type { ModelOption } from "../types.ts";
import { AgyError, isObject } from "./process.ts";

const effortSuffix = /-(none|minimal|low|medium|high|xhigh|extra|max)$/i;

/** The CLI flattens effort choices. Parenthesized model variants are independent IDs. */
export function parseModels(output: string): ModelOption[] {
  const models = new Map<string, ModelOption>();
  for (const line of stripVTControlCharacters(output).split(/[\r\n]/)) {
    const row = /^([a-z0-9][\w./-]*)(?:\s{2,}|\t)(.+)$/u.exec(line.trim());
    if (!row) continue;
    let id = row[1]!, label = row[2]!;
    const suffix = effortSuffix.exec(id)?.[1]?.toLowerCase();
    const level = /\s+\(([^()]+)\)$/.exec(label);
    const effort = suffix && level?.[1]?.toLowerCase() === suffix ? suffix : undefined;
    if (effort) {
      id = id.slice(0, -effort.length - 1);
      label = label.slice(0, level!.index);
    }
    const model: ModelOption = models.get(id) ?? { id, label, description: "", efforts: [] };
    if (effort && !model.efforts.includes(effort)) {
      model.defaultEffort ??= effort;
      model.efforts.push(effort);
    }
    models.set(id, model);
  }
  if (!models.size) throw new AgyError("incompatible");
  return [...models.values()];
}

type Choice = { value: string; name: string; description: string };
type Selector = { id: string; currentValue: string; options: Choice[] };

function choices(raw: unknown): Choice[] {
  if (!Array.isArray(raw)) throw new AgyError("incompatible");
  return raw.flatMap(item => {
    if (!isObject(item)) throw new AgyError("incompatible");
    if (Array.isArray(item.options)) return choices(item.options);
    if (typeof item.value !== "string" || !item.value || typeof item.name !== "string") throw new AgyError("incompatible");
    return [{ value: item.value, name: item.name, description: typeof item.description === "string" ? item.description : "" }];
  });
}

export function parseConfigOptions(raw: unknown) {
  if (!Array.isArray(raw)) throw new AgyError("incompatible");
  const entries = raw.filter(isObject);
  function selector(...keys: string[]): Selector | undefined {
    const entry = entries.find(item => keys.some(key => item.id === key || item.category === key));
    if (!entry) return;
    if (typeof entry.id !== "string" || typeof entry.currentValue !== "string") {
      throw new AgyError("incompatible");
    }
    const options = choices(entry.options);
    if (!options.some(option => option.value === entry.currentValue)) throw new AgyError("incompatible");
    return { id: entry.id, currentValue: entry.currentValue, options };
  }
  const model = selector("model");
  if (!model) throw new AgyError("incompatible");
  return { model, effort: selector("thinking_level", "thought_level"), mode: selector("mode") };
}

/** ACP describes efforts only for its active model. Restored choices are not defaults. */
export function reconcileModels(candidates: ModelOption[], config: ReturnType<typeof parseConfigOptions>, fresh = false): ModelOption[] {
  const { model, effort } = config;
  return model.options.map(({ value: id, name: label, description }) => {
    const candidate = candidates.find(option => option.id === id);
    const active = id === model.currentValue;
    const efforts = active ? effort?.options.map(option => option.value) ?? [] : [...(candidate?.efforts ?? [])];
    const preferred = active && fresh ? effort?.currentValue : candidate?.defaultEffort;
    const defaultEffort = efforts.find(value => value.toLowerCase() === preferred?.toLowerCase());
    return { id, label, description, efforts, ...(defaultEffort ? { defaultEffort } : {}) };
  });
}
