// Fails when a flow folder in `flows/` has no `flow.test.ts`.
//
// Usage: node pipeline/check-tests-exist.ts

import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

const repositoryRoot = resolve(import.meta.dirname, "..");
const flowsDirectory = join(repositoryRoot, "flows");
const testFileName = "flow.test.ts";

async function listFlowFolders(): Promise<string[]> {
  try {
    const entries = await readdir(flowsDirectory, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return [];
    }
    throw error;
  }
}

async function hasTestFile(flowFolder: string): Promise<boolean> {
  try {
    return (
      await stat(join(flowsDirectory, flowFolder, testFileName))
    ).isFile();
  } catch {
    return false;
  }
}

const flowFolders = await listFlowFolders();
const foldersWithoutTests: string[] = [];
for (const flowFolder of flowFolders) {
  if (!(await hasTestFile(flowFolder))) foldersWithoutTests.push(flowFolder);
}

if (foldersWithoutTests.length === 0) {
  const count = flowFolders.length;
  console.log(
    count === 0
      ? "Tests present: there are no flow folders to check."
      : `Tests present: ${count} flow ${count === 1 ? "folder has" : "folders have"} a ${testFileName}.`,
  );
} else {
  for (const flowFolder of foldersWithoutTests) {
    const message = `tests missing: flows/${flowFolder} has no ${testFileName}. An engineer must add behaviour tests before this pull request can merge.`;
    console.error(message);
    if (process.env.GITHUB_ACTIONS === "true") {
      console.error(`::error title=Tests missing::${message}`);
    }
  }
  process.exitCode = 1;
}
