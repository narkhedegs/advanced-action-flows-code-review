// Plays one step of the demonstration. Run it as `pnpm demo <step>`.
//
// Each step plays one person: the builder in the Zendesk sandbox or an engineer who pushes tests.
// Approving and merging pull requests, approving deployments and editing production by hand are
// done by the presenter. The output has only flow names, version numbers, run outcomes and links.

import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resetDemo } from "./reset.ts";
import {
  describeError,
  findFlowByName,
  git,
  gitHub,
  gitHubJson,
  repositoryRoot,
  requireSuccess,
  runWorkflow,
  withZendeskClient,
} from "./presenter-tools.ts";
import type { FlowTrigger, ZendeskClient } from "../pipeline/zendesk-client.ts";

const scenariosDirectory = join(repositoryRoot, "demo", "scenarios");
const sandboxFlowName = "Order status lookup";
const syncBranch = "sync/order-status-lookup";

interface Step {
  name: string;
  description: string;
  run: () => Promise<void>;
}

async function readScenario(
  folder: string,
): Promise<{ code: string; trigger: FlowTrigger }> {
  const read = (fileName: string) =>
    readFile(join(scenariosDirectory, folder, fileName), "utf8");
  return {
    code: await read("flow.js"),
    trigger: JSON.parse(await read("trigger.json")) as FlowTrigger,
  };
}

// Saves a new version, waits for Zendesk to work out the permissions, publishes it and returns the
// version number. Creates the flow when it does not exist.
async function saveAndPublish(
  client: ZendeskClient,
  flowName: string,
  scenario: { code: string; trigger: FlowTrigger },
): Promise<number> {
  const flow =
    (await findFlowByName(client, flowName)) ??
    (await client.createFlow({
      name: flowName,
      description: "Created by the demo commands.",
    }));
  const { version } = await client.saveVersion(flow.id, scenario);
  const saved = await client.waitForRequiredScopes(flow.id, { version });
  if (saved.code !== scenario.code) {
    throw new Error(`Zendesk did not keep the saved code of "${flowName}"`);
  }
  const { warnings } = await client.publish(flow.id);
  if (warnings.length > 0) {
    console.warn(`Zendesk returned ${warnings.length} publish warning(s).`);
  }
  return version;
}

async function findPullRequestUrl(): Promise<string | undefined> {
  const [pullRequest] = await gitHubJson<{ url: string }[]>([
    ...["pr", "list", "--head", syncBranch, "--state", "open"],
    ...["--json", "url"],
  ]);
  return pullRequest?.url;
}

async function printPullRequestLink(): Promise<void> {
  const url = await findPullRequestUrl();
  if (url === undefined) {
    throw new Error(
      `There is no open pull request for the branch ${syncBranch}`,
    );
  }
  console.log(`Pull request: ${url}`);
}

// Starts the Sync workflow for a flow the presenter built or changed in the sandbox by hand.
async function sync(): Promise<void> {
  requireSuccess("Sync", await runWorkflow("sync.yml", "Sync"));
  const url = await findPullRequestUrl();
  console.log(
    url === undefined
      ? `No pull request was opened: check that the flow is named ${sandboxFlowName} and is published in the sandbox.`
      : `Pull request: ${url}`,
  );
}

// Plays the builder: publishes a version in the sandbox, then starts the Sync workflow and waits for
// the pull request.
function builderStep(
  name: string,
  description: string,
  folder: string,
  show: string,
): Step {
  return {
    name,
    description,
    run: async () => {
      const scenario = await readScenario(folder);
      const version = await withZendeskClient(
        "sandbox",
        "presenter",
        "read write",
        (client) => saveAndPublish(client, sandboxFlowName, scenario),
      );
      console.log(
        `Saved and published version ${version} of the sandbox flow "${sandboxFlowName}".`,
      );
      requireSuccess("Sync", await runWorkflow("sync.yml", "Sync"));
      await printPullRequestLink();
      console.log(`Show: ${show}`);
    },
  };
}

// Plays an engineer: adds a test file to the sync branch with a commit, pushes it and returns to main.
function testsStep(
  name: string,
  description: string,
  folder: string,
  message: string,
  next: string,
): Step {
  return {
    name,
    description,
    run: async () => {
      const remote = await git([
        "ls-remote",
        "--heads",
        "origin",
        `refs/heads/${syncBranch}`,
      ]);
      if (remote.trim() === "") {
        throw new Error(
          `The branch ${syncBranch} does not exist yet, run the builder step before this one`,
        );
      }
      if ((await git(["status", "--porcelain"])).trim() !== "") {
        throw new Error("The working tree has uncommitted changes");
      }

      const testFile = "flows/order-status-lookup/flow.test.ts";
      await git(["fetch", "--quiet", "origin", syncBranch]);
      try {
        await git(["checkout", "--quiet", "-B", syncBranch, "FETCH_HEAD"]);
        await copyFile(
          join(scenariosDirectory, folder, "flow.test.ts"),
          join(repositoryRoot, testFile),
        );
        await git(["add", "--", testFile]);
        if ((await git(["diff", "--cached", "--name-only"])).trim() === "") {
          console.log(`The branch ${syncBranch} already has these tests.`);
          return;
        }
        await git(["commit", "--quiet", "--message", message]);
        await git(["push", "--quiet", "origin", syncBranch]);
      } finally {
        await git(["checkout", "--quiet", "--force", "main"]);
      }
      console.log(`Pushed the tests to the branch ${syncBranch}.`);
      console.log(`Next step: ${next}`);
    },
  };
}

async function detectDrift(): Promise<void> {
  const run = await runWorkflow("drift-detection.yml", "Drift detection");
  const log = await gitHub(["run", "view", String(run.databaseId), "--log"]);
  const outcomes = log
    .split("\n")
    .map((line) => line.match(/\d\dZ (.+: .+, issue: .+)$/)?.[1]?.trim())
    .filter((outcome) => outcome !== undefined);
  console.log(`Drift detection workflow: ${run.conclusion}. ${run.url}`);
  for (const outcome of outcomes) console.log(outcome);
  const issues = await gitHubJson<{ url: string }[]>([
    ...["issue", "list", "--label", "drift", "--state", "open"],
    ...["--json", "url"],
  ]);
  for (const { url } of issues) console.log(`Open drift issue: ${url}`);
  requireSuccess("Drift detection", run);
}

const steps: Step[] = [
  builderStep(
    "new-flow",
    "Builder: publish the new flow Order status lookup in the sandbox and sync it (scenario 1)",
    "01-new-flow",
    "Tests present is red: tests missing.",
  ),
  {
    name: "sync",
    description:
      "Start the Sync workflow and print the pull request link (use it after building or changing the flow in the sandbox yourself)",
    run: sync,
  },
  testsStep(
    "add-tests",
    "Engineer: push the behaviour tests to the Order status lookup pull request (scenario 1)",
    "01-new-flow",
    "test(order-status-lookup): add behaviour tests",
    "Wait for the checks to pass, then approve and merge the pull request. The deploy does not pause.",
  ),
  builderStep(
    "add-connection",
    "Builder: publish the version that looks up the order through a connection and sync it (scenario 2)",
    "02-adds-a-connection",
    "Flow tests is red because the behaviour changed. Change facts flags the new connection example_orders_read.",
  ),
  testsStep(
    "update-tests",
    "Engineer: push the updated behaviour tests for the order lookup (scenario 2)",
    "02-adds-a-connection",
    "test(order-status-lookup): update behaviour tests for the order lookup",
    "Wait for the checks to pass, then approve and merge. When the deploy pauses, create the connection example_orders_read in production Admin Center, then approve the deployment.",
  ),
  {
    name: "detect-drift",
    description:
      "Run drift detection and show its result for each flow (scenario 3, after you edited Ticket triage in production)",
    run: detectDrift,
  },
  {
    name: "reset",
    description:
      "Clean up and restore the baseline: sandbox, pull requests, issues, branches, then merge the reset pull request",
    run: resetDemo,
  },
];

function printSteps(): void {
  console.log("Usage: pnpm demo <step>");
  console.log("");
  console.log("Steps:");
  for (const { name, description } of steps) {
    console.log(`  ${name.padEnd(18)}${description}`);
  }
}

const step = steps.find(({ name }) => name === process.argv[2]);
if (step === undefined) {
  printSteps();
  process.exitCode = 1;
} else {
  try {
    await step.run();
  } catch (error) {
    console.error(describeError(error));
    process.exitCode = 1;
  }
}
