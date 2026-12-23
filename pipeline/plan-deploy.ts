// Plans a deploy. It decides which flows to deploy or delete and whether a Zendesk admin must act
// first. It has no Zendesk access and needs no secrets.
//
// Usage:
//   node pipeline/plan-deploy.ts --before <commit> --after <commit>
//   node pipeline/plan-deploy.ts --all
//
// `--before` and `--after` are the commits of a push to the main branch.
// - A flow is deployed when one of its flow files changed between the two commits.
// - A flow is deleted when its folder exists at `--before` and not at `--after`. The name of the
//   Zendesk flow comes from `flow.json` at `--before`. The production flow stays when a remaining
//   folder uses the same flow name, for example after a folder rename.
// - When `--before` is all zeros, the push created the branch and every flow counts as new.
// - A permission or connection is new when a flow at `--after` uses it and no flow at `--before`
//   does. Permissions are approved for the whole Zendesk account, so a permission that any flow
//   already needs is not new. Anything new needs a Zendesk admin before the deploy continues.
//
// `--all` plans a deploy of every flow folder in the working tree and deletes nothing. It is for
// the first setup and for recovery, so every permission and connection that a flow uses counts as
// new.
//
// The result is `needs-admin-approval` (true or false), `flows-to-deploy` (a JSON array of folder
// names) and `flows-to-delete` (a JSON array of `{ folder, name }`). It is printed and appended to
// the file in `GITHUB_OUTPUT`. A plain Markdown summary is appended to `GITHUB_STEP_SUMMARY`.

import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  difference,
  flowFileNames,
  listFlowFolders,
  namesOf,
  parseFlowName,
  parseNameList,
  readFlowFile,
  readFlowFolder,
  runGit,
  splitNullSeparated,
} from "./flow-folder.ts";
import type { FlowFolder } from "./flow-folder.ts";

interface FlowToDelete {
  folder: string;
  name: string;
}

interface Plan {
  description: string;
  isFullDeploy: boolean;
  flowsToDeploy: FlowFolder[];
  flowsToDelete: FlowToDelete[];
  notes: string[];
  newPermissions: string[];
  newConnections: string[];
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unexpected error";
}

function shorten(commit: string): string {
  return commit.slice(0, 7);
}

function codeSpan(text: string): string {
  return `\`${text.replaceAll("`", "'")}\``;
}

function formatNames(names: string[]): string {
  return names.map(codeSpan).join(", ");
}

// The full hash of a commit that exists in this checkout.
function resolveCommit(reference: string, option: string): string {
  if (reference === "" || reference.startsWith("-")) {
    throw new Error(`The value of ${option} is not a commit`);
  }
  try {
    return runGit([
      "rev-parse",
      "--verify",
      "--quiet",
      `${reference}^{commit}`,
    ]).trim();
  } catch (error) {
    throw new Error(
      `The commit given with ${option} is not in this checkout. Check out the full history, for example with fetch-depth 0. To deploy everything on the main branch, run the workflow again with the Run workflow button.`,
      { cause: error },
    );
  }
}

// The flow folders with a changed flow file between two commits.
function listChangedFolders(before: string, after: string): Set<string> {
  const paths = splitNullSeparated(
    runGit([
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      before,
      after,
      "--",
      "flows/",
    ]),
  );
  const folders = new Set<string>();
  for (const path of paths) {
    const [, folder, fileName, ...rest] = path.split("/");
    if (
      folder !== undefined &&
      rest.length === 0 &&
      flowFileNames.some((flowFileName) => flowFileName === fileName)
    ) {
      folders.add(folder);
    }
  }
  return folders;
}

// The permissions and connections that the flow folders at a revision use. A file that cannot be
// read counts as an empty list, so a broken file in the commit before a push cannot block the push
// that fixes it. That only makes the plan ask for more approval, never for less. The flows that
// are deployed are read strictly before this runs.
function collectNames(revision: string | undefined): {
  permissions: string[];
  connections: string[];
} {
  const permissions = new Set<string>();
  const connections = new Set<string>();
  for (const folder of listFlowFolders(revision)) {
    const permissionList = parseNameList(
      readFlowFile(folder, "permissions.json", revision),
    );
    for (const name of namesOf(permissionList)) permissions.add(name);
    const connectionList = parseNameList(
      readFlowFile(folder, "connections.json", revision),
    );
    for (const name of namesOf(connectionList)) connections.add(name);
  }
  return {
    permissions: [...permissions].sort(),
    connections: [...connections].sort(),
  };
}

function planFlowsToDelete(
  before: string,
  after: string,
): { flowsToDelete: FlowToDelete[]; notes: string[] } {
  const foldersBefore = listFlowFolders(before);
  const foldersAfter = listFlowFolders(after);
  const namesAfter = new Set(
    foldersAfter.flatMap((folder) => {
      const name = parseFlowName(readFlowFile(folder, "flow.json", after));
      return name === undefined ? [] : [name];
    }),
  );
  const flowsToDelete: FlowToDelete[] = [];
  const notes: string[] = [];
  for (const folder of foldersBefore) {
    if (foldersAfter.includes(folder)) continue;
    const name = parseFlowName(readFlowFile(folder, "flow.json", before));
    if (name === undefined || name === "") {
      throw new Error(
        `The folder flows/${folder} was deleted, but its flow.json at ${shorten(before)} has no readable name. The Zendesk flow to delete cannot be identified, so delete it in production by hand.`,
      );
    }
    if (namesAfter.has(name)) {
      notes.push(
        `The folder ${codeSpan(`flows/${folder}`)} was deleted, but another folder still deploys a flow named ${codeSpan(name)}, so the production flow stays.`,
      );
      continue;
    }
    flowsToDelete.push({ folder, name });
  }
  return { flowsToDelete, notes };
}

// Flows are matched by name, so a flow whose name changed in `flow.json` is a new flow in production.
function describeRenamedFlows(before: string, after: string): string[] {
  const foldersBefore = listFlowFolders(before);
  const notes: string[] = [];
  for (const folder of listFlowFolders(after)) {
    if (!foldersBefore.includes(folder)) continue;
    const oldName = parseFlowName(readFlowFile(folder, "flow.json", before));
    const newName = parseFlowName(readFlowFile(folder, "flow.json", after));
    if (oldName === undefined || newName === undefined) continue;
    if (oldName === newName) continue;
    notes.push(
      `The flow in ${codeSpan(`flows/${folder}`)} was renamed from ${codeSpan(oldName)} to ${codeSpan(newName)}. Flows are matched by name, so the deploy creates ${codeSpan(newName)} as a new flow. The flow ${codeSpan(oldName)} stays in production until someone deletes it there.`,
    );
  }
  return notes;
}

function planPush(beforeReference: string, afterReference: string): Plan {
  const after = resolveCommit(afterReference, "--after");
  // A branch that is created by the push has no commit before it.
  const before = /^0+$/.test(beforeReference)
    ? undefined
    : resolveCommit(beforeReference, "--before");

  const foldersAfter = listFlowFolders(after);
  const changedFolders =
    before === undefined
      ? new Set(foldersAfter)
      : listChangedFolders(before, after);

  // Reading every flow to deploy now fails the plan early, before anyone is asked to approve.
  const flowsToDeploy = foldersAfter
    .filter((folder) => changedFolders.has(folder))
    .map((folder) => readFlowFolder(folder, after));

  const { flowsToDelete, notes } =
    before === undefined
      ? { flowsToDelete: [], notes: [] }
      : planFlowsToDelete(before, after);
  if (before !== undefined) notes.push(...describeRenamedFlows(before, after));

  const usedAfter = collectNames(after);
  const usedBefore =
    before === undefined
      ? { permissions: [], connections: [] }
      : collectNames(before);

  return {
    description:
      before === undefined
        ? `The push created the branch, so every flow folder at commit ${codeSpan(shorten(after))} counts as new.`
        : `Changes from commit ${codeSpan(shorten(before))} to commit ${codeSpan(shorten(after))}.`,
    isFullDeploy: false,
    flowsToDeploy,
    flowsToDelete,
    notes,
    newPermissions: difference(usedAfter.permissions, usedBefore.permissions),
    newConnections: difference(usedAfter.connections, usedBefore.connections),
  };
}

function planAll(): Plan {
  const used = collectNames(undefined);
  return {
    description:
      "Every flow folder in the repository is deployed and nothing is deleted.",
    isFullDeploy: true,
    flowsToDeploy: listFlowFolders().map((folder) => readFlowFolder(folder)),
    flowsToDelete: [],
    notes: [],
    newPermissions: used.permissions,
    newConnections: used.connections,
  };
}

function renderAdminApproval(plan: Plan): string[] {
  const tasks: string[] = [];
  if (plan.newPermissions.length > 0) {
    tasks.push(
      `In production Admin Center, approve these permissions on the Permissions page: ${formatNames(plan.newPermissions)}`,
    );
  }
  if (plan.newConnections.length > 0) {
    tasks.push(
      `Create these connections in production: ${formatNames(plan.newConnections)}`,
    );
  }
  if (tasks.length === 0) {
    return [
      plan.isFullDeploy
        ? "Not needed. No flow uses a permission or connection."
        : "Not needed. No flow uses a permission or connection that was not already used before this change.",
    ];
  }
  return [
    ...(plan.isFullDeploy
      ? [
          "This is a full deploy, so the lists include every permission and connection that a flow uses. Skip the ones that are already approved or created.",
          "",
        ]
      : []),
    "A Zendesk admin must do this before the deployment can continue:",
    "",
    ...tasks.map((task) => `- ${task}`),
    "",
    "Then approve the deployment in GitHub.",
  ];
}

function renderSummary(plan: Plan): string {
  const lines = ["## Deploy plan", "", plan.description, ""];

  lines.push("### Flows to deploy", "");
  if (plan.flowsToDeploy.length === 0) lines.push("None.");
  for (const flow of plan.flowsToDeploy) {
    lines.push(
      `- ${codeSpan(flow.name)} from ${codeSpan(`flows/${flow.folder}`)}`,
    );
  }

  lines.push("", "### Flows to delete from production", "");
  if (plan.flowsToDelete.length === 0) lines.push("None.");
  for (const flow of plan.flowsToDelete) {
    lines.push(
      `- ${codeSpan(flow.name)} from ${codeSpan(`flows/${flow.folder}`)}`,
    );
  }
  if (plan.notes.length > 0) lines.push("", ...plan.notes);

  lines.push(
    "",
    "### Zendesk admin approval",
    "",
    ...renderAdminApproval(plan),
  );

  if (plan.flowsToDeploy.length === 0 && plan.flowsToDelete.length === 0) {
    lines.push(
      "",
      "There is nothing to deploy, so the deploy job does not run.",
    );
  }
  return `${lines.join("\n")}\n`;
}

function writeOutputs(outputs: Record<string, string>): void {
  const lines = Object.entries(outputs).map(
    ([name, value]) => `${name}=${value}`,
  );
  console.log(lines.join("\n"));
  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, `${lines.join("\n")}\n`);
  }
}

function appendSummary(markdown: string): void {
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdown);
  }
}

function main(): void {
  const { values } = parseArgs({
    options: {
      before: { type: "string" },
      after: { type: "string" },
      all: { type: "boolean", default: false },
    },
  });
  let plan: Plan;
  if (values.all) {
    if (values.before !== undefined || values.after !== undefined) {
      throw new Error("--all cannot be used with --before or --after.");
    }
    plan = planAll();
  } else if (values.before !== undefined && values.after !== undefined) {
    plan = planPush(values.before, values.after);
  } else {
    throw new Error(
      "Pass both --before <commit> and --after <commit>, or pass --all.",
    );
  }
  const needsAdminApproval =
    plan.newPermissions.length > 0 || plan.newConnections.length > 0;

  const summary = renderSummary(plan);
  console.log(summary);
  appendSummary(summary);
  writeOutputs({
    "needs-admin-approval": String(needsAdminApproval),
    "flows-to-deploy": JSON.stringify(
      plan.flowsToDeploy.map((flow) => flow.folder),
    ),
    "flows-to-delete": JSON.stringify(plan.flowsToDelete),
  });
}

try {
  main();
} catch (error) {
  const message = describeError(error);
  console.error(message);
  appendSummary(`## Deploy plan\n\nThe plan failed. ${message}\n`);
  process.exitCode = 1;
}
