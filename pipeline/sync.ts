// Syncs the published sandbox flows into the repository.
//
// For every flow in the Zendesk sandbox that has a published version, this script builds the five
// files of the flow folder (`flow.js`, `flow.json`, `trigger.json`, `permissions.json` and
// `connections.json`) and compares them with the main branch. A flow that differs gets the branch
// `sync/<folder>` and one pull request. Drafts are ignored, so publishing a flow in the sandbox is
// the signal that it is ready for review. The script never writes `flow.test.ts`, because engineers
// own the tests.
//
// An existing branch keeps its commits, including the test commits of engineers. The script adds a
// new commit on top and never pushes with force.
//
// Usage: node pipeline/sync.ts [--dry-run]
//
// The Zendesk settings are `ZENDESK_SUBDOMAIN`, `ZENDESK_OAUTH_CLIENT_IDENTIFIER` and
// `ZENDESK_OAUTH_CLIENT_SECRET`. Git and the GitHub CLI must be signed in. The workflow sets
// `GH_TOKEN` and the git identity. Start the script on the main branch with a clean working tree.
//
// With `--dry-run` the script reads Zendesk, compares and prints what it would do. It makes no
// change in Git or GitHub.
//
// The output has only flow names, folder names, version numbers, file names and statuses.

import { appendFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { findConnectionNames } from "./connection-usage.ts";
import { runCommand } from "./run-command.ts";
import { createZendeskClient } from "./zendesk-client.ts";
import type {
  FlowVersion,
  ZendeskClient,
  ZendeskClientOptions,
} from "./zendesk-client.ts";

const baseBranch = "main";
const repositoryRoot = resolve(import.meta.dirname, "..");
const requiredScopesTimeoutMilliseconds = 60_000;
const syncedFileNames = [
  "flow.js",
  "flow.json",
  "trigger.json",
  "permissions.json",
  "connections.json",
] as const;

type SyncedFileName = (typeof syncedFileNames)[number];
type SyncedFiles = Record<SyncedFileName, string>;

interface SandboxFlow {
  name: string;
  folder: string;
  version: number;
  files: SyncedFiles;
}

interface Comparison {
  isNewFlow: boolean;
  changedFileNames: SyncedFileName[];
}

interface PullRequest {
  number: number;
  url: string;
}

interface FlowReport {
  flowName: string;
  folder: string;
  version: number | undefined;
  result: string;
  failed: boolean;
  pullRequestUrl?: string;
}

function git(gitArguments: string[]): Promise<string> {
  return runCommand("git", gitArguments, { workingDirectory: repositoryRoot });
}

function gitHub(gitHubArguments: string[]): Promise<string> {
  return runCommand("gh", gitHubArguments, {
    workingDirectory: repositoryRoot,
  });
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unexpected error";
}

// Prints a flow that cannot be synced and keeps it for the summary.
function reportProblem(reports: FlowReport[], report: FlowReport): void {
  console.error(`${report.folder}: "${report.flowName}": ${report.result}`);
  reports.push(report);
}

function readSetting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`The setting ${name} is missing`);
  return value;
}

function readZendeskSettings(): ZendeskClientOptions {
  return {
    subdomain: readSetting("ZENDESK_SUBDOMAIN"),
    clientIdentifier: readSetting("ZENDESK_OAUTH_CLIENT_IDENTIFIER"),
    clientSecret: readSetting("ZENDESK_OAUTH_CLIENT_SECRET"),
    scope: "read",
  };
}

// "Ticket triage" becomes "ticket-triage".
function toFolderName(flowName: string): string {
  return flowName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

function buildFiles(flowName: string, version: FlowVersion): SyncedFiles {
  return {
    "flow.js": version.code,
    "flow.json": formatJson({ name: flowName }),
    "trigger.json": formatJson(version.trigger),
    "permissions.json": formatJson([...version.required_scopes].sort()),
    "connections.json": formatJson(findConnectionNames(version.code)),
  };
}

async function readPublishedFlows(
  client: ZendeskClient,
  reports: FlowReport[],
): Promise<SandboxFlow[]> {
  const flows: SandboxFlow[] = [];
  for (const flow of await client.listFlows()) {
    if (flow.published_version_id === null) continue;
    const folder = toFolderName(flow.name);
    try {
      const version = await client.waitForPublishedVersion(flow.id, {
        timeoutMilliseconds: requiredScopesTimeoutMilliseconds,
      });
      if (version === undefined) continue;
      flows.push({
        name: flow.name,
        folder,
        version: version.version,
        files: buildFiles(flow.name, version),
      });
    } catch (error) {
      reportProblem(reports, {
        flowName: flow.name,
        folder: folder || "none",
        version: undefined,
        result: `Failed to read the published version: ${describeError(error)}`,
        failed: true,
      });
    }
  }
  return flows.sort((first, second) =>
    first.folder.localeCompare(second.folder),
  );
}

async function revokeToken(client: ZendeskClient): Promise<void> {
  try {
    await client.revokeToken();
  } catch (error) {
    console.warn(`Could not revoke the Zendesk token: ${describeError(error)}`);
  }
}

async function readSandboxFlows(reports: FlowReport[]): Promise<SandboxFlow[]> {
  const client = createZendeskClient(readZendeskSettings());
  try {
    return await readPublishedFlows(client, reports);
  } finally {
    await revokeToken(client);
  }
}

// Two flows with the same folder name would overwrite each other, so neither is synced.
function chooseFlowsToSync(
  flows: SandboxFlow[],
  reports: FlowReport[],
): SandboxFlow[] {
  const flowsByFolder = new Map<string, SandboxFlow[]>();
  for (const flow of flows) {
    flowsByFolder.set(flow.folder, [
      ...(flowsByFolder.get(flow.folder) ?? []),
      flow,
    ]);
  }
  const chosen: SandboxFlow[] = [];
  for (const flow of flows) {
    const sameFolder = flowsByFolder.get(flow.folder) ?? [];
    let reason: string | undefined;
    if (flow.folder === "") {
      reason = "the name has no letters or digits to make a folder name from";
    } else if (sameFolder.length > 1) {
      reason = `${sameFolder.length} flows map to the same folder name, rename one of them in the sandbox`;
    }
    if (reason === undefined) {
      chosen.push(flow);
      continue;
    }
    reportProblem(reports, {
      flowName: flow.name,
      folder: flow.folder || "none",
      version: flow.version,
      result: `Skipped: ${reason}`,
      failed: true,
    });
  }
  return chosen;
}

async function readOptionalFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

function flowFilePath(folder: string, fileName: string): string {
  return join(repositoryRoot, "flows", folder, fileName);
}

// Compares with the files of the main branch, which is the checked-out working tree.
async function compareWithBaseBranch(flow: SandboxFlow): Promise<Comparison> {
  const changedFileNames: SyncedFileName[] = [];
  let isNewFlow = false;
  for (const fileName of syncedFileNames) {
    const current = await readOptionalFile(flowFilePath(flow.folder, fileName));
    if (fileName === "flow.js") isNewFlow = current === undefined;
    if (current !== flow.files[fileName]) changedFileNames.push(fileName);
  }
  return { isNewFlow, changedFileNames };
}

function describePullRequest(
  flow: SandboxFlow,
  isNewFlow: boolean,
): { title: string; body: string } {
  const action = isNewFlow ? "add" : "update";
  return {
    title: `feat(${flow.folder}): ${action} flow from sandbox`,
    body: [
      `This pull request brings the published sandbox version of the flow "${flow.name}" into \`flows/${flow.folder}\`.`,
      "",
      `- Sandbox version: ${flow.version}`,
      "- The sync writes `flow.js`, `flow.json`, `trigger.json`, `permissions.json` and `connections.json`. To change them, change the flow in the sandbox and publish it again.",
      "- The tests in `flow.test.ts` are owned by engineers. The sync never changes that file.",
      "- The Change facts comment on this pull request lists what changed.",
    ].join("\n"),
  };
}

async function checkRepositoryState(dryRun: boolean): Promise<void> {
  const branch = (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
  if (branch !== baseBranch) {
    throw new Error(
      `The sync compares flows with the ${baseBranch} branch, so it must start on that branch`,
    );
  }
  if (dryRun) return;
  if ((await git(["status", "--porcelain"])).trim() !== "") {
    throw new Error("The working tree has uncommitted changes");
  }
}

async function writeFlowFiles(flow: SandboxFlow): Promise<void> {
  const folderPath = join(repositoryRoot, "flows", flow.folder);
  await mkdir(folderPath, { recursive: true });
  for (const fileName of syncedFileNames) {
    await writeFile(join(folderPath, fileName), flow.files[fileName]);
  }
}

// Checks out the sync branch, writes the files and commits them when they differ from the branch.
// Returns whether a commit was pushed.
async function commitToSyncBranch(
  flow: SandboxFlow,
  branch: string,
): Promise<boolean> {
  const remoteBranch = await git([
    "ls-remote",
    "--heads",
    "origin",
    `refs/heads/${branch}`,
  ]);
  if (remoteBranch.trim() === "") {
    console.log(`  Creating the branch ${branch} from ${baseBranch}`);
    await git(["checkout", "--quiet", "-B", branch, baseBranch]);
  } else {
    console.log(`  Adding to the existing branch ${branch}`);
    await git(["fetch", "--quiet", "origin", branch]);
    await git(["checkout", "--quiet", "-B", branch, "FETCH_HEAD"]);
  }

  await writeFlowFiles(flow);
  const folderPath = `flows/${flow.folder}`;
  await git(["add", "--", folderPath]);
  const stagedFiles = await git([
    "diff",
    "--cached",
    "--name-only",
    "--",
    folderPath,
  ]);
  if (stagedFiles.trim() === "") {
    console.log("  The branch already has these files, so there is no commit");
    return false;
  }

  await git([
    "commit",
    "--quiet",
    "--message",
    `feat(${flow.folder}): sync sandbox version ${flow.version}`,
  ]);
  await git(["push", "--quiet", "origin", branch]);
  console.log("  Pushed a new commit");
  return true;
}

async function findOpenPullRequest(
  branch: string,
): Promise<PullRequest | undefined> {
  const output = await gitHub([
    "pr",
    "list",
    "--head",
    branch,
    "--base",
    baseBranch,
    "--state",
    "open",
    "--json",
    "number,url",
    "--limit",
    "1",
  ]);
  const rows: unknown = JSON.parse(output);
  if (!Array.isArray(rows)) {
    throw new Error("gh pr list returned an unexpected answer");
  }
  if (rows.length === 0) return undefined;
  const { number, url } = rows[0] as { number?: unknown; url?: unknown };
  if (typeof number !== "number" || typeof url !== "string") {
    throw new Error("gh pr list returned an unexpected answer");
  }
  return { number, url };
}

// Opens the pull request, or updates the title and body of the open one.
async function openOrUpdatePullRequest(
  branch: string,
  text: { title: string; body: string },
): Promise<{ action: "opened" | "updated"; url: string }> {
  const existing = await findOpenPullRequest(branch);
  if (existing !== undefined) {
    // `gh pr edit` also reads project data, which the GitHub App token cannot access.
    await gitHub([
      "api",
      "--method",
      "PATCH",
      `repos/{owner}/{repo}/pulls/${existing.number}`,
      "--raw-field",
      `title=${text.title}`,
      "--raw-field",
      `body=${text.body}`,
    ]);
    return { action: "updated", url: existing.url };
  }
  const output = await gitHub([
    "pr",
    "create",
    "--base",
    baseBranch,
    "--head",
    branch,
    "--title",
    text.title,
    "--body",
    text.body,
  ]);
  return { action: "opened", url: output.trim().split("\n").at(-1) ?? "" };
}

// Discards anything left over from a failed run, then goes back to the main branch.
async function returnToBaseBranch(folder: string): Promise<void> {
  await git(["checkout", "--quiet", "--force", baseBranch]);
  await git(["clean", "--quiet", "--force", "-d", "--", `flows/${folder}`]);
}

async function syncFlow(
  flow: SandboxFlow,
  dryRun: boolean,
): Promise<FlowReport> {
  const report = {
    flowName: flow.name,
    folder: flow.folder,
    version: flow.version,
    failed: false,
  };
  console.log(
    `${flow.folder}: "${flow.name}", sandbox version ${flow.version}`,
  );
  try {
    const comparison = await compareWithBaseBranch(flow);
    if (comparison.changedFileNames.length === 0) {
      console.log(`  Identical to ${baseBranch}, nothing to do`);
      return { ...report, result: `No change from ${baseBranch}` };
    }

    const kind = comparison.isNewFlow ? "New flow" : "Changed flow";
    const text = describePullRequest(flow, comparison.isNewFlow);
    const branch = `sync/${flow.folder}`;
    console.log(
      `  ${kind}, differs from ${baseBranch} in: ${comparison.changedFileNames.join(", ")}`,
    );
    if (dryRun) {
      console.log(
        `  Would use the branch ${branch} and the pull request title "${text.title}"`,
      );
      return {
        ...report,
        result: `Dry run: ${kind.toLowerCase()}, would sync`,
      };
    }

    const committed = await commitToSyncBranch(flow, branch);
    const pullRequest = await openOrUpdatePullRequest(branch, text);
    console.log(`  Pull request ${pullRequest.action}: ${pullRequest.url}`);
    return {
      ...report,
      result: `Pull request ${pullRequest.action}, ${committed ? "new commit pushed" : "no new commit needed"}`,
      pullRequestUrl: pullRequest.url,
    };
  } catch (error) {
    console.error(`  Failed: ${describeError(error)}`);
    return {
      ...report,
      result: `Failed: ${describeError(error)}`,
      failed: true,
    };
  } finally {
    if (!dryRun) await returnToBaseBranch(flow.folder);
  }
}

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function writeSummary(reports: FlowReport[], dryRun: boolean): void {
  const summaryPath = process.env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  const lines = ["## Sync", ""];
  if (dryRun) {
    lines.push("Dry run: nothing was changed in Git or GitHub.", "");
  }
  if (reports.length === 0) {
    lines.push("No flow in the sandbox has a published version.");
  } else {
    lines.push(
      "| Flow | Folder | Sandbox version | Result |",
      "| --- | --- | --- | --- |",
    );
    for (const report of reports) {
      const link = report.pullRequestUrl
        ? ` ([pull request](${report.pullRequestUrl}))`
        : "";
      lines.push(
        `| ${escapeCell(report.flowName)} | ${report.folder} | ${report.version ?? "-"} | ${escapeCell(report.result)}${link} |`,
      );
    }
  }
  appendFileSync(summaryPath, `${lines.join("\n")}\n`);
}

async function main(): Promise<void> {
  const { values } = parseArgs({
    options: { "dry-run": { type: "boolean", default: false } },
  });
  const dryRun = values["dry-run"];
  if (dryRun) console.log("Dry run: nothing is changed in Git or GitHub.");

  await checkRepositoryState(dryRun);

  const reports: FlowReport[] = [];
  const flows = chooseFlowsToSync(await readSandboxFlows(reports), reports);
  console.log(
    `${flows.length} sandbox flow${flows.length === 1 ? "" : "s"} with a published version to check`,
  );
  for (const flow of flows) {
    reports.push(await syncFlow(flow, dryRun));
  }

  writeSummary(reports, dryRun);
  if (reports.some((report) => report.failed)) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(describeError(error));
  process.exitCode = 1;
}
