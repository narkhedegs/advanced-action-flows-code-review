// Helpers shared by the demo commands. The pipeline never imports from this folder.

import { resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { runCommand } from "../pipeline/run-command.ts";
import { createZendeskClient } from "../pipeline/zendesk-client.ts";
import type { Flow, ZendeskClient } from "../pipeline/zendesk-client.ts";

export const repositoryRoot = resolve(import.meta.dirname, "..");

export function git(gitArguments: string[]): Promise<string> {
  return runCommand("git", gitArguments, { workingDirectory: repositoryRoot });
}

export function gitHub(gitHubArguments: string[]): Promise<string> {
  return runCommand("gh", gitHubArguments, {
    workingDirectory: repositoryRoot,
  });
}

export async function gitHubJson<Result>(
  gitHubArguments: string[],
): Promise<Result> {
  return JSON.parse(await gitHub(gitHubArguments)) as Result;
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unexpected error";
}

function readSetting(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`The setting ${name} is missing, check your .env file`);
  }
  return value;
}

// Signs in with the OAuth client of a role (presenter or pipeline) and revokes the token at the end.
export async function withZendeskClient<Result>(
  environment: "sandbox" | "production",
  role: "presenter" | "pipeline",
  scope: "read" | "read write",
  use: (client: ZendeskClient) => Promise<Result>,
): Promise<Result> {
  const prefix = `ZENDESK_${environment.toUpperCase()}`;
  const client = createZendeskClient({
    subdomain: readSetting(`${prefix}_SUBDOMAIN`),
    clientIdentifier: readSetting(
      `${prefix}_${role.toUpperCase()}_OAUTH_CLIENT_IDENTIFIER`,
    ),
    clientSecret: readSetting(
      `${prefix}_${role.toUpperCase()}_OAUTH_CLIENT_SECRET`,
    ),
    scope,
  });
  try {
    return await use(client);
  } finally {
    try {
      await client.revokeToken();
    } catch (error) {
      console.warn(
        `Could not revoke the Zendesk token: ${describeError(error)}`,
      );
    }
  }
}

// Flows are matched by their exact name.
export async function findFlowByName(
  client: ZendeskClient,
  name: string,
): Promise<Flow | undefined> {
  const matches = (await client.listFlows()).filter(
    (flow) => flow.name === name,
  );
  if (matches.length > 1) {
    throw new Error(`More than one flow is named "${name}"`);
  }
  return matches[0];
}

// Calls `check` every 10 seconds, quietly, until it returns a value. Gives up after 5 minutes.
export async function pollUntil<Result>(
  description: string,
  check: () => Promise<Result | undefined>,
): Promise<Result> {
  const deadline = Date.now() + 5 * 60_000;
  while (Date.now() < deadline) {
    await delay(10_000);
    const result = await check();
    if (result !== undefined) return result;
  }
  throw new Error(`${description} did not finish within 5 minutes`);
}

export interface WorkflowRun {
  databaseId: number;
  number: number;
  status: string;
  conclusion: string;
  url: string;
}

// Waits for the newest run of a workflow that started after `since` (a time in milliseconds) and
// returns it when it has finished. The small margin allows for clocks that differ a little.
export async function waitForRun(
  file: string,
  since: number,
  event: "workflow_dispatch" | "push",
): Promise<WorkflowRun> {
  let runIdentifier: number | undefined;
  return pollUntil(`The ${file} run`, async () => {
    if (runIdentifier === undefined) {
      const runs = await gitHubJson<
        { databaseId: number; createdAt: string }[]
      >([
        ...[
          "run",
          "list",
          "--workflow",
          file,
          "--event",
          event,
          "--limit",
          "10",
        ],
        ...["--json", "databaseId,createdAt"],
      ]);
      runIdentifier = runs.find(
        (run) => Date.parse(run.createdAt) >= since - 5_000,
      )?.databaseId;
      if (runIdentifier === undefined) return undefined;
    }
    const run = await gitHubJson<WorkflowRun>([
      ...["run", "view", String(runIdentifier)],
      ...["--json", "databaseId,number,status,conclusion,url"],
    ]);
    return run.status === "completed" ? run : undefined;
  });
}

// Starts a workflow on main and waits for the run to finish.
export async function runWorkflow(
  file: string,
  name: string,
): Promise<WorkflowRun> {
  const startedAt = Date.now();
  await gitHub(["workflow", "run", file, "--ref", "main"]);
  console.log(`Started the ${name} workflow, waiting for it to finish.`);
  return waitForRun(file, startedAt, "workflow_dispatch");
}

export function requireSuccess(name: string, run: WorkflowRun): void {
  if (run.conclusion !== "success") {
    throw new Error(
      `The ${name} workflow ended with ${run.conclusion}. Open the run: ${run.url}`,
    );
  }
}
