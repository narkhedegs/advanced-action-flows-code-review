// Finds changes made directly in production and rolls them back.
//
// Usage:
//   node pipeline/drift-detection.ts [--dry-run]
//
// The approved flows are the flow folders at the commit of the last successful GitHub deployment to
// the `production` environment. They are not the flows on the head of `main`, because a merge that
// still waits for the Zendesk admin approval is not deployed yet and must not be pushed into
// production by this script. When nothing was deployed yet, there is nothing to compare.
//
// - An approved flow is in line when production has a flow with the same name, the flow is active,
//   and its published version has the code of `flow.js` and the trigger of `trigger.json`.
// - Otherwise it is drift. The script rolls the flow back with the same rules as a deploy, then opens
//   a GitHub issue or adds a comment to the open issue of that flow.
// - A production flow that has no approved flow with its name is unknown. It gets an issue and is
//   never changed.
//
// Issues have the label `drift` and stay open until a person has looked into the change. A hidden
// marker in the issue body ties an issue to one flow. The issues are written with `GH_TOKEN`, which
// is the GitHub App token. The deployments are read with `GITHUB_TOKEN` when it is set.
//
// With `--dry-run` the script uses a read-only Zendesk token, changes nothing in Zendesk or GitHub
// and says what it would do. The script exits with an error when a rollback or an issue failed. The
// Zendesk token is revoked at the end.
//
// The Zendesk settings are `ZENDESK_SUBDOMAIN`, `ZENDESK_OAUTH_CLIENT_IDENTIFIER` and
// `ZENDESK_OAUTH_CLIENT_SECRET` of the production pipeline client. The output and the issues have only
// flow names, folder names, version numbers, the first 12 characters of code hashes and the paths
// where a trigger differs.

import { appendFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { difference, listFlowFolders, readFlowFolder } from "./flow-folder.ts";
import type { FlowFolder } from "./flow-folder.ts";
import {
  cleanText,
  describeError,
  describeMissingConnection,
  findContentProblems,
  plural,
  publishFlowFolder,
  readZendeskSettings,
  revokeToken,
} from "./production-deploy.ts";
import { runCommand } from "./run-command.ts";
import { createZendeskClient } from "./zendesk-client.ts";
import type { Flow, ZendeskClient } from "./zendesk-client.ts";

const issueLabel = "drift";
const nextStep =
  "Find out who changed this flow in production and why. The Zendesk audit log does not record publishes, so ask your Zendesk admins. Close this issue when done.";

interface Row {
  name: string;
  status: string;
  issue: string;
  failed: boolean;
}

interface Issue {
  marker: string;
  title: string;
  details: string;
}

async function findDeployedCommit(): Promise<string | undefined> {
  const environment: Record<string, string> = {};
  if (process.env.GITHUB_TOKEN) environment.GH_TOKEN = process.env.GITHUB_TOKEN;
  const readJson = async (path: string) =>
    JSON.parse(await runCommand("gh", ["api", path], { environment }));
  const deployments: { id: number; sha: string }[] = await readJson(
    "repos/{owner}/{repo}/deployments?environment=production&per_page=30",
  );
  for (const deployment of deployments) {
    const statuses: { state: string }[] = await readJson(
      `repos/{owner}/{repo}/deployments/${deployment.id}/statuses?per_page=1`,
    );
    if (statuses[0]?.state === "success") return deployment.sha;
  }
  return undefined;
}

// What differs between the approved flow and its production flow. Empty when the flow is in line.
async function findDifferences(
  client: ZendeskClient,
  folder: FlowFolder,
  matches: Flow[],
): Promise<string[]> {
  const [flow] = matches;
  if (flow === undefined) return ["the flow does not exist in production"];
  if (matches.length > 1) {
    return ["production has more than one flow with this name"];
  }
  const differences = flow.is_active ? [] : ["the flow is not active"];
  const published = await client.getPublishedVersion(flow.id);
  if (published === undefined) {
    differences.push("the flow has no published version");
  } else {
    differences.push(...findContentProblems(folder, published));
  }
  return differences;
}

async function rollBack(
  client: ZendeskClient,
  folder: FlowFolder,
  matches: Flow[],
  commit: string,
): Promise<{ done: boolean; text: string }> {
  try {
    if (matches.length > 1) {
      throw new Error("Production has more than one flow with this name.");
    }
    const existing =
      folder.connections.length > 0 ? await client.listConnectionNames() : [];
    const [missing] = difference(folder.connections, existing);
    if (missing !== undefined) {
      throw new Error(describeMissingConnection(missing, folder.name));
    }
    const { flow } = await publishFlowFolder(client, folder, matches[0]);
    if (!(await client.getFlow(flow.id)).is_active) {
      throw new Error("The flow is still not active after publishing.");
    }
    return {
      done: true,
      text: `Rolled back to the version deployed from commit \`${commit.slice(0, 7)}\`.`,
    };
  } catch (error) {
    return { done: false, text: `Rollback failed: ${describeError(error)}` };
  }
}

// Opens an issue, or adds a comment when an open issue already has the marker. Returns the issue
// number for the summary.
async function writeIssue(issue: Issue, dryRun: boolean): Promise<string> {
  const listing = await runCommand("gh", [
    ...["issue", "list", "--label", issueLabel, "--state", "open"],
    ...["--limit", "100", "--json", "number,body"],
  ]);
  const open = (JSON.parse(listing) as { number: number; body: string }[]).find(
    (candidate) => candidate.body.includes(issue.marker),
  );
  if (dryRun) return open ? `would comment on #${open.number}` : "would open";

  if (open) {
    await runCommand(
      "gh",
      ["issue", "comment", String(open.number), "--body-file", "-"],
      { input: issue.details },
    );
    return `#${open.number}`;
  }
  await runCommand("gh", [
    ...["label", "create", issueLabel, "--force"],
    ...["--description", "A flow in production differs from the approved flow"],
  ]);
  const url = await runCommand(
    "gh",
    [
      ...["issue", "create", "--title", issue.title, "--label", issueLabel],
      ...["--body-file", "-"],
    ],
    { input: `${issue.marker}\n\n${issue.details}` },
  );
  return `#${url.trim().split("/").at(-1)}`;
}

async function checkFlows(
  client: ZendeskClient,
  approved: FlowFolder[],
  commit: string,
  dryRun: boolean,
): Promise<Row[]> {
  const flows = await client.listFlows();
  const rows: Row[] = [];

  async function addRow(
    name: string,
    status: string,
    issue?: Issue,
    failed = false,
  ) {
    const row: Row = { name, status, issue: "-", failed };
    if (issue) {
      try {
        row.issue = await writeIssue(issue, dryRun);
      } catch (error) {
        console.error(`Could not write the issue: ${describeError(error)}`);
        row.issue = "not written";
        row.failed = true;
      }
    }
    console.log(`${name}: ${row.status}, issue: ${row.issue}`);
    rows.push(row);
  }

  for (const folder of approved) {
    const matches = flows.filter((flow) => flow.name === folder.name);
    const problems = await findDifferences(client, folder, matches);
    if (problems.length === 0) {
      await addRow(folder.name, "in line");
      continue;
    }
    const result = dryRun
      ? { done: true, text: "Dry run: the flow would be rolled back." }
      : await rollBack(client, folder, matches, commit);
    const status = dryRun
      ? "drift, would roll back"
      : `drift, ${result.done ? "rolled back" : "rollback failed"}`;
    const details = [
      `The flow "${folder.name}" in production does not match the approved flow.`,
      "",
      "What differed:",
      ...problems.map(
        (problem) => `- ${problem.charAt(0).toUpperCase()}${problem.slice(1)}.`,
      ),
      "",
      result.text,
      "",
      nextStep,
    ].join("\n");
    const issue = {
      marker: `<!-- drift: ${folder.folder} -->`,
      title: `Drift detected: ${folder.name}`,
      details,
    };
    await addRow(folder.name, status, issue, !result.done);
  }

  const approvedNames = new Set(approved.map((folder) => folder.name));
  for (const flow of flows.filter((flow) => !approvedNames.has(flow.name))) {
    const name = cleanText(flow.name);
    const details = [
      `The flow "${name}" exists in production but is not in the repository, so nobody approved it. The pipeline did not change it.`,
      "",
      "Next step: bring the flow in through the sandbox and a pull request, or remove it in production. Close this issue when done.",
    ].join("\n");
    await addRow(name, "unknown flow, not changed", {
      // The name is encoded, so it can never end the hidden comment.
      marker: `<!-- unknown-flow: ${encodeURIComponent(name)} -->`,
      title: `Unknown flow in production: ${name}`,
      details,
    });
  }
  return rows;
}

function renderReport(rows: Row[], commit: string, dryRun: boolean): string {
  const escape = (text: string) => text.replaceAll("|", "\\|");
  return [
    "## Drift detection",
    "",
    ...(dryRun
      ? ["Dry run: nothing was changed in Zendesk or GitHub.", ""]
      : []),
    `Production was compared with the flows deployed from commit \`${commit.slice(0, 7)}\`.`,
    "",
    "| Flow | Status | Issue |",
    "| --- | --- | --- |",
    ...rows.map(
      (row) => `| ${escape(row.name)} | ${row.status} | ${row.issue} |`,
    ),
    "",
  ].join("\n");
}

async function main(): Promise<void> {
  const { values } = parseArgs({ options: { "dry-run": { type: "boolean" } } });
  const dryRun = values["dry-run"] === true;
  if (dryRun) console.log("Dry run: nothing is changed in Zendesk or GitHub.");

  const commit = await findDeployedCommit();
  if (commit === undefined) {
    console.log("Nothing deployed yet");
    return;
  }
  const approved = listFlowFolders(commit).map((folder) =>
    readFlowFolder(folder, commit),
  );
  console.log(
    `Comparing production with ${plural(approved.length, "approved flow")} from commit ${commit.slice(0, 7)}`,
  );

  const client = createZendeskClient(
    readZendeskSettings(dryRun ? "read" : "read write"),
  );
  let rows: Row[];
  try {
    rows = await checkFlows(client, approved, commit, dryRun);
  } finally {
    await revokeToken(client);
  }

  const report = renderReport(rows, commit, dryRun);
  console.log(`\n${report}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, report);
  }
  if (rows.some((row) => row.failed)) process.exitCode = 1;
}

try {
  await main();
} catch (error) {
  console.error(describeError(error));
  process.exitCode = 1;
}
