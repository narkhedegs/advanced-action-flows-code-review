// Resets the demonstration: removes the flows the demo created, closes the demo pull requests, issues
// and branches, then starts the "Reset demo" workflow. The workflow opens a pull request that
// restores the flows folder to the `demo-baseline` tag. Only objects the demo creates are touched.

import {
  findFlowByName,
  gitHub,
  withPresenterClient,
} from "./presenter-tools.ts";

const comment = "Closed by demo reset.";

async function deleteFlowIfPresent(
  environment: "sandbox" | "production",
  flowName: string,
): Promise<void> {
  const label = environment === "sandbox" ? "Sandbox" : "Production";
  await withPresenterClient(environment, async (client) => {
    const flow = await findFlowByName(client, flowName);
    if (flow === undefined) {
      console.log(`${label}: the flow "${flowName}" does not exist.`);
      return;
    }
    await client.deleteFlow(flow.id);
    console.log(`${label}: deleted the flow "${flowName}".`);
  });
}

interface Row {
  number: number;
  headRefName?: string;
}

async function listOpen(
  kind: "pr" | "issue",
  fields: string,
  filter: string[] = [],
): Promise<Row[]> {
  const output = await gitHub([
    kind,
    "list",
    ...filter,
    "--state",
    "open",
    "--json",
    fields,
    "--limit",
    "100",
  ]);
  return JSON.parse(output) as Row[];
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

export async function resetDemo(): Promise<void> {
  await deleteFlowIfPresent("sandbox", "Order status lookup");
  await deleteFlowIfPresent("production", "Refund helper");
  await cleanGitHub();
  await gitHub(["workflow", "run", "reset-demo.yml", "--ref", "main"]);
  console.log('Started the "Reset demo" workflow.');
  console.log(
    "In production Admin Center, delete the connection example_orders_read (Apps and integrations > Connections). Connections can only be created and deleted by an admin in Admin Center.",
  );
  console.log(
    "Next step: Approve and merge the pull request chore(demo): reset to baseline. Deploy then removes Order status lookup from production.",
  );
}
