// Deploys flows from the repository to production.
//
// Usage:
//   node pipeline/deploy.ts --flows '<JSON array of folder names>' [--delete '<JSON array>'] [--dry-run]
//
// The plan job of the deploy workflow makes both lists with `plan-deploy.ts`. `--delete` has
// objects like `{ "folder": "ticket-triage", "name": "Ticket triage" }`. The script reads the flow
// folders from the working tree and finds each production flow by the exact name in `flow.json`.
// A renamed flow is a new flow.
//
// Before it changes anything, the script checks that every connection a flow uses exists in
// production and that no flow name is ambiguous. When a check fails, nothing is changed.
//
// Then it handles the flows to deploy one after the other.
// 1. It creates the production flow when there is none with that name.
// 2. When the published version already has the same code and trigger, the flow is "unchanged".
// 3. It saves a version with the code and trigger and waits until Zendesk has computed the
//    permissions the code needs. The saved version must have the code of `flow.js` and the trigger
//    of `trigger.json`, and the computed permissions must equal `permissions.json`. When they do
//    not, the version is not published.
// 4. It publishes the version. A warning from Zendesk fails the deploy.
// 5. It reads the published version back. Code and trigger must match the repository.
// After that it deletes the flows in `--delete`, found by exact name. A flow that is already gone
// is reported as "already absent".
//
// The first failure stops the run, and flows that were not reached are reported as "not attempted".
// The Zendesk token is revoked at the end, also after a failure.
//
// With `--dry-run` the script uses a read-only token, prints what it would do and changes nothing.
//
// The Zendesk settings are `ZENDESK_SUBDOMAIN`, `ZENDESK_OAUTH_CLIENT_IDENTIFIER` and
// `ZENDESK_OAUTH_CLIENT_SECRET` of the production pipeline client.
//
// The output has only flow names, folder names, version numbers, permission and connection names,
// the first 12 characters of code hashes and the paths where a trigger differs. Warnings from Zendesk
// are shortened and have email addresses removed. The output never has identifiers, the subdomain,
// email addresses or person names.

import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  findTriggerDifferences,
  hashCode,
  normalizeTrigger,
} from "./flow-comparison.ts";
import { difference, readFlowFolder } from "./flow-folder.ts";
import type { FlowFolder } from "./flow-folder.ts";
import { createZendeskClient } from "./zendesk-client.ts";
import type {
  Flow,
  FlowVersion,
  ZendeskClient,
  ZendeskClientOptions,
} from "./zendesk-client.ts";

const productionFlowDescription =
  "Deployed by the CI/CD pipeline. Do not edit in production.";
const hashLength = 12;
const maximumDetailLength = 300;
const emailPattern = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

interface Deletion {
  folder: string;
  name: string;
}

interface Options {
  flows: string[];
  deletions: Deletion[];
  dryRun: boolean;
}

type Action =
  | "created"
  | "updated"
  | "unchanged"
  | "deleted"
  | "already absent"
  | "would create"
  | "would update"
  | "would delete"
  | "failed"
  | "not attempted";

interface Row {
  name: string;
  action: Action;
  version?: number;
  codeHash?: string;
}

interface Outcome {
  rows: Row[];
  problems: string[];
  // True when the run stopped at a check, before it changed anything in production.
  stoppedBeforeChanges: boolean;
}

interface Step {
  name: string;
  run: () => Promise<Row>;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unexpected error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isFolderName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value !== "" &&
    value !== "." &&
    value !== ".." &&
    !/[\\/]/.test(value)
  );
}

function isDeletion(value: unknown): value is Deletion {
  return (
    isRecord(value) &&
    isFolderName(value.folder) &&
    typeof value.name === "string" &&
    value.name !== ""
  );
}

function parseList(text: string | undefined, option: string): unknown[] {
  if (text === undefined) return [];
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error(`The value of ${option} is not valid JSON`);
  }
  if (!Array.isArray(value)) {
    throw new Error(`The value of ${option} is not a JSON array`);
  }
  return value;
}

function readOptions(): Options {
  const { values } = parseArgs({
    options: {
      flows: { type: "string" },
      delete: { type: "string" },
      "dry-run": { type: "boolean", default: false },
    },
  });
  const flows = parseList(values.flows, "--flows");
  if (!flows.every(isFolderName)) {
    throw new Error("--flows must be a JSON array of flow folder names");
  }
  const deletions = parseList(values.delete, "--delete");
  if (!deletions.every(isDeletion)) {
    throw new Error(
      '--delete must be a JSON array of objects like { "folder": "ticket-triage", "name": "Ticket triage" }',
    );
  }
  return {
    flows: [...new Set(flows)],
    deletions: keepFirstOfEachName(deletions),
    dryRun: values["dry-run"],
  };
}

// Two deleted folders can have the same flow name. The production flow is deleted once.
function keepFirstOfEachName(deletions: Deletion[]): Deletion[] {
  const names = new Set<string>();
  return deletions.filter((deletion) => {
    if (names.has(deletion.name)) return false;
    names.add(deletion.name);
    return true;
  });
}

function readSetting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`The setting ${name} is missing`);
  return value;
}

function readZendeskSettings(scope: string): ZendeskClientOptions {
  return {
    subdomain: readSetting("ZENDESK_SUBDOMAIN"),
    clientIdentifier: readSetting("ZENDESK_OAUTH_CLIENT_IDENTIFIER"),
    clientSecret: readSetting("ZENDESK_OAUTH_CLIENT_SECRET"),
    scope,
  };
}

async function revokeToken(client: ZendeskClient): Promise<void> {
  try {
    await client.revokeToken();
  } catch (error) {
    console.warn(`Could not revoke the Zendesk token: ${describeError(error)}`);
  }
}

// Text from Zendesk that goes into a message, without email addresses and not too long.
function cleanText(text: string): string {
  return text.replace(emailPattern, "<email>").slice(0, maximumDetailLength);
}

function describeWarning(warning: unknown): string {
  if (typeof warning === "string") return cleanText(warning);
  if (isRecord(warning) && typeof warning.message === "string") {
    return cleanText(warning.message);
  }
  return cleanText(JSON.stringify(warning) ?? "a warning without text");
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function formatNames(names: string[]): string {
  return names.length === 0 ? "none" : names.join(", ");
}

function findByName(flows: Flow[], name: string): Flow[] {
  return flows.filter((flow) => flow.name === name);
}

// Only used after the checks have shown that at most one production flow has the name.
function findOne(flows: Flow[], name: string): Flow | undefined {
  return flows.find((flow) => flow.name === name);
}

function shortHash(code: string): string {
  return hashCode(code).slice(0, hashLength);
}

// Compares the code and trigger of a version in Zendesk with the flow folder.
function findContentProblems(
  folder: FlowFolder,
  version: FlowVersion,
): string[] {
  const problems: string[] = [];
  if (hashCode(version.code) !== hashCode(folder.code)) {
    problems.push(
      `the code differs (flow.js has the hash ${shortHash(folder.code)}, Zendesk has ${shortHash(version.code)})`,
    );
  }
  if (normalizeTrigger(folder.trigger) !== normalizeTrigger(version.trigger)) {
    const paths = findTriggerDifferences(folder.trigger, version.trigger);
    problems.push(
      `the trigger differs from trigger.json at ${paths.join(", ")}`,
    );
  }
  return problems;
}

// Compares the permissions that Zendesk computed with permissions.json.
function describePermissionMismatch(
  folder: FlowFolder,
  version: FlowVersion,
): string | undefined {
  const required = [...new Set(version.required_scopes)].sort();
  const missing = difference(required, folder.permissions);
  const unused = difference(folder.permissions, required);
  if (missing.length === 0 && unused.length === 0) return undefined;
  const parts = [
    `Zendesk computed other permissions for the code of "${folder.name}" than permissions.json lists.`,
  ];
  if (missing.length > 0) {
    parts.push(
      `Zendesk requires ${formatNames(missing)}, which permissions.json does not list.`,
    );
  }
  if (unused.length > 0) {
    parts.push(
      `permissions.json lists ${formatNames(unused)}, which Zendesk does not require.`,
    );
  }
  parts.push(
    `The version was saved but not published. Fix permissions.json or the code, then deploy again.`,
  );
  return parts.join(" ");
}

// Everything that can be checked without changing production.
async function checkBeforeChanging(
  client: ZendeskClient,
  folders: FlowFolder[],
  deletions: Deletion[],
): Promise<{ problems: string[]; productionFlows: Flow[] }> {
  const problems: string[] = [];

  const foldersByName = new Map<string, string[]>();
  for (const folder of folders) {
    foldersByName.set(folder.name, [
      ...(foldersByName.get(folder.name) ?? []),
      folder.folder,
    ]);
  }
  for (const [name, sameName] of foldersByName) {
    if (sameName.length > 1) {
      problems.push(
        `These folders use the same flow name "${name}": ${sameName.map((folder) => `flows/${folder}`).join(", ")}. Give each flow its own name.`,
      );
    }
  }
  for (const deletion of deletions) {
    const deployed = foldersByName.get(deletion.name);
    if (deployed !== undefined) {
      problems.push(
        `The folder flows/${deletion.folder} is deleted and flows/${deployed[0]} is deployed, and both use the flow name "${deletion.name}". Deleting the flow would remove the flow that is being deployed.`,
      );
    }
  }

  const foldersWithConnections = folders.filter(
    (folder) => folder.connections.length > 0,
  );
  if (foldersWithConnections.length === 0) {
    console.log("Connections: no flow uses a connection");
  } else {
    const existing = new Set(await client.listConnectionNames());
    let checked = 0;
    for (const folder of foldersWithConnections) {
      for (const connection of folder.connections) {
        checked += 1;
        if (!existing.has(connection)) {
          problems.push(
            `The connection "${connection}" used by the flow "${folder.name}" does not exist in production. Create it in Admin Center, then deploy again.`,
          );
        }
      }
    }
    console.log(
      `Connections: checked ${plural(checked, "connection")} in production`,
    );
  }

  const productionFlows = await client.listFlows();
  const names = [
    ...foldersByName.keys(),
    ...deletions.map((deletion) => deletion.name),
  ];
  for (const name of names) {
    const count = findByName(productionFlows, name).length;
    if (count > 1) {
      problems.push(
        `Production has ${count} flows named "${name}". The deploy finds flows by exact name, so it cannot tell which one to use. Rename or delete the extra flows in production, then deploy again.`,
      );
    }
  }
  return { problems, productionFlows };
}

async function deployFlow(
  client: ZendeskClient,
  folder: FlowFolder,
  existing: Flow | undefined,
  dryRun: boolean,
): Promise<Row> {
  const { name } = folder;
  const codeHash = shortHash(folder.code);
  console.log(`${folder.folder}: "${name}"`);

  const published =
    existing === undefined
      ? undefined
      : await client.getPublishedVersion(existing.id);
  if (
    published !== undefined &&
    findContentProblems(folder, published).length === 0
  ) {
    console.log(
      `  Unchanged: production version ${published.version} already has this code and trigger`,
    );
    return { name, action: "unchanged", version: published.version, codeHash };
  }

  const neverPublished = published === undefined;
  if (dryRun) {
    console.log(
      existing === undefined
        ? `  Would create ${name} in production`
        : neverPublished
          ? `  Would publish ${name} for the first time`
          : `  Would update ${name} in production`,
    );
    return {
      name,
      action: neverPublished ? "would create" : "would update",
      codeHash,
    };
  }

  const flow =
    existing ??
    (await client.createFlow({
      name,
      description: productionFlowDescription,
    }));
  if (existing === undefined) console.log("  Created the flow in production");

  const saved = await client.saveVersion(flow.id, {
    code: folder.code,
    trigger: folder.trigger,
  });
  console.log(`  Saved version ${saved.version}`);
  const latest = await client.waitForRequiredScopes(flow.id, {
    version: saved.version,
  });

  const savedProblems = findContentProblems(folder, latest);
  if (savedProblems.length > 0) {
    throw new Error(
      `Zendesk saved version ${saved.version} of "${name}" with other content than the repository has: ${savedProblems.join(" and ")}. The version was not published.`,
    );
  }
  const permissionMismatch = describePermissionMismatch(folder, latest);
  if (permissionMismatch !== undefined) throw new Error(permissionMismatch);
  console.log(
    `  Permissions computed by Zendesk match permissions.json: ${formatNames(folder.permissions)}`,
  );

  const { warnings } = await client.publish(flow.id);
  if (warnings.length > 0) {
    throw new Error(
      `Zendesk published version ${saved.version} of "${name}" but returned ${plural(warnings.length, "warning")}: ${warnings.map((warning) => `"${describeWarning(warning)}"`).join(", ")}. The version is live in production. Review the warnings, then deploy again.`,
    );
  }
  console.log("  Published");

  const live = await client.getPublishedVersion(flow.id);
  if (live === undefined) {
    throw new Error(
      `After publishing, Zendesk reports no published version of "${name}".`,
    );
  }
  const liveProblems = findContentProblems(folder, live);
  if (liveProblems.length > 0) {
    throw new Error(
      `After publishing, the published version of "${name}" does not match the repository: ${liveProblems.join(" and ")}. That version is live in production.`,
    );
  }
  console.log(
    `  Read back production version ${live.version}: code and trigger match`,
  );
  return {
    name,
    action: neverPublished ? "created" : "updated",
    version: live.version,
    codeHash,
  };
}

async function deleteFlow(
  client: ZendeskClient,
  deletion: Deletion,
  existing: Flow | undefined,
  dryRun: boolean,
): Promise<Row> {
  const { name } = deletion;
  console.log(`${deletion.folder}: "${name}" is deleted from the repository`);
  if (existing === undefined) {
    console.log("  Already absent from production, nothing to do");
    return { name, action: "already absent" };
  }
  if (dryRun) {
    console.log(`  Would delete ${name} from production`);
    return { name, action: "would delete" };
  }
  await client.deleteFlow(existing.id);
  if ((await client.findFlow(existing.id)) !== undefined) {
    throw new Error(`Zendesk still has the flow "${name}" after the delete.`);
  }
  console.log("  Deleted, and Zendesk no longer finds it");
  return { name, action: "deleted" };
}

async function run(
  client: ZendeskClient,
  folders: FlowFolder[],
  deletions: Deletion[],
  dryRun: boolean,
): Promise<Outcome> {
  const { problems, productionFlows } = await checkBeforeChanging(
    client,
    folders,
    deletions,
  );
  const steps: Step[] = [
    ...folders.map((folder) => ({
      name: folder.name,
      run: () =>
        deployFlow(
          client,
          folder,
          findOne(productionFlows, folder.name),
          dryRun,
        ),
    })),
    ...deletions.map((deletion) => ({
      name: deletion.name,
      run: () =>
        deleteFlow(
          client,
          deletion,
          findOne(productionFlows, deletion.name),
          dryRun,
        ),
    })),
  ];
  const notAttempted = (skipped: Step[]): Row[] =>
    skipped.map((step) => ({ name: step.name, action: "not attempted" }));

  if (problems.length > 0) {
    return {
      rows: notAttempted(steps),
      problems,
      stoppedBeforeChanges: true,
    };
  }

  const rows: Row[] = [];
  for (const [index, step] of steps.entries()) {
    try {
      rows.push(await step.run());
    } catch (error) {
      rows.push({ name: step.name, action: "failed" });
      rows.push(...notAttempted(steps.slice(index + 1)));
      return {
        rows,
        problems: [describeError(error)],
        stoppedBeforeChanges: false,
      };
    }
  }
  return { rows, problems: [], stoppedBeforeChanges: false };
}

async function deploy(options: Options): Promise<Outcome> {
  let client: ZendeskClient | undefined;
  try {
    const folders = options.flows.map((folder) => readFlowFolder(folder));
    client = createZendeskClient(
      readZendeskSettings(options.dryRun ? "read" : "read write"),
    );
    return await run(client, folders, options.deletions, options.dryRun);
  } catch (error) {
    // Failures while running a step are handled in `run`, so this is always before any change.
    return {
      rows: [],
      problems: [describeError(error)],
      stoppedBeforeChanges: true,
    };
  } finally {
    if (client !== undefined) await revokeToken(client);
  }
}

function escapeCell(text: string): string {
  return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

function renderReport(outcome: Outcome, dryRun: boolean): string {
  const lines = ["## Deploy to production", ""];
  if (dryRun) {
    lines.push(
      "Dry run: nothing was changed in Zendesk. A real run also checks the permissions that Zendesk computes for the code, which Zendesk only does after a version is saved.",
      "",
    );
  }
  if (outcome.rows.length > 0) {
    lines.push(
      "| Flow | Action | Production version | Code hash |",
      "| --- | --- | --- | --- |",
    );
    for (const row of outcome.rows) {
      const hash = row.codeHash === undefined ? "-" : `\`${row.codeHash}\``;
      lines.push(
        `| ${escapeCell(row.name)} | ${row.action} | ${row.version ?? "-"} | ${hash} |`,
      );
    }
    lines.push("");
  }
  if (outcome.problems.length > 0) {
    lines.push(
      dryRun
        ? "The dry run found problems:"
        : outcome.stoppedBeforeChanges
          ? "The deploy stopped before it changed anything in production:"
          : "The deploy failed and stopped at the first failure:",
      "",
      ...outcome.problems.map((problem) => `- ${problem}`),
      "",
    );
  }
  return lines.join("\n");
}

async function main(): Promise<void> {
  const options = readOptions();
  if (options.flows.length === 0 && options.deletions.length === 0) {
    console.log("There is nothing to deploy or delete.");
    return;
  }
  if (options.dryRun) console.log("Dry run: nothing is changed in Zendesk.");

  const outcome = await deploy(options);
  const report = renderReport(outcome, options.dryRun);
  console.log(`\n${report}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  }
  for (const problem of outcome.problems) console.error(`Failed: ${problem}`);
  if (outcome.problems.length > 0) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(describeError(error));
  process.exitCode = 1;
}
