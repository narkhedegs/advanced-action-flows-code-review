// A fake Zendesk runtime for testing advanced action flows.
//
// runFlow() loads a flow's `flow.js` unchanged into a node:vm context. The context has recording
// stand-ins for the objects the advanced action flows runtime provides (`input`, `output`, `console`,
// `tickets`, `connections` and so on). It runs `workflow()` and returns the output, every runtime call
// the flow made, the console logs and the error the flow threw, if any.
//
// node:vm is not a security sandbox. This file is for behaviour testing only, never use it to run
// code you do not trust. It does not model pause and resume (a pause is only recorded and the flow
// keeps running), platform limits, permission checks or the Zendesk API allowlist.

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createContext, runInContext } from "node:vm";

const runtimeObjectNames = [
  "accounts",
  "actions",
  "agents",
  "approvals",
  "assets",
  "connections",
  "crypto",
  "data",
  "fetch",
  "http",
  "HttpClient",
  "objects",
  "pause",
  "secrets",
  "sleep",
  "storage",
  "taskLists",
  "tickets",
  "users",
  "workflows",
];

const unavailableBuiltIns = [
  "Proxy",
  "Reflect",
  "WeakMap",
  "WeakSet",
  "WeakRef",
  "SharedArrayBuffer",
  "WebAssembly",
];

const synchronousTimeoutMilliseconds = 2000;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type RuntimeHandler = (...args: any[]) => unknown;

export type RuntimeValue = string | number | boolean | null | unknown[];

// A tree that mirrors the runtime objects. A function answers calls at its path, any other
// value is returned as it is, for example `users: { runner: { id: 7 } }`.
export interface FakeRuntime {
  [name: string]: RuntimeHandler | FakeRuntime | RuntimeValue;
}

export interface RunFlowOptions {
  input?: Record<string, unknown>;
  runtime?: FakeRuntime;
}

export interface RecordedCall {
  path: string;
  args: unknown[];
}

export interface LogEntry {
  level: "log" | "info" | "warn" | "error";
  args: unknown[];
}

export interface FlowFailure {
  name: string;
  message: string;
}

export interface FlowRun {
  output: Record<string, unknown>;
  calls: RecordedCall[];
  logs: LogEntry[];
  error: FlowFailure | undefined;
}

interface Recording {
  calls: RecordedCall[];
  FlowError: ErrorConstructor;
}

export async function readFlowCode(folderPath: string): Promise<string> {
  return readFile(join(folderPath, "flow.js"), "utf8");
}

// The runtime throws an error with `status`, `statusText` and `body` when an HTTP call
// does not return a 2xx response. Use this in a handler to simulate that.
export function createHttpError(
  status: number,
  statusText: string,
  body?: unknown,
): Error {
  return Object.assign(new Error(`HTTP ${status} ${statusText}`), {
    status,
    statusText,
    body,
  });
}

export async function runFlow(
  code: string,
  options: RunFlowOptions = {},
): Promise<FlowRun> {
  const runtime = options.runtime ?? {};
  for (const name of Object.keys(runtime)) {
    if (!runtimeObjectNames.includes(name)) {
      throw new Error(
        `Unknown runtime object "${name}". Known objects: ${runtimeObjectNames.join(", ")}`,
      );
    }
  }

  const calls: RecordedCall[] = [];
  const logs: LogEntry[] = [];
  const sandbox: Record<string, unknown> = {};
  const context = createContext(sandbox, {
    codeGeneration: { strings: false, wasm: false },
  });
  runInContext(
    `for (const name of ${JSON.stringify(unavailableBuiltIns)}) delete globalThis[name];`,
    context,
  );
  const recording: Recording = {
    calls,
    FlowError: runInContext("Error", context) as ErrorConstructor,
  };

  Object.assign(sandbox, {
    input: structuredClone(options.input ?? {}),
    output: {},
    console: createConsole(logs),
    URL,
    URLSearchParams,
    TextEncoder,
    TextDecoder,
    atob,
    btoa,
    FormData,
  });
  for (const name of runtimeObjectNames) {
    sandbox[name] = createRecorder(name, runtime[name], recording);
  }

  let error: FlowFailure | undefined;
  try {
    runInContext(code, context, {
      filename: "flow.js",
      timeout: synchronousTimeoutMilliseconds,
    });
    if (runInContext("typeof workflow", context) !== "function") {
      throw new Error('The flow code must define a function named "workflow"');
    }
    await runInContext("workflow()", context, {
      timeout: synchronousTimeoutMilliseconds,
    });
  } catch (thrown) {
    error = describeFailure(thrown);
  }

  return {
    output: snapshot(sandbox.output) as Record<string, unknown>,
    calls,
    logs,
    error,
  };
}

// Any property of a recorder is another recorder, so `connections.any_name.get(...)` works for any
// connection name. Calling a recorder records the call and runs the handler for that path, if
// the test supplied one. Without a handler the call returns undefined.
function createRecorder(
  path: string,
  node: FakeRuntime[string] | undefined,
  recording: Recording,
): object {
  return new Proxy(function recordedCall() {}, {
    get(_target, property) {
      if (
        typeof property === "symbol" ||
        property === "then" ||
        property === "toJSON"
      ) {
        return undefined;
      }
      const child = isNamespace(node) ? node[property] : undefined;
      if (isPlainValue(child)) return child;
      return createRecorder(`${path}.${property}`, child, recording);
    },
    apply(_target, _thisArgument, args) {
      return recordCall(path, node, args, recording);
    },
    // `new HttpClient({ baseUrl })` is recorded and its methods are recorded under `HttpClient`.
    construct(_target, args) {
      recordCall(path, undefined, args, recording);
      return createRecorder(path, node, recording);
    },
  });
}

function recordCall(
  path: string,
  handler: unknown,
  args: unknown[],
  recording: Recording,
): unknown {
  recording.calls.push({ path, args: args.map(snapshot) });
  if (typeof handler !== "function") return undefined;
  try {
    const result = (handler as RuntimeHandler)(...args);
    return isThenable(result)
      ? result.then(undefined, (error: unknown) => {
          throw toFlowError(error, recording.FlowError);
        })
      : result;
  } catch (error) {
    throw toFlowError(error, recording.FlowError);
  }
}

// An error created in the test belongs to another realm, so `error instanceof Error` inside the
// flow would be false. Rebuild it with the flow's own Error class and keep `status`, `body` and so on.
function toFlowError(error: unknown, FlowError: ErrorConstructor): unknown {
  if (!(error instanceof Error)) return error;
  return Object.assign(new FlowError(error.message), error, {
    name: error.name,
  });
}

function createConsole(logs: LogEntry[]): Record<string, unknown> {
  const levels = ["log", "info", "warn", "error"] as const;
  return Object.fromEntries(
    levels.map((level) => [
      level,
      (...args: unknown[]) => {
        logs.push({ level, args: args.map(snapshot) });
      },
    ]),
  );
}

// A JSON copy taken at the time of the call. It avoids comparison problems between objects from
// different realms and keeps the record safe from later changes by the flow.
function snapshot(value: unknown): unknown {
  try {
    const text = JSON.stringify(value);
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return String(value);
  }
}

function describeFailure(thrown: unknown): FlowFailure {
  if (typeof thrown === "object" && thrown !== null && "message" in thrown) {
    const { name, message } = thrown as { name?: unknown; message: unknown };
    return { name: String(name ?? "Error"), message: String(message) };
  }
  return { name: "Error", message: String(thrown) };
}

function isNamespace(
  value: unknown,
): value is Record<string, FakeRuntime[string]> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainValue(value: unknown): boolean {
  return (
    value !== undefined && typeof value !== "function" && !isNamespace(value)
  );
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    typeof value === "object" &&
    value !== null &&
    "then" in value &&
    typeof value.then === "function"
  );
}
