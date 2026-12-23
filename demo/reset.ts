// Resets the demonstration. It removes the sandbox flow the demo created, closes the demo pull
// requests, issues and branches, and starts the "Reset demo" workflow. The workflow opens a pull
// request that restores the flows folder to the `demo-baseline` tag. This command waits for the
// checks, merges that pull request with the administrator bypass of the presenter, waits for the
// deploy and confirms the baseline. Only objects the demo creates are touched.

import {
  findFlowByName,
  git,
  gitHub,
  gitHubJson,
  pollUntil,
  requireSuccess,
  runWorkflow,
  waitForRun,
  withZendeskClient,
} from "./presenter-tools.ts";

const comment = "Closed by demo reset.";
const flowName = "Order status lookup";
const requiredChecks = [
  "Code quality",
  "Tests present",
  "Flow tests",
  "Change facts",
];

async function deleteSandboxFlow(): Promise<void> {
  await withZendeskClient(
    "sandbox",
    "presenter",
    "read write",
    async (client) => {
      const flow = await findFlowByName(client, flowName);
      if (flow === undefined) {
        console.log(`Sandbox: the flow "${flowName}" does not exist.`);
        return;
      }
      await client.deleteFlow(flow.id);
      console.log(`Sandbox: deleted the flow "${flowName}".`);
    },
  );
}

interface Row {
  number: number;
  headRefName?: string;
}

function listOpen(
  kind: "pr" | "issue",
  fields: string,
  filter: string[] = [],
): Promise<Row[]> {
  return gitHubJson([
    ...[kind, "list", ...filter, "--state", "open"],
    ...["--json", fields, "--limit", "100"],
  ]);
}

async function cleanGitHub(): Promise<void> {
  const pullRequests = (await listOpen("pr", "number,headRefName")).filter(
    (row) => row.headRefName?.startsWith("sync/"),
  );
  for (const { number } of pullRequests) {
    await gitHub(["pr", "close", String(number), "--comment", comment]);
  }

  const references = (
    await gitHub([
      "api",
      "--paginate",
      "repos/{owner}/{repo}/git/matching-refs/heads/sync",
      "--jq",
      ".[].ref",
    ])
  )
    .split("\n")
    .filter((reference) => reference.startsWith("refs/heads/sync/"));
  for (const reference of references) {
    await gitHub([
      "api",
      "--method",
      "DELETE",
      `repos/{owner}/{repo}/git/${reference}`,
    ]);
  }

  const issues = await listOpen("issue", "number", ["--label", "drift"]);
  for (const { number } of issues) {
    await gitHub(["issue", "close", String(number), "--comment", comment]);
  }

  console.log(
    `GitHub: closed ${pullRequests.length} sync pull request(s) and ${issues.length} drift issue(s), deleted ${references.length} sync branch(es).`,
  );
}

async function waitForChecks(number: number): Promise<void> {
  await pollUntil("The required checks", async () => {
    const { statusCheckRollup } = await gitHubJson<{
      statusCheckRollup: { name: string; status: string; conclusion: string }[];
    }>(["pr", "view", String(number), "--json", "statusCheckRollup"]);
    const checks = requiredChecks.map((name) =>
      statusCheckRollup.find((check) => check.name === name),
    );
    const failed = checks.find(
      (check) =>
        check?.status === "COMPLETED" && check.conclusion !== "SUCCESS",
    );
    if (failed) throw new Error(`The check "${failed.name}" did not pass`);
    return checks.every((check) => check?.status === "COMPLETED")
      ? true
      : undefined;
  });
}

async function confirmBaseline(): Promise<void> {
  await git(["fetch", "--quiet", "origin", "main"]);
  const changed = await git([
    ...["diff", "--name-only", "demo-baseline", "FETCH_HEAD", "--", "flows"],
  ]);
  if (changed.trim() !== "") {
    throw new Error(
      `The flows folder on main differs from the demo-baseline tag:\n${changed.trim()}`,
    );
  }
  const names = await withZendeskClient(
    "production",
    "pipeline",
    "read",
    async (client) => (await client.listFlows()).map((flow) => flow.name),
  );
  if (names.join() !== "Ticket triage") {
    throw new Error(
      `Production should have only Ticket triage, but it has: ${names.join(", ") || "no flows"}`,
    );
  }
  console.log(
    "Baseline confirmed: main matches the demo-baseline tag and production has only Ticket triage.",
  );
}

export async function resetDemo(): Promise<void> {
  await deleteSandboxFlow();
  await cleanGitHub();

  const run = await runWorkflow("reset-demo.yml", "Reset demo");
  requireSuccess("Reset demo", run);

  // The workflow names its branch after its run number. It opens no pull request when main already
  // has the baseline.
  const [pullRequest] = await gitHubJson<{ number: number; url: string }[]>([
    ...["pr", "list", "--head", `demo/reset-${run.number}`, "--state", "open"],
    ...["--json", "number,url"],
  ]);
  if (pullRequest === undefined) {
    console.log(
      "Nothing differs from the baseline, so there is no reset pull request.",
    );
  } else {
    console.log(
      `Reset pull request: ${pullRequest.url}. Waiting for its four required checks.`,
    );
    await waitForChecks(pullRequest.number);
    console.log("The checks passed. Merging with the administrator bypass.");
    const mergedAt = Date.now();
    await gitHub([
      "pr",
      "merge",
      String(pullRequest.number),
      "--squash",
      "--admin",
    ]);
    console.log("Merged. Waiting for the Deploy workflow to finish.");
    requireSuccess("Deploy", await waitForRun("deploy.yml", mergedAt, "push"));
  }

  await confirmBaseline();
  console.log(
    "Reminder: delete the connection example_orders_read in production Admin Center (Apps and integrations > Connections).",
  );
}
