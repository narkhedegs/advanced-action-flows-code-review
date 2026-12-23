# Advanced action flows code review

A working example of code review for Zendesk advanced action flows: automated tests, human review and change facts before anything reaches production.

Not an official Zendesk project.

## How it works

A builder creates a flow in a Zendesk sandbox with Zendesk AI. A CI/CD pipeline then moves the flow to production through a pull request. Nobody copies flow code into Git by hand.

```mermaid
flowchart TD
    buildFlow["Build the flow in the sandbox with Zendesk AI"] --> publishFlow["Publish in the sandbox (the ready signal)"]
    publishFlow --> syncFlow["Sync opens a pull request"]
    syncFlow --> reviewChange["Checks and code owner review"]
    reviewChange --> mergeChange["Merge to main"]
    mergeChange --> needsApproval{"New permission or connection?"}
    needsApproval -- Yes --> adminApproval["Pause for Zendesk admin approval"]
    needsApproval -- No --> deployFlow["Deploy as a service account"]
    adminApproval --> deployFlow
    deployFlow --> verifyFlow["Verify by reading the flow back"]
    verifyFlow --> detectDrift["Drift detection compares production with the last deployment"]
    detectDrift -- Change found --> rollBack["Roll back and open an issue"]
```

| Stage           | What happens                                                                                                           | Gate                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------------- | -------------------------------------------- |
| Build           | A builder describes the flow to Zendesk AI in the sandbox and tests it there.                                          | Production is untouched                      |
| Publish         | The builder publishes the flow. Saved drafts are ignored.                                                              | Publishing is the ready signal               |
| Sync            | The pipeline copies the published flow to the branch `sync/<flow-name>` and opens or updates one pull request.         | The pipeline never pushes to `main`          |
| Review          | Automated checks run. Code owners review the change facts, the tests and the code.                                     | Required checks and code owner approval      |
| Merge           | A squash merge puts one approved change on `main`.                                                                     | Pull request required                        |
| Deploy          | A service account saves and publishes the flow in production.                                                          | Optional Zendesk admin approval pause        |
| Verify          | The deploy reads the published flow back from Zendesk.                                                                 | The deploy fails when anything differs       |
| Drift detection | The pipeline compares production with the last successful deployment. It rolls back changes made outside the pipeline. | Automatic rollback and an issue for a person |

Sync and drift detection run every 15 minutes and from a **Run workflow** button on the Actions tab.

## The gates and how GitHub enforces them

A ruleset on `main` (GitHub's branch protection) and GitHub environments enforce every gate.

| Gate                   | What blocks                                                                  | GitHub feature                                                |
| ---------------------- | ---------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Tests present          | A flow folder without `flow.test.ts`                                         | Required check `Tests present`                                |
| Flow tests             | A flow that fails its behaviour tests                                        | Required check `Flow tests`                                   |
| Code quality           | Type errors, lint errors and formatting problems                             | Required check `Code quality`                                 |
| Change facts           | A `connections.json` that does not list the connections the code uses        | Required check `Change facts` and a pull request comment      |
| Code owner review      | A merge without approval from the owners of every changed file               | `CODEOWNERS` and a ruleset that requires code owner review    |
| Fresh approvals        | An approval given before the latest commit                                   | Ruleset option to dismiss stale approvals on new commits      |
| Squash merge only      | Merge commits and rebases, so one commit on `main` is one approved change    | Repository merge settings and the ruleset                     |
| Production from `main` | A deploy from any other branch                                               | Environment `production` limited to the `main` branch         |
| Zendesk admin approval | A deploy that needs a new permission or connection, until an admin has acted | Environment `zendesk-admin-approval` with a required reviewer |
| Read-back verification | A deploy whose code, trigger or permissions differ from the repository       | A failing job in the Deploy workflow                          |
| Drift detection        | A change made directly in production                                         | Scheduled workflow and GitHub issues                          |

How the more detailed gates work:

- **Change facts.** One comment on every pull request, updated on every push. It lists trigger changes, permissions and connections added or removed, direct HTTP calls, dynamic connection access, who must approve and whether the deploy will pause. The check fails only when `connections.json` does not match the connections in the code.
- **Code owners.** `connections.json`, `permissions.json` and `flow.test.ts` each have their own owners. API owners review connections, security reviews permissions and engineers review tests.
- **Zendesk admin approval.** Zendesk approves permissions for the whole account. So the deploy pauses only when a flow needs a permission or connection that no flow on `main` uses yet. The admin approves the permissions and creates the connections in Admin Center. A reviewer then approves the job in GitHub. After that, the deploy checks that every connection exists in production before it changes anything.
- **Drift detection.** It compares the published version of each flow in production with the flows of the last successful deployment. When a flow differs, it saves the approved version again, publishes it and opens a GitHub issue. The issue stays open for a person to investigate. A flow in production that is not in the repository gets an alert issue and is never changed.

## What a flow folder contains

Each flow has one folder in `flows/`, for example `flows/ticket-triage/`.

| File               | What it holds                                                                                                    | Written by |
| ------------------ | ---------------------------------------------------------------------------------------------------------------- | ---------- |
| `flow.js`          | The flow code, exactly as Zendesk has it. Never edit it by hand.                                                 | Sync       |
| `flow.json`        | The exact Zendesk flow name. The deploy finds the production flow by this name, so a renamed flow is a new flow. | Sync       |
| `trigger.json`     | The trigger of the flow.                                                                                         | Sync       |
| `permissions.json` | The Zendesk permissions the flow needs, as Zendesk computed them from the code.                                  | Sync       |
| `connections.json` | The connection names the flow uses, derived from the code.                                                       | Sync       |
| `flow.test.ts`     | The behaviour tests.                                                                                             | Engineers  |

Sync never touches `flow.test.ts`. When the builder publishes again, sync adds a commit to the same pull request. The test commits stay and earlier approvals are dismissed. To remove a flow, delete its folder in a pull request. The deploy then deletes the flow in production.

## Writing flow tests

Tests run the unchanged `flow.js` against a fake Zendesk runtime that records every call the flow makes.

- **Test behaviour at the runtime boundary.** Check the calls to `tickets`, `users` and `connections`. Do not check how the code is organized, because Zendesk AI can rewrite it.
- **Write "must never" tests.** For example, never add a public comment and never change the assignee. These catch a rewrite that breaks a rule.
- **Pin rules, not wording.** Test that a note is added, not the exact sentence.
- **Model the data, not the implementation.** Give the fake runtime a ticket, a requester or an order. Do not fake the helper functions of the flow.
- **Take credentials only from Zendesk secrets and connections.** Flow code and tests never contain a key, token or password.

```ts
import { expect, it } from "vitest";
import { readFlowCode, runFlow } from "#test-harness";

const flowCode = await readFlowCode(import.meta.dirname);

async function changesFor(tags: string[]) {
  const ticket = { id: 101, status: "open", tags };
  const run = await runFlow(flowCode, {
    input: { ticket },
    runtime: { tickets: { get: () => ticket, update: () => ticket } },
  });
  const updates = run.calls.filter((call) => call.path === "tickets.update");
  return Object.assign({}, ...updates.map((call) => call.args[1]));
}

it("sets the priority to high on a billing ticket", async () => {
  expect(await changesFor(["billing"])).toMatchObject({ priority: "high" });
});

it("must never add a comment", async () => {
  expect(await changesFor(["billing"])).not.toHaveProperty("comment");
});
```

The fake runtime is not the real Zendesk runtime. It does not check permissions or platform limits. The tests raise your confidence and do not replace a test run in the sandbox.

## What to copy into your own repository

- `pipeline/`: the scripts for the checks, sync, deploy and drift detection. They are plain Node.
- `test-harness/`: the fake Zendesk runtime. Keep the `#test-harness` entry in `package.json`.
- `.github/`: every workflow except `reset-demo.yml`, and `CODEOWNERS`.
- `flows/`: one folder per flow, as described above.
- Configuration: `package.json`, `pnpm-lock.yaml`, `.node-version`, `tsconfig.json`, `eslint.config.js`, `vitest.config.ts`, `.prettierrc.json`, `.prettierignore`, `.gitignore` and `.env.example`.

`demo/` and `reset-demo.yml` exist only for the demonstration and are safe to delete. Remove the `demo` command from `package.json` too. Nothing in `pipeline/` depends on `demo/`.

## Demo scenarios

| Scenario                                  | What it shows                                                                                                                                                          |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. A new flow reaches production          | A flow built in the sandbox becomes a pull request. `Tests present` is red until engineers add tests. Then all checks pass, a code owner approves and the deploy runs. |
| 2. Failing tests and a missing connection | A change breaks a test and adds a connection. Change facts flags the connection. The deploy waits until an admin creates it in production.                             |
| 3. Drift detection                        | An admin edits a flow in production. Drift detection finds the change, puts the approved version back and opens an issue.                                              |

Run `pnpm demo` to list the steps. The pipeline also handles new Zendesk permissions, edits after approval and rule-breaking rewrites, which the demo does not show.

## Set up your own copy

You need a Zendesk account with a sandbox, a GitHub repository, two service accounts and a GitHub App. The [setup guide](documentation/setup.md) walks through the one-time setup step by step.

## Commands

- `pnpm install`: installs the development tools.
- `pnpm typecheck`: checks the TypeScript files for type errors.
- `pnpm lint`: looks for common code problems.
- `pnpm format:check`: checks that files follow the formatting rules.
- `pnpm test`: runs the flow tests.
- `pnpm setup:github-secrets`: creates the GitHub environments and copies the Zendesk settings from `.env` into them.
- `pnpm demo <step>`: plays one step of the demonstration. Run `pnpm demo` to list the steps.

## Adapting it to your organization

- **Teams.** In `.github/CODEOWNERS`, replace the owners with your teams, such as `@your-org/api-owners`, `@your-org/security` and `@your-org/engineers`.
- **AI reviews.** Add your AI code review and AI security review as required checks in `checks.yml` and in the ruleset. This example leaves them out on purpose.
- **Secrets.** Keep OAuth client secrets in your secrets manager. `pnpm setup:github-secrets` copies them from a local `.env` file, which suits a first setup.
- **Other CI/CD systems.** The scripts are plain Node and the `gh` command line tool. You need your own equivalents of environments, required reviewers and branch protection.
- **One repository per Zendesk account.** One repository holds all flows of one account, one folder per flow.
- **Connections stay an admin task.** OAuth tokens can list connections but cannot create them. An admin creates each connection in Admin Center.
- **Direct edits.** The Zendesk audit log does not record publishes. Drift detection is the control for direct edits in production.
- **Scheduled runs.** GitHub can delay scheduled workflows. It also pauses them in a public repository with no activity for 60 days. Use the **Run workflow** button when you need a result now.
