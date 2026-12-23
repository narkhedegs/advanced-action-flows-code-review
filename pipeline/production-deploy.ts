// The rules for putting a flow folder into production. The deploy and drift detection both use them,
// so a rollback follows exactly the same rules as a deploy.
//
// - Every connection a flow uses must exist in production before the flow is changed. Callers check
//   that with `describeMissingConnection`.
// - `publishFlowFolder` creates the production flow when there is none, saves a version with the code
//   and trigger of the flow folder and waits until Zendesk has computed the permissions the code
//   needs. The saved version must have the code of `flow.js` and the trigger of `trigger.json`, and
//   the computed permissions must equal `permissions.json`. When they do not, the version is not
//   published.
// - It then publishes the version. A warning from Zendesk is a failure.
// - It reads the published version back. Code and trigger must match the flow folder.
//
// The output has only flow names, version numbers, permission and connection names, the first 12
// characters of code hashes and the paths where a trigger differs. Warnings from Zendesk are shortened
// and have email addresses removed. The output never has identifiers, the subdomain, email addresses
// or person names.

import {
  findTriggerDifferences,
  hashCode,
  normalizeTrigger,
} from "./flow-comparison.ts";
import { difference } from "./flow-folder.ts";
import type { FlowFolder } from "./flow-folder.ts";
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

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : "unexpected error";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readSetting(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`The setting ${name} is missing`);
  return value;
}

export function readZendeskSettings(scope: string): ZendeskClientOptions {
  return {
    subdomain: readSetting("ZENDESK_SUBDOMAIN"),
    clientIdentifier: readSetting("ZENDESK_OAUTH_CLIENT_IDENTIFIER"),
    clientSecret: readSetting("ZENDESK_OAUTH_CLIENT_SECRET"),
    scope,
  };
}

export async function revokeToken(client: ZendeskClient): Promise<void> {
  try {
    await client.revokeToken();
  } catch (error) {
    console.warn(`Could not revoke the Zendesk token: ${describeError(error)}`);
  }
}

// Text from Zendesk that goes into a message, without email addresses and not too long.
export function cleanText(text: string): string {
  return text.replace(emailPattern, "<email>").slice(0, maximumDetailLength);
}

function describeWarning(warning: unknown): string {
  if (typeof warning === "string") return cleanText(warning);
  if (isRecord(warning) && typeof warning.message === "string") {
    return cleanText(warning.message);
  }
  return cleanText(JSON.stringify(warning) ?? "a warning without text");
}

export function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function formatNames(names: string[]): string {
  return names.length === 0 ? "none" : names.join(", ");
}

// The first 12 characters of the SHA-256 hash of the code.
export function shortHash(code: string): string {
  return hashCode(code).slice(0, hashLength);
}

// Compares the code and trigger of a version in Zendesk with the flow folder.
export function findContentProblems(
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

export function describeMissingConnection(
  connection: string,
  flowName: string,
): string {
  return `The connection "${connection}" used by the flow "${flowName}" does not exist in production. Create it in Admin Center, then deploy again.`;
}

// Saves the flow folder as a new version of the production flow, publishes it and reads it back.
// `existing` is the production flow with the name of the flow folder, or undefined when there is
// none. Throws when any check fails. Returns the production flow and the published version number.
export async function publishFlowFolder(
  client: ZendeskClient,
  folder: FlowFolder,
  existing: Flow | undefined,
): Promise<{ flow: Flow; version: number }> {
  const { name } = folder;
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
  return { flow, version: live.version };
}
