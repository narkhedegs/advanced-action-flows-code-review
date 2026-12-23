# Baseline: Ticket triage

Date: 23 Dec 2026

Zendesk AI built this flow in the sandbox flow builder from the prompt below. The builder named it "Set Ticket Priority from Tags" and the name was changed to "Ticket triage". This is the first prompt of a new builder conversation.

## Prompt

```text
When a ticket is created, set its priority from its tags. If it has the tag urgent, set priority to urgent. If it has the tag billing, set priority to high and add the tag triaged_billing. Otherwise add the tag triaged. Never change the status, assignee or requester, and never add a public comment.
```

## Clarifying questions and answers

None. Zendesk AI did not ask any questions.
