// Change facts for a pull request.
//
// Compares the flow folders at the head of the pull request with the base branch and writes a short
// Markdown summary: what changed, which permissions and connections were added or removed, calls
// that need a closer look, whether the deploy will pause for Zendesk admin approval, and who must
// approve. The check fails only when a flow's `connections.json` does not list the connections its
// code uses.
//
// Usage: node pipeline/change-facts.ts [--base <git reference>] [--output <file>]
//
// Without `--base` the base is `origin/$GITHUB_BASE_REF`. The Markdown is printed, written to the
// `--output` file and appended to `$GITHUB_STEP_SUMMARY` when these are set.

import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import {
  findConnectionNames,
  findDirectHttpCalls,
  findDynamicConnectionAccess,
} from "./connection-usage.ts";
import type { Finding } from "./connection-usage.ts";

const marker = "<!-- change-facts -->";
const maximumMarkdownLength = 60_000;
const maximumListedItems = 8;
const repositoryRoot = resolve(import.meta.dirname, "..");

type FlowStatus = "new flow" | "changed" | "deleted";
type TestStatus = "added" | "changed" | "removed" | "unchanged" | "missing";
type NameList = { names: string[] } | { problem: string };

interface FlowFacts {
  name: string;
  status: FlowStatus;
  zendeskNameBefore: string | undefined;
  zendeskNameAfter: string | undefined;
  codeChange: { added: number; removed: number } | undefined;
  triggerBefore: string | undefined;
  triggerAfter: string | undefined;
  permissions: NameList;
  permissionsAdded: string[];
  permissionsRemoved: string[];
  connections: NameList;
  connectionsAdded: string[];
  connectionsRemoved: string[];
  directHttpCalls: Finding[];
  dynamicConnectionLines: number[];
  consistencyProblems: string[];
  tests: TestStatus;
}

interface ApprovalGroup {
  group: string;
  reason: string;
  paths: string[];
}

function runGit(gitArguments: string[]): string {
  return execFileSync("git", gitArguments, {
    cwd: repositoryRoot,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function readFileAt(reference: string, path: string): string | undefined {
  try {
    return runGit(["show", `${reference}:${path}`]);
  } catch {
    return undefined;
  }
}

function splitNullSeparated(output: string): string[] {
  return output.split("\0").filter((entry) => entry !== "");
}

// The files of every flow folder at a git reference, by flow name.
function listFlowFiles(reference: string): Map<string, Set<string>> {
  const flows = new Map<string, Set<string>>();
  const paths = splitNullSeparated(
    runGit(["ls-tree", "-r", "-z", "--name-only", reference, "--", "flows/"]),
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

function parseNameList(text: string | undefined): NameList {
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

function namesOf(list: NameList): string[] {
  return "names" in list ? list.names : [];
}

function difference(left: string[], right: string[]): string[] {
  return left.filter((item) => !right.includes(item));
}

// The Zendesk flow name from `flow.json`, or undefined when the file is missing or has no name.
function parseFlowName(text: string | undefined): string | undefined {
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

function compactJson(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return text.trim();
  }
}

function countCodeLines(
  mergeBase: string,
  flowPath: string,
): { added: number; removed: number } | undefined {
  const output = runGit([
    "diff",
    "--numstat",
    mergeBase,
    "HEAD",
    "--",
    `${flowPath}/flow.js`,
  ]);
  const match = output.match(/^(\d+)\t(\d+)\t/);
  if (!match) return undefined;
  return { added: Number(match[1]), removed: Number(match[2]) };
}

function describeConsistency(
  name: string,
  code: string | undefined,
  connections: NameList,
): string[] {
  if (code === undefined)
    return [`${codeSpan(`flows/${name}/flow.js`)} is missing.`];
  if ("problem" in connections) {
    return [
      `${codeSpan(`flows/${name}/connections.json`)} ${connections.problem}. It must list the connections the code uses, or be an empty list when the code uses none.`,
    ];
  }
  const used = findConnectionNames(code);
  const missing = difference(used, connections.names);
  const unused = difference(connections.names, used);
  if (missing.length === 0 && unused.length === 0) return [];
  const parts = [
    `${codeSpan(`flows/${name}/connections.json`)} does not match the code.`,
  ];
  if (missing.length > 0) {
    parts.push(
      `The code uses ${formatList(missing)}, which connections.json does not list.`,
    );
  }
  if (unused.length > 0) {
    parts.push(
      `connections.json lists ${formatList(unused)}, which the code does not use.`,
    );
  }
  parts.push(
    "Make connections.json list exactly the connections the code uses.",
  );
  return [parts.join(" ")];
}

function collectFlowFacts(
  name: string,
  mergeBase: string,
  beforeFiles: Set<string> | undefined,
  afterFiles: Set<string> | undefined,
  changedPaths: Set<string>,
): FlowFacts {
  const flowPath = `flows/${name}`;
  const status: FlowStatus = !beforeFiles
    ? "new flow"
    : !afterFiles
      ? "deleted"
      : "changed";
  const readBefore = (fileName: string) =>
    beforeFiles ? readFileAt(mergeBase, `${flowPath}/${fileName}`) : undefined;
  const readAfter = (fileName: string) =>
    afterFiles ? readFileAt("HEAD", `${flowPath}/${fileName}`) : undefined;

  const code = readAfter("flow.js");
  const permissionsBefore = namesOf(
    parseNameList(readBefore("permissions.json")),
  );
  const connectionsBefore = namesOf(
    parseNameList(readBefore("connections.json")),
  );
  const permissions: NameList = afterFiles
    ? parseNameList(readAfter("permissions.json"))
    : { names: [] };
  const connections: NameList = afterFiles
    ? parseNameList(readAfter("connections.json"))
    : { names: [] };

  const testPath = `${flowPath}/flow.test.ts`;
  const hadTests = beforeFiles?.has("flow.test.ts") ?? false;
  const hasTests = afterFiles?.has("flow.test.ts") ?? false;
  const tests: TestStatus = !hasTests
    ? hadTests
      ? "removed"
      : "missing"
    : !hadTests
      ? "added"
      : changedPaths.has(testPath)
        ? "changed"
        : "unchanged";

  return {
    name,
    status,
    zendeskNameBefore: parseFlowName(readBefore("flow.json")),
    zendeskNameAfter: parseFlowName(readAfter("flow.json")),
    codeChange: countCodeLines(mergeBase, flowPath),
    triggerBefore: compactJson(readBefore("trigger.json")),
    triggerAfter: compactJson(readAfter("trigger.json")),
    permissions,
    permissionsAdded: difference(namesOf(permissions), permissionsBefore),
    permissionsRemoved: difference(permissionsBefore, namesOf(permissions)),
    connections,
    connectionsAdded: difference(namesOf(connections), connectionsBefore),
    connectionsRemoved: difference(connectionsBefore, namesOf(connections)),
    directHttpCalls: code === undefined ? [] : findDirectHttpCalls(code),
    dynamicConnectionLines:
      code === undefined ? [] : findDynamicConnectionAccess(code),
    consistencyProblems: afterFiles
      ? describeConsistency(name, code, connections)
      : [],
    tests,
  };
}

// Permissions and connections that flows on the base branch already use.
function collectKnownNames(baseReference: string): {
  permissions: string[];
  connections: string[];
} {
  const permissions = new Set<string>();
  const connections = new Set<string>();
  for (const name of listFlowFiles(baseReference).keys()) {
    const path = `flows/${name}`;
    for (const item of namesOf(
      parseNameList(readFileAt(baseReference, `${path}/permissions.json`)),
    )) {
      permissions.add(item);
    }
    for (const item of namesOf(
      parseNameList(readFileAt(baseReference, `${path}/connections.json`)),
    )) {
      connections.add(item);
    }
  }
  return {
    permissions: [...permissions].sort(),
    connections: [...connections].sort(),
  };
}

// Mirrors .github/CODEOWNERS: the most specific rule decides who reviews a file.
function groupApprovals(changedPaths: string[]): ApprovalGroup[] {
  const groups: ApprovalGroup[] = [
    { group: "API owners", reason: "Connection files changed", paths: [] },
    { group: "Security", reason: "Permission files changed", paths: [] },
    { group: "Engineers", reason: "Test files changed", paths: [] },
    { group: "Code owners", reason: "Other files changed", paths: [] },
  ];
  for (const path of changedPaths) {
    const index = /^flows\/[^/]+\/connections\.json$/.test(path)
      ? 0
      : /^flows\/[^/]+\/permissions\.json$/.test(path)
        ? 1
        : /^flows\/[^/]+\/flow\.test\.ts$/.test(path)
          ? 2
          : 3;
    groups[index].paths.push(path);
  }
  return groups.filter((group) => group.paths.length > 0);
}

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function codeSpan(text: string): string {
  return `\`${text.replaceAll("`", "'")}\``;
}

function formatList(items: string[]): string {
  if (items.length === 0) return "none";
  const shown = items.slice(0, maximumListedItems).map(codeSpan).join(", ");
  const hidden = items.length - maximumListedItems;
  return hidden > 0 ? `${shown} and ${hidden} more` : shown;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function table(header: [string, string], rows: [string, string][]): string[] {
  return [
    `| ${header[0]} | ${header[1]} |`,
    "| --- | --- |",
    ...rows.map(
      ([left, right]) => `| ${escapeCell(left)} | ${escapeCell(right)} |`,
    ),
  ];
}

function describeNameChange(
  fileName: string,
  list: NameList,
  added: string[],
  removed: string[],
): string {
  if ("problem" in list) {
    return `Cannot be read: ${codeSpan(fileName)} ${list.problem}.`;
  }
  return `Added: ${formatList(added)}. Removed: ${formatList(removed)}.`;
}

function describeName(facts: FlowFacts): string {
  const before = facts.zendeskNameBefore;
  const after = facts.zendeskNameAfter;
  if (after === undefined) return "flow.json is missing or has no name.";
  if (facts.status === "new flow" || before === undefined) {
    return `New name: ${codeSpan(after)}`;
  }
  return `Changed from ${codeSpan(before)} to ${codeSpan(after)}`;
}

function describeTrigger(facts: FlowFacts): string {
  const before = facts.triggerBefore;
  const after = facts.triggerAfter;
  if (after === undefined) return "trigger.json is missing.";
  if (facts.status === "new flow") return codeSpan(after);
  if (before === after) return `Unchanged: ${codeSpan(after)}`;
  return `Changed from ${before === undefined ? "nothing" : codeSpan(before)} to ${codeSpan(after)}`;
}

function describeCode(facts: FlowFacts): string {
  const change = facts.codeChange;
  if (!change) return "Unchanged";
  if (facts.status === "new flow") {
    return `New file, ${plural(change.added, "line")}`;
  }
  return `Changed, ${plural(change.added, "line")} added and ${change.removed} removed`;
}

function describeFindings(labels: string[]): string {
  if (labels.length === 0) return "None found";
  const shown = labels.slice(0, maximumListedItems).join(", ");
  const hidden = labels.length - maximumListedItems;
  return `Found, review needed: ${shown}${hidden > 0 ? ` and ${hidden} more` : ""}`;
}

function describeTests(status: TestStatus): string {
  switch (status) {
    case "added":
      return "Added";
    case "changed":
      return "Changed";
    case "removed":
      return "Removed";
    case "missing":
      return "Missing. The Tests present check fails until `flow.test.ts` is added.";
    case "unchanged":
      return "Unchanged";
  }
}

function describeConnectionsMatch(facts: FlowFacts): string {
  return facts.consistencyProblems.length === 0
    ? "Yes"
    : "No, see the problems at the top";
}

function renderFlow(facts: FlowFacts): string[] {
  const zendeskName = facts.zendeskNameAfter ?? facts.zendeskNameBefore;
  const title = zendeskName === undefined ? "" : `: "${zendeskName}"`;
  const lines = [`### ${facts.name}${title} (${facts.status})`, ""];
  if (facts.status === "deleted") {
    lines.push(
      "The flow folder is removed. After the merge the deploy deletes the flow from production.",
      "",
      ...table(
        ["Fact", "Result"],
        [
          [
            "Zendesk permissions",
            describeNameChange(
              "permissions.json",
              facts.permissions,
              [],
              facts.permissionsRemoved,
            ),
          ],
          [
            "Connections",
            describeNameChange(
              "connections.json",
              facts.connections,
              [],
              facts.connectionsRemoved,
            ),
          ],
        ],
      ),
    );
    return lines;
  }
  lines.push(
    ...table(
      ["Fact", "Result"],
      [
        ...(facts.zendeskNameBefore === facts.zendeskNameAfter
          ? []
          : [["Name", describeName(facts)] as [string, string]]),
        ["Code (`flow.js`)", describeCode(facts)],
        ["Trigger", describeTrigger(facts)],
        [
          "Zendesk permissions",
          describeNameChange(
            "permissions.json",
            facts.permissions,
            facts.permissionsAdded,
            facts.permissionsRemoved,
          ),
        ],
        [
          "Connections",
          describeNameChange(
            "connections.json",
            facts.connections,
            facts.connectionsAdded,
            facts.connectionsRemoved,
          ),
        ],
        [
          "Direct HTTP calls",
          describeFindings(
            facts.directHttpCalls.map(
              (finding) => `line ${finding.line} ${codeSpan(finding.text)}`,
            ),
          ),
        ],
        [
          "Dynamic connection access",
          describeFindings(
            facts.dynamicConnectionLines.map((line) => `line ${line}`),
          ),
        ],
        ["Connections match the code", describeConnectionsMatch(facts)],
        ["Tests (`flow.test.ts`)", describeTests(facts.tests)],
      ],
    ),
  );
  return lines;
}

function renderDeploy(
  allFacts: FlowFacts[],
  baseName: string,
  known: { permissions: string[]; connections: string[] },
): string[] {
  const needed = allFacts.filter((facts) => facts.status !== "deleted");
  const newPermissions = difference(
    [...new Set(needed.flatMap((facts) => namesOf(facts.permissions)))].sort(),
    known.permissions,
  );
  const newConnections = difference(
    [...new Set(needed.flatMap((facts) => namesOf(facts.connections)))].sort(),
    known.connections,
  );
  const lines = ["### Deploy", ""];
  if (newPermissions.length === 0 && newConnections.length === 0) {
    lines.push(
      `The deploy will not pause. This change needs no permission or connection that is not already used by a flow on \`${baseName}\`.`,
    );
    return lines;
  }
  const rows: [string, string][] = [];
  const tasks: string[] = [];
  if (newPermissions.length > 0) {
    rows.push(["Zendesk permissions", formatList(newPermissions)]);
    tasks.push("approve these permissions in Admin Center");
  }
  if (newConnections.length > 0) {
    rows.push(["Connections", formatList(newConnections)]);
    tasks.push("create these connections in production");
  }
  lines.push(
    `The deploy will pause for Zendesk admin approval: an admin must ${tasks.join(" and ")} before approving the deployment in GitHub.`,
    "",
    ...table(["Needed", `Not used by any flow on \`${baseName}\` yet`], rows),
  );
  return lines;
}

function renderApprovals(changedPaths: string[]): string[] {
  const rows = groupApprovals(changedPaths).map(
    ({ group, reason, paths }): [string, string] => [
      group,
      `${reason}: ${formatList(paths)}`,
    ],
  );
  return ["### Who must approve", "", ...table(["Group", "Why"], rows)];
}

function renderMarkdown(
  allFacts: FlowFacts[],
  changedPaths: string[],
  baseName: string,
  known: { permissions: string[]; connections: string[] },
): string {
  if (allFacts.length === 0) {
    return `${marker}\nNo advanced action flow changed in this pull request.\n`;
  }
  const problems = allFacts.flatMap((facts) => facts.consistencyProblems);
  const lines = [
    marker,
    "## Change facts",
    "",
    `Compared with \`${baseName}\`. ${plural(allFacts.length, "flow")} changed.`,
    "",
  ];
  if (problems.length > 0) {
    lines.push(
      "### Problems to fix",
      "",
      ...problems.map((problem) => `- ${problem}`),
      "",
    );
  }
  for (const facts of allFacts) lines.push(...renderFlow(facts), "");
  lines.push(...renderDeploy(allFacts, baseName, known), "");
  lines.push(...renderApprovals(changedPaths), "");
  const markdown = lines.join("\n");
  if (markdown.length <= maximumMarkdownLength) return markdown;
  return `${markdown.slice(0, maximumMarkdownLength)}\n\nThe summary was cut because it is too long.\n`;
}

function stop(message: string): never {
  console.error(message);
  process.exit(2);
}

const { values: options } = parseArgs({
  options: {
    base: { type: "string" },
    output: { type: "string" },
  },
});
const baseReference =
  options.base ??
  (process.env.GITHUB_BASE_REF
    ? `origin/${process.env.GITHUB_BASE_REF}`
    : undefined);
if (baseReference === undefined) {
  stop("Pass --base <git reference> or set GITHUB_BASE_REF.");
}
const baseName = baseReference.replace(/^origin\//, "");

// The pull request's own changes are measured from the merge base. The permissions and connections
// that are already in use come from the tip of the base branch, because that is what the deploy sees.
let mergeBase: string;
let changedPaths: string[];
try {
  mergeBase = runGit(["merge-base", baseReference, "HEAD"]).trim();
  changedPaths = splitNullSeparated(
    runGit([
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      `${baseReference}...HEAD`,
    ]),
  );
} catch {
  stop(
    `Could not compare HEAD with ${baseReference}. Check that the base exists and that the checkout has the full history (fetch-depth: 0).`,
  );
}

const beforeFlows = listFlowFiles(mergeBase);
const afterFlows = listFlowFiles("HEAD");
const changedFlowNames = [
  ...new Set(
    changedPaths.flatMap((path) => {
      const [first, name, ...rest] = path.split("/");
      return first === "flows" && name !== undefined && rest.length > 0
        ? [name]
        : [];
    }),
  ),
].sort();
const changedPathSet = new Set(changedPaths);
const allFacts = changedFlowNames.map((name) =>
  collectFlowFacts(
    name,
    mergeBase,
    beforeFlows.get(name),
    afterFlows.get(name),
    changedPathSet,
  ),
);

const markdown = renderMarkdown(
  allFacts,
  changedPaths,
  baseName,
  collectKnownNames(baseReference),
);

console.log(markdown);
if (options.output) writeFileSync(options.output, markdown);
if (process.env.GITHUB_STEP_SUMMARY) {
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
}

const problems = allFacts.flatMap((facts) => facts.consistencyProblems);
for (const problem of problems) {
  console.error(`consistency: ${problem}`);
  if (process.env.GITHUB_ACTIONS === "true") {
    console.error(
      `::error title=Connections do not match the code::${problem}`,
    );
  }
}
if (problems.length > 0) process.exitCode = 1;
