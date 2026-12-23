// Client for the advanced action flows API.
//
// The `/api/aaf/v1` paths are the API that Zendesk Admin Center uses for advanced action flows.
// It is not publicly documented, so Zendesk can change it without notice. The list of connection
// names comes from `/flowstate/connectors/connections`, which Admin Center also uses.
//
// Requests use an OAuth client credentials token. Error messages contain the HTTP method, the
// path template and the status, plus the error text from the response. They never contain tokens,
// secrets, the subdomain, headers or response bodies.

import { setTimeout as delay } from "node:timers/promises";

const maximumAttempts = 3;
const maximumRetryDelayMilliseconds = 60_000;
const requestTimeoutMilliseconds = 30_000;
const tokenLifetimeSeconds = 1800;
const terminalExecutionStatuses = ["succeeded", "failed", "aborted"];
const emailPattern = /[\w.+-]+@[\w-]+(\.[\w-]+)+/g;

export interface ZendeskClientOptions {
  subdomain: string;
  clientIdentifier: string;
  clientSecret: string;
  scope: string;
}

export interface FlowTrigger {
  type: string;
  [key: string]: unknown;
}

export interface Flow {
  id: string;
  name: string;
  is_active: boolean;
  latest_version_id: string | null;
  published_version_id: string | null;
}

// Only the fields the pipeline uses. Zendesk returns more, such as the flowchart, code
// explanations and the author, which are left out on purpose.
export interface FlowVersion {
  id: string;
  version: number;
  code: string;
  trigger_type: string;
  trigger_data: Record<string, unknown> | null;
  trigger: FlowTrigger;
  required_scopes: string[];
  required_scopes_status: string | null;
  // The shape of a filled value is not known. Zendesk leaves it null for versions saved through the API.
  selected_connections: unknown;
}

export interface PublishResult {
  warnings: unknown[];
}

export interface Execution {
  id: string;
  status: string;
  output: unknown;
}

export interface WaitOptions {
  timeoutMilliseconds?: number;
}

export interface ZendeskClient {
  listFlows(): Promise<Flow[]>;
  getFlow(flowId: string): Promise<Flow>;
  // Resolves to undefined when the flow does not exist.
  findFlow(flowId: string): Promise<Flow | undefined>;
  createFlow(details: { name: string; description: string }): Promise<Flow>;
  saveVersion(
    flowId: string,
    version: { code: string; trigger: FlowTrigger },
  ): Promise<{ version: number }>;
  getLatestVersion(flowId: string): Promise<FlowVersion>;
  // Resolves to undefined when the flow has no published version.
  getPublishedVersion(flowId: string): Promise<FlowVersion | undefined>;
  // Zendesk fills `required_scopes` a few seconds after a save. Like `waitForPublishedVersion`, this
  // counts `required_scopes_status` ready or null as settled. Pass the saved version number to
  // make sure the version being waited for is the latest one.
  waitForRequiredScopes(
    flowId: string,
    options?: WaitOptions & { version?: number },
  ): Promise<FlowVersion>;
  // Like `getPublishedVersion`, but waits until `required_scopes` has settled. Versions saved in the
  // flow builder keep `required_scopes_status` at null, so null counts as settled.
  waitForPublishedVersion(
    flowId: string,
    options?: WaitOptions,
  ): Promise<FlowVersion | undefined>;
  publish(flowId: string): Promise<PublishResult>;
  deleteFlow(flowId: string): Promise<void>;
  listConnectionNames(): Promise<string[]>;
  startExecution(
    flowId: string,
    inputArgs: Record<string, unknown>,
  ): Promise<{ executionId: string }>;
  getExecution(executionId: string): Promise<Execution>;
  waitForExecution(
    executionId: string,
    options?: WaitOptions,
  ): Promise<Execution>;
  revokeToken(): Promise<void>;
}

interface RequestOptions {
  parameters?: Record<string, string>;
  body?: unknown;
  authenticated?: boolean;
  // Statuses other than 2xx that are returned to the caller instead of thrown.
  acceptedStatuses?: number[];
}

export function createZendeskClient(
  options: ZendeskClientOptions,
): ZendeskClient {
  for (const [name, value] of Object.entries(options)) {
    if (!value) throw new Error(`The Zendesk client option "${name}" is empty`);
  }
  if (!/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/i.test(options.subdomain)) {
    throw new Error("The Zendesk subdomain is not valid");
  }
  const baseUrl = `https://${options.subdomain}.zendesk.com`;

  let token: string | undefined;
  let tokenRequest: Promise<string> | undefined;

  function getToken(): Promise<string> {
    tokenRequest ??= requestToken().catch((error: unknown) => {
      tokenRequest = undefined;
      throw error;
    });
    return tokenRequest;
  }

  async function requestToken(): Promise<string> {
    const { body } = await request("POST", "/oauth/tokens", {
      authenticated: false,
      body: {
        grant_type: "client_credentials",
        client_id: options.clientIdentifier,
        client_secret: options.clientSecret,
        scope: options.scope,
        expires_in: tokenLifetimeSeconds,
      },
    });
    const accessToken = isRecord(body) ? body.access_token : undefined;
    if (typeof accessToken !== "string" || accessToken === "") {
      throw new Error("POST /oauth/tokens returned no access token");
    }
    token = accessToken;
    return accessToken;
  }

  async function revokeToken(): Promise<void> {
    if (tokenRequest === undefined) return;
    await request("DELETE", "/api/v2/oauth/tokens/current");
    tokenRequest = undefined;
    token = undefined;
  }

  function hideSensitiveValues(text: string): string {
    let result = text;
    for (const value of [
      options.subdomain,
      options.clientIdentifier,
      options.clientSecret,
      token,
    ]) {
      if (value) result = result.replaceAll(value, "<redacted>");
    }
    return result.replace(emailPattern, "<email>").slice(0, 200);
  }

  async function request(
    method: string,
    pathTemplate: string,
    requestOptions: RequestOptions = {},
  ): Promise<{ status: number; body: unknown }> {
    const label = `${method} ${pathTemplate}`;
    const path = fillPathTemplate(pathTemplate, requestOptions.parameters);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (requestOptions.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    if (requestOptions.authenticated !== false) {
      headers.Authorization = `Bearer ${await getToken()}`;
    }

    for (let attempt = 1; ; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(`${baseUrl}${path}`, {
          method,
          headers,
          body:
            requestOptions.body === undefined
              ? undefined
              : JSON.stringify(requestOptions.body),
          credentials: "omit",
          redirect: "manual",
          signal: AbortSignal.timeout(requestTimeoutMilliseconds),
        });
      } catch (error) {
        // The cause is left out on purpose, because it can contain the host name.
        // eslint-disable-next-line preserve-caught-error
        throw new Error(`${label} failed: ${describeNetworkError(error)}`);
      }

      if (response.status === 429 && attempt < maximumAttempts) {
        await response.body?.cancel();
        await delay(retryDelayMilliseconds(response));
        continue;
      }

      const body = await readJson(response);
      if (
        response.ok ||
        requestOptions.acceptedStatuses?.includes(response.status)
      ) {
        return { status: response.status, body };
      }
      const detail = hideSensitiveValues(describeApiError(body));
      throw new Error(
        `${label} failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`,
      );
    }
  }

  async function listFlows(): Promise<Flow[]> {
    const { body } = await request("GET", "/api/aaf/v1/workflows");
    const rows = isRecord(body) ? body.workflows : undefined;
    if (!Array.isArray(rows)) throw unexpectedResponse("workflows");
    return rows.map((row) => parseFlow(row));
  }

  async function getFlow(flowId: string): Promise<Flow> {
    const { body } = await request("GET", "/api/aaf/v1/workflows/{flowId}", {
      parameters: { flowId },
    });
    return parseFlow(body);
  }

  async function findFlow(flowId: string): Promise<Flow | undefined> {
    const { status, body } = await request(
      "GET",
      "/api/aaf/v1/workflows/{flowId}",
      { parameters: { flowId }, acceptedStatuses: [404] },
    );
    return status === 404 ? undefined : parseFlow(body);
  }

  async function createFlow(details: {
    name: string;
    description: string;
  }): Promise<Flow> {
    const { body } = await request("POST", "/api/aaf/v1/workflows", {
      body: { name: details.name, description: details.description },
    });
    return parseFlow(body);
  }

  async function saveVersion(
    flowId: string,
    version: { code: string; trigger: FlowTrigger },
  ): Promise<{ version: number }> {
    const { body } = await request(
      "POST",
      "/api/aaf/v1/workflows/{flowId}/versions",
      {
        parameters: { flowId },
        body: { code: version.code, trigger: version.trigger },
      },
    );
    return { version: readNumber(expectRecord(body), "version") };
  }

  async function getLatestVersion(flowId: string): Promise<FlowVersion> {
    const { body } = await request(
      "GET",
      "/api/aaf/v1/workflows/{flowId}/versions/latest",
      { parameters: { flowId } },
    );
    return parseVersion(body);
  }

  async function getPublishedVersion(
    flowId: string,
  ): Promise<FlowVersion | undefined> {
    const { status, body } = await request(
      "GET",
      "/api/aaf/v1/workflows/{flowId}/versions/published",
      { parameters: { flowId }, acceptedStatuses: [404] },
    );
    return status === 404 ? undefined : parseVersion(body);
  }

  function waitForRequiredScopes(
    flowId: string,
    waitOptions: WaitOptions & { version?: number } = {},
  ): Promise<FlowVersion> {
    return pollUntil(
      () => getLatestVersion(flowId),
      (latest) =>
        (latest.required_scopes_status === "ready" ||
          latest.required_scopes_status === null) &&
        (waitOptions.version === undefined ||
          latest.version === waitOptions.version),
      {
        description: "the required scopes of the latest version to be ready",
        intervalMilliseconds: 2000,
        timeoutMilliseconds: waitOptions.timeoutMilliseconds ?? 60_000,
      },
    );
  }

  function waitForPublishedVersion(
    flowId: string,
    waitOptions: WaitOptions = {},
  ): Promise<FlowVersion | undefined> {
    return pollUntil(
      () => getPublishedVersion(flowId),
      (published) =>
        published === undefined ||
        published.required_scopes_status === "ready" ||
        published.required_scopes_status === null,
      {
        description: "the required scopes of the published version to be ready",
        intervalMilliseconds: 2000,
        timeoutMilliseconds: waitOptions.timeoutMilliseconds ?? 60_000,
      },
    );
  }

  async function publish(flowId: string): Promise<PublishResult> {
    const { body } = await request(
      "POST",
      "/api/aaf/v1/workflows/{flowId}/publish",
      { parameters: { flowId }, body: { action: "publish" } },
    );
    const warnings = isRecord(body) ? body.warnings : undefined;
    return { warnings: Array.isArray(warnings) ? warnings : [] };
  }

  async function deleteFlow(flowId: string): Promise<void> {
    await request("DELETE", "/api/aaf/v1/workflows/{flowId}", {
      parameters: { flowId },
    });
  }

  async function listConnectionNames(): Promise<string[]> {
    const { body } = await request("GET", "/flowstate/connectors/connections");
    const entries = isRecord(body) ? body.connections : undefined;
    if (!Array.isArray(entries)) throw unexpectedResponse("connections");
    return entries.flatMap((entry) =>
      isRecord(entry) && typeof entry.connection_name === "string"
        ? [entry.connection_name]
        : [],
    );
  }

  async function startExecution(
    flowId: string,
    inputArgs: Record<string, unknown>,
  ): Promise<{ executionId: string }> {
    const { body } = await request("POST", "/api/aaf/v1/executions", {
      body: { workflowId: flowId, inputArgs },
    });
    return { executionId: readString(expectRecord(body), "execution_id") };
  }

  async function getExecution(executionId: string): Promise<Execution> {
    const { body } = await request(
      "GET",
      "/api/aaf/v1/executions/{executionId}",
      { parameters: { executionId } },
    );
    const row = expectRecord(body);
    return {
      id: readString(row, "id"),
      status: readString(row, "status"),
      output: row.output ?? null,
    };
  }

  function waitForExecution(
    executionId: string,
    waitOptions: WaitOptions = {},
  ): Promise<Execution> {
    return pollUntil(
      () => getExecution(executionId),
      (execution) => terminalExecutionStatuses.includes(execution.status),
      {
        description: "the execution to finish",
        intervalMilliseconds: 1000,
        timeoutMilliseconds: waitOptions.timeoutMilliseconds ?? 60_000,
      },
    );
  }

  return {
    listFlows,
    getFlow,
    findFlow,
    createFlow,
    saveVersion,
    getLatestVersion,
    getPublishedVersion,
    waitForRequiredScopes,
    waitForPublishedVersion,
    publish,
    deleteFlow,
    listConnectionNames,
    startExecution,
    getExecution,
    waitForExecution,
    revokeToken,
  };
}

async function pollUntil<Value>(
  read: () => Promise<Value>,
  isDone: (value: Value) => boolean,
  settings: {
    description: string;
    intervalMilliseconds: number;
    timeoutMilliseconds: number;
  },
): Promise<Value> {
  const deadline = Date.now() + settings.timeoutMilliseconds;
  for (;;) {
    const value = await read();
    if (isDone(value)) return value;
    if (Date.now() >= deadline) {
      throw new Error(
        `Timed out after ${settings.timeoutMilliseconds / 1000} seconds waiting for ${settings.description}`,
      );
    }
    await delay(settings.intervalMilliseconds);
  }
}

function fillPathTemplate(
  template: string,
  parameters: Record<string, string> = {},
): string {
  return template.replace(/\{(\w+)\}/g, (_match, name: string) => {
    const value = parameters[name];
    if (value === undefined)
      throw new Error(`Missing path parameter "${name}"`);
    return encodeURIComponent(value);
  });
}

function retryDelayMilliseconds(response: Response): number {
  const header = response.headers.get("Retry-After");
  const seconds = header === null ? Number.NaN : Number(header);
  const delaySeconds = Number.isFinite(seconds) && seconds >= 0 ? seconds : 1;
  return Math.min(delaySeconds * 1000, maximumRetryDelayMilliseconds);
}

async function readJson(response: Response): Promise<unknown> {
  const text = await response.text();
  if (text === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// The text of `error`, `error_description` and `errors[].message`, when the response has them.
function describeApiError(body: unknown): string {
  if (!isRecord(body)) return "";
  const messages: string[] = [];
  if (typeof body.error === "string") messages.push(body.error);
  if (isRecord(body.error) && typeof body.error.message === "string") {
    messages.push(body.error.message);
  }
  if (typeof body.error_description === "string") {
    messages.push(body.error_description);
  }
  if (Array.isArray(body.errors)) {
    for (const entry of body.errors) {
      if (isRecord(entry) && typeof entry.message === "string") {
        messages.push(entry.message);
      }
    }
  }
  return [...new Set(messages)].join(", ");
}

// Reports only the kind of failure, never the original message.
function describeNetworkError(error: unknown): string {
  if (error instanceof Error && error.name === "TimeoutError") {
    return "the request timed out";
  }
  const cause = error instanceof Error ? error.cause : undefined;
  const code = isRecord(cause) ? cause.code : undefined;
  return typeof code === "string" ? `network error (${code})` : "network error";
}

function parseFlow(json: unknown): Flow {
  const row = expectRecord(json);
  return {
    id: readString(row, "id"),
    name: readString(row, "name"),
    is_active: readBoolean(row, "is_active"),
    latest_version_id: readNullableString(row, "latest_version_id"),
    published_version_id: readNullableString(row, "published_version_id"),
  };
}

function parseVersion(json: unknown): FlowVersion {
  const row = expectRecord(json);
  const trigger = row.trigger;
  if (!isRecord(trigger) || typeof trigger.type !== "string") {
    throw unexpectedResponse("trigger");
  }
  const triggerData = row.trigger_data ?? null;
  if (triggerData !== null && !isRecord(triggerData)) {
    throw unexpectedResponse("trigger_data");
  }
  const requiredScopes = row.required_scopes;
  if (
    !Array.isArray(requiredScopes) ||
    !requiredScopes.every((scope) => typeof scope === "string")
  ) {
    throw unexpectedResponse("required_scopes");
  }
  return {
    id: readString(row, "id"),
    version: readNumber(row, "version"),
    code: readString(row, "code"),
    trigger_type: readString(row, "trigger_type"),
    trigger_data: triggerData,
    trigger: { ...trigger, type: trigger.type },
    required_scopes: requiredScopes,
    required_scopes_status: readNullableString(row, "required_scopes_status"),
    selected_connections: row.selected_connections ?? null,
  };
}

function unexpectedResponse(field: string): Error {
  return new Error(
    `Unexpected response: the field "${field}" is missing or has the wrong type`,
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function expectRecord(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) throw new Error("Unexpected response: no JSON object");
  return value;
}

function readString(row: Record<string, unknown>, key: string): string {
  const value = row[key];
  if (typeof value !== "string") throw unexpectedResponse(key);
  return value;
}

function readNullableString(
  row: Record<string, unknown>,
  key: string,
): string | null {
  const value = row[key] ?? null;
  if (value !== null && typeof value !== "string")
    throw unexpectedResponse(key);
  return value;
}

function readNumber(row: Record<string, unknown>, key: string): number {
  const value = row[key];
  if (typeof value !== "number") throw unexpectedResponse(key);
  return value;
}

function readBoolean(row: Record<string, unknown>, key: string): boolean {
  const value = row[key];
  if (typeof value !== "boolean") throw unexpectedResponse(key);
  return value;
}
