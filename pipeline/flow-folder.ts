// Reads flow folders from the working tree or from a git revision.
//
// A flow folder `flows/<folder>/` holds these files. `sync.ts` writes them and the deploy reads them.
//
// - `flow.js` is the flow code, exactly as Zendesk has it.
// - `flow.json` has the exact Zendesk name of the flow, as `{ "name": "..." }`.
// - `trigger.json` is the trigger of the flow, a JSON object with a `type`.
// - `permissions.json` is a sorted JSON array of the Zendesk permissions the flow needs.
// - `connections.json` is a sorted JSON array of the connection names the flow uses.
//
// The folder also has `flow.test.ts`, which engineers write and which never reaches Zendesk. A folder
// counts as a flow folder when it has at least one of the five files above.
//
// Functions that take a `revision` read from that git revision. Without a revision they read the
// working tree.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { FlowTrigger } from "./zendesk-client.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");
const flowsDirectory = join(repositoryRoot, "flows");

export const flowFileNames = [
  "flow.js",
  "flow.json",
  "trigger.json",
  "permissions.json",
  "connections.json",
] as const;

export type FlowFileName = (typeof flowFileNames)[number];

export type NameList = { names: string[] } | { problem: string };

export interface FlowFolder {
  folder: string;
  name: string;
  code: string;
  trigger: FlowTrigger;
  permissions: string[];
  connections: string[];
}

export function runGit(gitArguments: string[]): string {
  return execFileSync("git", gitArguments, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

export function readFileAt(revision: string, path: string): string | undefined {
  try {
    return runGit(["show", `${revision}:${path}`]);
  } catch {
    return undefined;
  }
}

export function splitNullSeparated(output: string): string[] {
  return output.split("\0").filter((entry) => entry !== "");
}

// The files of every flow folder at a git revision, by folder name.
export function listFlowFiles(revision: string): Map<string, Set<string>> {
  const flows = new Map<string, Set<string>>();
  const paths = splitNullSeparated(
    runGit(["ls-tree", "-r", "-z", "--name-only", revision, "--", "flows/"]),
  );
  for (const path of paths) {
    const [, name, ...rest] = path.split("/");
    if (name === undefined || rest.length === 0) continue;
    const files = flows.get(name) ?? new Set<string>();
    files.add(rest.join("/"));
    flows.set(name, files);
  }
  return flows;
}

export function parseNameList(text: string | undefined): NameList {
  if (text === undefined) return { problem: "is missing" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: "is not valid JSON" };
  }
  if (
    !Array.isArray(value) ||
    !value.every((item) => typeof item === "string")
  ) {
    return { problem: "is not a JSON array of strings" };
  }
  return { names: [...new Set(value as string[])].sort() };
}

export function namesOf(list: NameList): string[] {
  return "names" in list ? list.names : [];
}

export function difference(left: string[], right: string[]): string[] {
  return left.filter((item) => !right.includes(item));
}

// The Zendesk flow name from `flow.json`, or undefined when the file is missing or has no name.
export function parseFlowName(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value !== "object" || value === null) return undefined;
    const flowName = (value as { name?: unknown }).name;
    return typeof flowName === "string" ? flowName : undefined;
  } catch {
    return undefined;
  }
}

function listWorkingTreeFiles(): Map<string, Set<string>> {
  const flows = new Map<string, Set<string>>();
  if (!existsSync(flowsDirectory)) return flows;
  for (const entry of readdirSync(flowsDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const files = readdirSync(join(flowsDirectory, entry.name));
    flows.set(entry.name, new Set(files));
  }
  return flows;
}

// The names of the flow folders, sorted.
export function listFlowFolders(revision?: string): string[] {
  const filesByFolder =
    revision === undefined ? listWorkingTreeFiles() : listFlowFiles(revision);
  return [...filesByFolder]
    .filter(([, files]) =>
      flowFileNames.some((fileName) => files.has(fileName)),
    )
    .map(([folder]) => folder)
    .sort();
}

// The text of a file in a flow folder, or undefined when the file does not exist.
export function readFlowFile(
  folder: string,
  fileName: FlowFileName,
  revision?: string,
): string | undefined {
  if (revision !== undefined) {
    return readFileAt(revision, `flows/${folder}/${fileName}`);
  }
  try {
    return readFileSync(join(flowsDirectory, folder, fileName), "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function parseTrigger(
  text: string | undefined,
): { trigger: FlowTrigger } | { problem: string } {
  if (text === undefined) return { problem: "is missing" };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: "is not valid JSON" };
  }
  if (
    typeof value !== "object" ||
    value === null ||
    Array.isArray(value) ||
    typeof (value as { type?: unknown }).type !== "string"
  ) {
    return { problem: 'is not a JSON object with a "type"' };
  }
  return { trigger: value as FlowTrigger };
}

function describeRevision(revision: string | undefined): string {
  if (revision === undefined) return "";
  return ` at ${/^[0-9a-f]{40}$/.test(revision) ? revision.slice(0, 7) : revision}`;
}

// Reads and checks all five files of a flow folder. One error lists every problem.
export function readFlowFolder(folder: string, revision?: string): FlowFolder {
  const read = (fileName: FlowFileName) =>
    readFlowFile(folder, fileName, revision);
  const problems: string[] = [];

  const code = read("flow.js");
  if (code === undefined) problems.push("flow.js is missing");

  const flowJson = read("flow.json");
  const name = parseFlowName(flowJson);
  if (flowJson === undefined) {
    problems.push("flow.json is missing");
  } else if (!name) {
    problems.push('flow.json has no "name" text');
  }

  const trigger = parseTrigger(read("trigger.json"));
  if ("problem" in trigger) problems.push(`trigger.json ${trigger.problem}`);

  const permissions = parseNameList(read("permissions.json"));
  if ("problem" in permissions) {
    problems.push(`permissions.json ${permissions.problem}`);
  }

  const connections = parseNameList(read("connections.json"));
  if ("problem" in connections) {
    problems.push(`connections.json ${connections.problem}`);
  }

  if (
    code === undefined ||
    !name ||
    "problem" in trigger ||
    "problem" in permissions ||
    "problem" in connections
  ) {
    throw new Error(
      `flows/${folder}${describeRevision(revision)} cannot be read: ${problems.join(", ")}`,
    );
  }
  return {
    folder,
    name,
    code,
    trigger: trigger.trigger,
    permissions: permissions.names,
    connections: connections.names,
  };
}
