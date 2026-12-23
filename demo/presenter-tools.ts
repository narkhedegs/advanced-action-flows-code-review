// Helpers shared by the demo commands. The pipeline never imports from this folder.

import { resolve } from "node:path";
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

// Signs in with the presenter's OAuth client and revokes the token at the end.
export async function withPresenterClient<Result>(
  environment: "sandbox" | "production",
  use: (client: ZendeskClient) => Promise<Result>,
): Promise<Result> {
  const prefix = `ZENDESK_${environment.toUpperCase()}`;
  const client = createZendeskClient({
    subdomain: readSetting(`${prefix}_SUBDOMAIN`),
    clientIdentifier: readSetting(
      `${prefix}_PRESENTER_OAUTH_CLIENT_IDENTIFIER`,
    ),
    clientSecret: readSetting(`${prefix}_PRESENTER_OAUTH_CLIENT_SECRET`),
    scope: "read write",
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
