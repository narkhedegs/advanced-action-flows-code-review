# Scenario 7: flow created in production

Date: 23 Dec 2026

This is a hand-written flow, not Zendesk AI output. It plays a production admin who creates a new flow directly in production, outside the pipeline. There is no prompt and no pull request.

The command `pnpm demo create-production-flow` creates the production flow "Refund helper", saves `flow.js` and `trigger.json` as its first version and publishes it.

## What the flow does

The code only sets `output.message` and does nothing else. The trigger is manual, so the flow never runs by itself.

Drift detection finds a production flow that has no folder in the repository. It opens an alert issue labelled `drift` and never changes or deletes the flow. The command `pnpm demo reset` deletes it.
