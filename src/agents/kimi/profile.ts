import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFile, lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

import { isRecord } from "./local-service.ts";

const EXCLUDE_RULE = "**/.kimi-code/agents/lanting-*.md";

async function excludeProfiles(cwd: string): Promise<void> {
  let exclude: string;
  try {
    const { stdout } = await promisify(execFile)("git", ["-C", cwd, "rev-parse", "--git-path", "info/exclude"], {
      env: { ...process.env, LC_ALL: "C" },
    });
    exclude = resolve(cwd, stdout.trimEnd());
  } catch (error) {
    if (isRecord(error) && typeof error.stderr === "string" && error.stderr.includes("not a git repository")) return;
    throw error;
  }
  let rules = "";
  try {
    if (!(await lstat(exclude)).isFile()) throw new Error("Expected a regular Git exclude file.");
    rules = await readFile(exclude, "utf8");
  } catch (error) {
    if (!isRecord(error) || error.code !== "ENOENT") throw error;
    await mkdir(dirname(exclude), { recursive: true, mode: 0o700 });
  }
  if (!rules.split(/\r?\n/u).includes(EXCLUDE_RULE)) {
    await appendFile(exclude, `\n${EXCLUDE_RULE}\n`, { mode: 0o600 });
  }
}

/** A native session keeps its original profile even when a later group uses different rules. */
export async function writeProfile(cwd: string, prompt: string): Promise<string> {
  const body = `\${base_prompt}\n\n${prompt}`;
  const name = `lanting-${createHash("sha256").update(body).digest("hex").slice(0, 24)}`;
  const content = `---\nname: ${name}\ndescription: lanting group chat\n---\n\n${body}\n`;
  await excludeProfiles(cwd);
  let directory = cwd;
  for (const part of [".kimi-code", "agents"]) {
    directory = join(directory, part);
    try {
      await mkdir(directory, { mode: 0o700 });
    } catch (error) {
      if (!isRecord(error) || error.code !== "EEXIST" || !(await lstat(directory)).isDirectory()) throw error;
    }
  }
  const path = join(directory, `${name}.md`);
  try {
    await writeFile(path, content, { flag: "wx", mode: 0o600 });
  } catch (error) {
    if (!isRecord(error) || error.code !== "EEXIST") throw error;
    if (!(await lstat(path)).isFile() || await readFile(path, "utf8") !== content) {
      throw new Error("Existing Kimi profile does not match its content hash.");
    }
  }
  return name;
}
