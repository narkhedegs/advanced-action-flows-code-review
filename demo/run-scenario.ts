// Plays one step of the demonstration. Run it as `pnpm demo <step>`.
//
// Each step plays one person: the builder in the Zendesk sandbox, an engineer who pushes tests, or an
// administrator who edits production directly. Approving and merging pull requests and approving
// deployments are done by the presenter in GitHub. The output has only flow names, version
// numbers and next steps.

import { copyFile, readFile } from "node:fs/promises";
import { join } from "node:path";
import { resetDemo } from "./reset.ts";
import {
  describeError,
  findFlowByName,
  git,
  gitHub,
  repositoryRoot,
  withPresenterClient,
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
  codeFolder: string,
  triggerFolder = codeFolder,
): Promise<{ code: string; trigger: FlowTrigger }> {
  const code = await readFile(
    join(scenariosDirectory, codeFolder, "flow.js"),
    "utf8",
  );
  const trigger = await readFile(
    join(scenariosDirectory, triggerFolder, "trigger.json"),
    "utf8",
  );
  return { code, trigger: JSON.parse(trigger) as FlowTrigger };
}

// Saves a new version, waits for Zendesk to work out the permissions, publishes it and returns the
// version number. Creates the flow when it does not exist and `createIfMissing` is set.
async function saveAndPublish(
  client: ZendeskClient,
  flowName: string,
  scenario: { code: string; trigger: FlowTrigger },
  createIfMissing: boolean,
): Promise<number> {
  let flow = await findFlowByName(client, flowName);
  if (flow === undefined) {
    if (!createIfMissing) throw new Error(`The flow "${flowName}" is missing`);
    flow = await client.createFlow({
      name: flowName,
      description: "Created by the demo commands.",
    });
  }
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

function builderStep(
  name: string,
  description: string,
  folder: string,
  next: string,
): Step {
  return {
    name,
    description,
    run: async () => {
      const scenario = await readScenario(folder);
      const version = await withPresenterClient("sandbox", (client) =>
        saveAndPublish(client, sandboxFlowName, scenario, true),
      );
      console.log(
        `Saved and published version ${version} of the sandbox flow "${sandboxFlowName}".`,
      );
      console.log(`Next step: ${next}`);
    },
  };
}

function workflowStep(
  name: string,
  description: string,
  file: string,
  next: string,
): Step {
  return {
    name,
    description,
    run: async () => {
      await gitHub(["workflow", "run", file, "--ref", "main"]);
      console.log(`Started the workflow ${file}.`);
      console.log(`Watch it with: gh workflow view ${file} --web`);
      console.log(`Next step: ${next}`);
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
          `The branch ${syncBranch} does not exist yet, run "pnpm demo sync" and wait for the pull request`,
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

function productionStep(
  name: string,
  description: string,
  flowName: string,
  codeFolder: string,
  triggerFolder: string,
  createIfMissing: boolean,
  next: string,
): Step {
  return {
    name,
    description,
    run: async () => {
      const scenario = await readScenario(codeFolder, triggerFolder);
      const version = await withPresenterClient("production", (client) =>
        saveAndPublish(client, flowName, scenario, createIfMissing),
      );
      console.log(
        `Saved and published version ${version} of the production flow "${flowName}".`,
      );
      console.log(`Next step: ${next}`);
    },
  };
}

const steps: Step[] = [
  builderStep(
    "new-flow",
    "Builder: save and publish the first version of Order status lookup in the sandbox (scenario 1)",
    "01-new-flow",
    "Run pnpm demo sync.",
  ),
  workflowStep(
    "sync",
    "Start the Sync workflow, which opens or updates the pull request for each published sandbox flow",
    "sync.yml",
    "Wait for the run to finish, then open the pull request.",
  ),
  testsStep(
    "add-tests",
    "Engineer: push the first behaviour tests to the Order status lookup pull request (scenario 1)",
    "01-new-flow",
    "test(order-status-lookup): add behaviour tests",
    "Wait for the checks. One test fails because the tag is missing. Then run pnpm demo fix-tag.",
  ),
  builderStep(
    "fix-tag",
    "Builder: save and publish the Zendesk AI fix that adds the tag (scenario 1)",
    "01-fix-tag",
    "Run pnpm demo sync, then wait for the checks to pass.",
  ),
  builderStep(
    "add-connection",
    "Builder: save and publish the version that looks up the order through a connection (scenario 2)",
    "02-adds-a-connection",
    "Run pnpm demo sync, then run pnpm demo update-tests.",
  ),
  testsStep(
    "update-tests",
    "Engineer: push the updated behaviour tests for the order lookup (scenario 2)",
    "02-adds-a-connection",
    "test(order-status-lookup): update behaviour tests for the order lookup",
    "Wait for the checks, then approve the pull request as the API owner.",
  ),
  builderStep(
    "add-requester-name",
    "Builder: save and publish the version that adds the requester name, which needs a new permission (scenario 3)",
    "03-needs-a-new-permission",
    "Run pnpm demo sync.",
  ),
  builderStep(
    "add-discounted-total",
    "Builder: save and publish another edit after the approval, so the approval is dismissed (scenario 4)",
    "04-edit-after-approval",
    "Run pnpm demo sync.",
  ),
  builderStep(
    "break-rule",
    "Builder: save and publish the rewrite that breaks a must-never rule (scenario 5)",
    "05-breaks-a-must-never-rule",
    "Run pnpm demo sync, then wait for the checks to fail.",
  ),
  productionStep(
    "edit-production",
    "Production admin: edit and publish Ticket triage directly in production (scenario 6)",
    "Ticket triage",
    "06-direct-edit-in-production",
    "baseline-ticket-triage",
    false,
    "Run pnpm demo detect-drift.",
  ),
  workflowStep(
    "detect-drift",
    "Start the Drift detection workflow",
    "drift-detection.yml",
    "Wait for the run to finish, then open the issue labelled drift.",
  ),
  productionStep(
    "create-production-flow",
    "Production admin: create and publish the flow Refund helper directly in production (scenario 7)",
    "Refund helper",
    "07-flow-created-in-production",
    "07-flow-created-in-production",
    true,
    "Run pnpm demo detect-drift.",
  ),
  {
    name: "reset",
    description:
      "Remove the demo flows, close demo pull requests, issues and branches, and start the Reset demo workflow",
    run: resetDemo,
  },
];

function printSteps(): void {
  console.log("Usage: pnpm demo <step>");
  console.log("");
  console.log("Steps:");
  for (const { name, description } of steps) {
    console.log(`  ${name.padEnd(24)}${description}`);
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
