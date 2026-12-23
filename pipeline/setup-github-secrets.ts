// Creates the GitHub environments and copies the Zendesk pipeline settings from `.env` into them.
//
// Usage: pnpm setup:github-secrets [--dry-run]
//
// Environments:
// - sandbox has no protection and holds the settings of the sandbox pipeline client.
// - production only accepts deployments from the main branch and holds the settings of the
//   production pipeline client.
// - zendesk-admin-approval has a required reviewer and no secrets. A deployment waits there until a
//   Zendesk admin has approved the new permissions or connections and the reviewer approves the job.
//   The reviewer is the GitHub user who runs this script. A reviewer can approve their own
//   deployment, so the person who merged a pull request can approve.
//
// Running it again updates what exists. The secret values are only sent through the standard input
// of `gh secret set`. The output has only names and statuses, never values.
//
// With `--dry-run` the script prints the environment and secret names it would set and changes
// nothing. It needs GitHub CLI access only for a real run.

import { parseArgs } from "node:util";
import { resolve } from "node:path";
import { runCommand } from "./run-command.ts";

const repositoryRoot = resolve(import.meta.dirname, "..");
const deploymentBranch = "main";

interface EnvironmentSetup {
  name: string;
  description: string;
  requiresReviewer: boolean;
  onlyDeploymentBranch: boolean;
  // The settings of the Zendesk pipeline client come from variables that start with this text.
  variablePrefix: string | undefined;
}

interface SecretSource {
  secretName: string;
  variableName: string;
}

const environments: EnvironmentSetup[] = [
  {
    name: "sandbox",
    description: "no protection",
    requiresReviewer: false,
    onlyDeploymentBranch: false,
    variablePrefix: "ZENDESK_SANDBOX",
  },
  {
    name: "production",
    description: `deployments only from the ${deploymentBranch} branch`,
    requiresReviewer: false,
    onlyDeploymentBranch: true,
    variablePrefix: "ZENDESK_PRODUCTION",
  },
  {
    name: "zendesk-admin-approval",
    description: "required reviewer, no secrets",
    requiresReviewer: true,
    onlyDeploymentBranch: false,
    variablePrefix: undefined,
  },
];

function gitHub(gitHubArguments: string[], input?: string): Promise<string> {
  return runCommand("gh", gitHubArguments, {
    input,
    workingDirectory: repositoryRoot,
  });
}

function listSecretSources(variablePrefix: string | undefined): SecretSource[] {
  if (variablePrefix === undefined) return [];
  return [
    {
      secretName: "ZENDESK_SUBDOMAIN",
      variableName: `${variablePrefix}_SUBDOMAIN`,
    },
    {
      secretName: "ZENDESK_OAUTH_CLIENT_IDENTIFIER",
      variableName: `${variablePrefix}_PIPELINE_OAUTH_CLIENT_IDENTIFIER`,
    },
    {
      secretName: "ZENDESK_OAUTH_CLIENT_SECRET",
      variableName: `${variablePrefix}_PIPELINE_OAUTH_CLIENT_SECRET`,
    },
  ];
}

function hasValue(variableName: string): boolean {
  return Boolean(process.env[variableName]);
}

function listMissingVariables(): string[] {
  return environments
    .flatMap((environment) => listSecretSources(environment.variablePrefix))
    .map((source) => source.variableName)
    .filter((variableName) => !hasValue(variableName));
}

function printDryRun(): void {
  console.log("Dry run: nothing is changed on GitHub.");
  for (const environment of environments) {
    console.log(`Environment ${environment.name}: ${environment.description}`);
    for (const source of listSecretSources(environment.variablePrefix)) {
      const status = hasValue(source.variableName) ? "found" : "MISSING";
      console.log(
        `  Secret ${source.secretName} from ${source.variableName} (${status} in .env)`,
      );
    }
  }
}

// The documented settings of "Create or update an environment". Sending every setting makes
// a repeated run leave the same result.
function buildEnvironmentSettings(
  environment: EnvironmentSetup,
  reviewerIdentifier: number,
): string {
  return JSON.stringify({
    wait_timer: 0,
    prevent_self_review: false,
    reviewers: environment.requiresReviewer
      ? [{ type: "User", id: reviewerIdentifier }]
      : [],
    deployment_branch_policy: environment.onlyDeploymentBranch
      ? { protected_branches: false, custom_branch_policies: true }
      : null,
  });
}

async function allowOnlyDeploymentBranch(
  repository: string,
  environmentName: string,
): Promise<void> {
  const path = `repos/${repository}/environments/${encodeURIComponent(environmentName)}/deployment-branch-policies`;
  const listing: unknown = JSON.parse(await gitHub(["api", path]));
  const policies =
    typeof listing === "object" &&
    listing !== null &&
    "branch_policies" in listing &&
    Array.isArray(listing.branch_policies)
      ? (listing.branch_policies as {
          id: number;
          name: string;
          type?: string;
        }[])
      : [];

  let hasDeploymentBranch = false;
  for (const policy of policies) {
    if (
      !hasDeploymentBranch &&
      policy.name === deploymentBranch &&
      policy.type === "branch"
    ) {
      hasDeploymentBranch = true;
      continue;
    }
    await gitHub(["api", "--method", "DELETE", `${path}/${policy.id}`]);
  }
  if (!hasDeploymentBranch) {
    await gitHub(
      ["api", "--method", "POST", path, "--input", "-"],
      JSON.stringify({ name: deploymentBranch, type: "branch" }),
    );
  }
  console.log(`  Deployment branches: only ${deploymentBranch}`);
}

async function setSecret(
  repository: string,
  environmentName: string,
  source: SecretSource,
): Promise<void> {
  await gitHub(
    [
      "secret",
      "set",
      source.secretName,
      "--env",
      environmentName,
      "--repo",
      repository,
    ],
    process.env[source.variableName],
  );
  console.log(`  Secret ${source.secretName}: set`);
}

async function setUpEnvironments(): Promise<void> {
  const missing = listMissingVariables();
  if (missing.length > 0) {
    throw new Error(
      `These variables are missing or empty in .env: ${missing.join(", ")}`,
    );
  }

  const repository = (
    await gitHub([
      "repo",
      "view",
      "--json",
      "nameWithOwner",
      "--jq",
      ".nameWithOwner",
    ])
  ).trim();
  const reviewerIdentifier = Number(
    (await gitHub(["api", "user", "--jq", ".id"])).trim(),
  );
  if (!Number.isInteger(reviewerIdentifier)) {
    throw new Error("Could not read the signed-in GitHub user");
  }

  for (const environment of environments) {
    await gitHub(
      [
        "api",
        "--method",
        "PUT",
        `repos/${repository}/environments/${encodeURIComponent(environment.name)}`,
        "--input",
        "-",
      ],
      buildEnvironmentSettings(environment, reviewerIdentifier),
    );
    console.log(`Environment ${environment.name}: ${environment.description}`);
    if (environment.onlyDeploymentBranch) {
      await allowOnlyDeploymentBranch(repository, environment.name);
    }
    for (const source of listSecretSources(environment.variablePrefix)) {
      await setSecret(repository, environment.name, source);
    }
  }
}

try {
  const { values } = parseArgs({
    options: { "dry-run": { type: "boolean", default: false } },
  });
  if (values["dry-run"]) {
    printDryRun();
  } else {
    await setUpEnvironments();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : "unexpected error");
  process.exitCode = 1;
}
