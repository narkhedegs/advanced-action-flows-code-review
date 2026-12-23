# Scenario 6: direct edit in production

Date: 23 Dec 2026

This is a hand edit, not Zendesk AI output. It plays a production admin who changes the "Ticket triage" flow directly in production, outside the pipeline. There is no prompt and no pull request.

The command `pnpm demo edit-production` saves and publishes `flow.js` as a new version of the production flow "Ticket triage". The trigger stays the same as in the folder `baseline-ticket-triage`.

## What changed

`flow.js` is the code of the folder `baseline-ticket-triage`, byte for byte, with one change in the billing branch. Tickets with the tag billing now get the priority `urgent` instead of `high`. The log message in the same step still says high, as a quick edit by hand would leave it.

Drift detection finds that the published production version no longer matches the approved flow, saves the approved code as a new version, publishes it and opens an issue labelled `drift`.
