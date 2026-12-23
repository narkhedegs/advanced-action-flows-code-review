// Runs a program such as `git` or `gh` without a shell, so arguments are never parsed as shell text.
//
// Pass secret values through `input`, which is written to standard input. Arguments can show up in
// process lists and error messages, standard input cannot. An error message holds the program name,
// its first argument and the start of what the program wrote to standard error.

import { execFile } from "node:child_process";

const maximumOutputBytes = 64 * 1024 * 1024;
const maximumErrorLength = 500;

export interface RunCommandOptions {
  // Written to standard input. Standard input is closed right away when this is not set.
  input?: string;
  workingDirectory?: string;
  // Variables added to the environment of the program, for example a different `GH_TOKEN`.
  environment?: Record<string, string>;
}

export function runCommand(
  command: string,
  commandArguments: string[],
  options: RunCommandOptions = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      commandArguments,
      {
        cwd: options.workingDirectory,
        encoding: "utf8",
        maxBuffer: maximumOutputBytes,
        // Fail instead of waiting for a person to type a user name or choose an answer.
        env: {
          ...process.env,
          ...options.environment,
          GIT_TERMINAL_PROMPT: "0",
          GH_PROMPT_DISABLED: "1",
        },
      },
      (error, standardOutput, standardError) => {
        if (error) {
          const detail = standardError.trim() || error.message;
          reject(
            new Error(
              `${command} ${commandArguments[0] ?? ""} failed: ${detail.slice(0, maximumErrorLength)}`,
            ),
          );
          return;
        }
        resolve(standardOutput);
      },
    );
    // A program that exits without reading its input is reported through its exit code.
    child.stdin?.on("error", () => {});
    child.stdin?.end(options.input);
  });
}
