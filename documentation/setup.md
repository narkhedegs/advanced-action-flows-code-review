# Set up your own copy

This is the one-time setup for your own copy of the pipeline. Do the steps in order. Values in angle brackets, such as `<your-subdomain>`, are yours. Never commit a secret. Git ignores `.env` and `*.pem` files.

## 1. What you need

- A Zendesk account with advanced action flows and a sandbox. This guide calls the account "production".
- Admin access to the Zendesk account.
- A GitHub repository that holds your copy of this repository, and admin access to it. Public repositories have every GitHub feature used here on all plans. For a private repository, check GitHub's plan documentation.
- Node 26, pnpm and the GitHub CLI (`gh`). Sign in with `gh auth login`.

Run `pnpm install` in your copy.

## 2. Zendesk sandbox

1. In production Admin Center, open **Account**, **Sandbox**, then **Sandboxes**.
2. Choose **Create sandbox**, enter a name and set the number of tickets to copy to 0. Flows do not need tickets.
3. Wait until the sandbox is ready. Sign in to it as an admin and note its subdomain.

Create the sandbox before the service accounts. A sandbox copies the users of production and changes their email addresses, so the copies cannot sign in by email.

## 3. Service accounts

The pipeline acts as a dedicated user, so no person's account is tied to it.

1. Create one admin user in production and one in the sandbox. Name both "Advanced action flows service account".
2. Use a mailbox your team controls, and a different address for each instance.
3. Open each invitation, set a strong password and store it in your password manager.

Each service account uses one agent seat.

## 4. OAuth clients

A client that uses the client credentials grant acts as the user who created it. Zendesk ignores a `user_id` sent when you create a client. So create each client while signed in as its service account. If that user loses admin access, the client stops working.

1. Open a private browser window and sign in to production as the production service account.
2. In Admin Center, open **Apps and integrations**, **APIs**, **OAuth clients**, then choose **Add OAuth client**.
3. Enter the name "Advanced action flows pipeline" and set **Client kind** to **Confidential**.
4. Set **Scopes** to `read` and `write`. If the form asks for a redirect URL, enter any `https` URL. The pipeline does not use it.
5. Save. Copy the secret now, because Zendesk shows it in full once. Record the identifier and the secret.
6. Repeat in the sandbox as the sandbox service account. Set **Scopes** to `read` only. The sandbox pipeline only reads flows. This is least privilege, and Zendesk enforces it.
7. Close the private window.

If you use the demo, also create a client named "Advanced action flows demo presenter" in the sandbox while signed in as yourself. Leave **Scopes** empty. The `pnpm demo` commands use it to play the builder.

## 5. Connections

Connections hold the credentials for outside services. Only an admin can create them, in Admin Center under **Apps and integrations**, **Connections**. The pipeline never creates them, and an OAuth token cannot.

1. Create each connection in the sandbox before a builder uses it. Zendesk does not copy connections into a sandbox.
2. Create the same connection in production with the same name. The deploy pauses and tells you when a flow needs it.

Flow code refers to a connection by name, such as `connections.<name>.get(path)`. Names use letters, `-` and `_`, with no digits, and 3 to 64 characters. The name, type and domain cannot change later.

## 6. Permissions

Zendesk works out the permissions a flow needs from its code. An admin approves them for the whole account.

1. In the sandbox, open **Apps and integrations**, **Actions**, **Advanced action flows**, then **Permissions**. Approve what a flow needs to run its tests.
2. In production, approve the same permissions when the deploy pauses. The plan summary of the Deploy run lists them.

The pipeline cannot read or change approvals.

## 7. GitHub App

The sync, drift detection and demo reset use a GitHub App. A pull request opened with the built-in token does not start the checks. An author also cannot approve their own pull request. The app gives the pipeline its own identity.

1. Open GitHub **Settings**, **Developer settings**, **GitHub Apps**, then **New GitHub App**. For an organization, use the organization settings.
2. Name it "Advanced Action Flows Pipeline". Enter the URL of your repository as the homepage.
3. Clear **Active** under **Webhook**. The app needs no webhook.
4. Under **Repository permissions**, set **Contents**, **Pull requests** and **Issues** to **Read and write**. **Metadata** stays **Read-only**.
5. Create the app. Note the **Client ID**, then generate a private key and save the `.pem` file.
6. Choose **Install App**, then **Only select repositories**, and select your repository only.
7. Store the key and the client ID in the repository:

```bash
gh secret set PIPELINE_APP_PRIVATE_KEY < <path-to-private-key.pem>
gh variable set PIPELINE_APP_CLIENT_ID --body "<client-id>"
```

## 8. Local settings and GitHub environments

1. Copy `.env.example` to `.env` and fill in the values from steps 2 and 4. A subdomain is only the first part of the address.
2. Run `pnpm setup:github-secrets --dry-run` to see what it will do.
3. Run `pnpm setup:github-secrets`.

The command creates three environments and copies the secrets `ZENDESK_SUBDOMAIN`, `ZENDESK_OAUTH_CLIENT_IDENTIFIER` and `ZENDESK_OAUTH_CLIENT_SECRET`. You can run it again at any time.

- `sandbox` holds the sandbox pipeline client.
- `production` accepts deployments only from `main` and holds the production pipeline client.
- `zendesk-admin-approval` has a required reviewer and no secrets. The reviewer is the GitHub user who runs the command. Add the people or team who confirm the Zendesk admin work in **Settings**, **Environments**.

## 9. Repository settings and ruleset

Push your copy to `main` first. The ruleset blocks direct pushes. Run the commands from your repository folder. `gh` fills in `{owner}` and `{repo}`.

1. Allow only squash merges, use the pull request title and delete merged branches:

```bash
gh api --method PATCH repos/{owner}/{repo} --input - <<'EOF'
{
  "allow_squash_merge": true,
  "allow_merge_commit": false,
  "allow_rebase_merge": false,
  "squash_merge_commit_title": "PR_TITLE",
  "squash_merge_commit_message": "BLANK",
  "delete_branch_on_merge": true
}
EOF
```

2. Protect the default branch. The value 15368 is the ID of GitHub Actions, so only workflow runs can report the checks.

```bash
gh api --method POST repos/{owner}/{repo}/rulesets --input - <<'EOF'
{
  "name": "Protect main",
  "target": "branch",
  "enforcement": "active",
  "conditions": {
    "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] }
  },
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    {
      "type": "pull_request",
      "parameters": {
        "required_approving_review_count": 1,
        "dismiss_stale_reviews_on_push": true,
        "require_code_owner_review": true,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false,
        "allowed_merge_methods": ["squash"]
      }
    },
    {
      "type": "required_status_checks",
      "parameters": {
        "strict_required_status_checks_policy": false,
        "required_status_checks": [
          { "context": "Code quality", "integration_id": 15368 },
          { "context": "Tests present", "integration_id": 15368 },
          { "context": "Flow tests", "integration_id": 15368 },
          { "context": "Change facts", "integration_id": 15368 }
        ]
      }
    }
  ]
}
EOF
```

3. Keep the default workflow token read-only. Stop workflows from approving pull requests. Ask for approval before running workflows from outside contributors:

```bash
gh api --method PUT repos/{owner}/{repo}/actions/permissions/workflow \
  -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false
gh api --method PUT repos/{owner}/{repo}/actions/permissions/fork-pr-contributor-approval \
  -f approval_policy=all_external_contributors
```

4. Turn on secret scanning and push protection:

```bash
gh api --method PATCH repos/{owner}/{repo} --input - <<'EOF'
{
  "security_and_analysis": {
    "secret_scanning": { "status": "enabled" },
    "secret_scanning_push_protection": { "status": "enabled" }
  }
}
EOF
```

## 10. Code owners

Open `.github/CODEOWNERS` and replace the owner on each line with your teams. The last matching line wins, so keep the catch-all line first.

```text
*                              @your-org/code-owners
/flows/*/connections.json      @your-org/api-owners
/flows/*/permissions.json      @your-org/security
/flows/*/flow.test.ts          @your-org/engineers
```

Teams need an organization and write access to the repository. Check the file with `gh api repos/{owner}/{repo}/codeowners/errors`. The answer must be `{"errors":[]}`.

## 11. Your first flow

1. In the sandbox, create a flow with Zendesk AI. Test it there. Create any connection it needs first.
2. Publish the flow. Sync ignores drafts.
3. In the Actions tab, open **Sync** and choose **Run workflow**. A pull request from the app appears.
4. `Tests present` fails. An engineer adds `flows/<flow-name>/flow.test.ts` to the branch `sync/<flow-name>`.
5. Wait for the four checks. Read the Change facts comment. A code owner approves. Choose **Squash and merge**.
6. The Deploy workflow starts. When the plan summary says an admin must act, approve the permissions and create the connections in production. Then open the run, choose **Review deployments**, select `zendesk-admin-approval` and approve.
7. Confirm that the Deploy run is green and the flow is published in production.
8. Run **Drift detection** once and confirm that no issue with the label `drift` opens.

To deploy every flow on `main` again, run **Deploy** with the **Run workflow** button.
