// Helpers for comparing a flow from the repository with a version that Zendesk returns.

import { createHash } from "node:crypto";
import type { FlowTrigger } from "./zendesk-client.ts";

// The SHA-256 hash of the flow code as lower case hexadecimal text.
export function hashCode(code: string): string {
  return createHash("sha256").update(code, "utf8").digest("hex");
}

// Zendesk fills in defaults when it reads a trigger back, for example `array: false` on every input
// parameter of a manual trigger. This removes those defaults and sorts the keys, so the text of a
// trigger from `trigger.json` equals the text of the same trigger read from Zendesk. Compare
// triggers only through this function. Add any other default that Zendesk starts to add here.
export function normalizeTrigger(trigger: FlowTrigger): string {
  return JSON.stringify(normalizeValue(trigger, undefined));
}

function normalizeValue(value: unknown, key: string | undefined): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => normalizeValue(item, key));
  }
  if (typeof value !== "object" || value === null) return value;
  const normalized: Record<string, unknown> = {};
  for (const name of Object.keys(value).sort()) {
    const item = (value as Record<string, unknown>)[name];
    const isDefaultArrayFlag =
      key === "params" && name === "array" && item === false;
    if (!isDefaultArrayFlag) normalized[name] = normalizeValue(item, name);
  }
  return normalized;
}

// The paths where two triggers differ after normalizing them, for example `trigger.params[0].name`.
// The result has no values, so it is safe to print what Zendesk returned.
export function findTriggerDifferences(
  expected: FlowTrigger,
  actual: FlowTrigger,
): string[] {
  return collectDifferences(
    JSON.parse(normalizeTrigger(expected)),
    JSON.parse(normalizeTrigger(actual)),
    "trigger",
  );
}

function collectDifferences(
  expected: unknown,
  actual: unknown,
  path: string,
): string[] {
  if (Array.isArray(expected) && Array.isArray(actual)) {
    const length = Math.max(expected.length, actual.length);
    return Array.from({ length }, (_unused, index) =>
      collectDifferences(expected[index], actual[index], `${path}[${index}]`),
    ).flat();
  }
  if (isRecord(expected) && isRecord(actual)) {
    const keys = [
      ...new Set([...Object.keys(expected), ...Object.keys(actual)]),
    ].sort();
    return keys.flatMap((key) =>
      collectDifferences(expected[key], actual[key], `${path}.${key}`),
    );
  }
  return JSON.stringify(expected) === JSON.stringify(actual) ? [] : [path];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
