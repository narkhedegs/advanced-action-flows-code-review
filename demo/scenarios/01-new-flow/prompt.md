# Scenario 1: new flow, Order status lookup

Date: 23 Dec 2026

Zendesk AI built this version in the sandbox flow builder from two prompts, the original request and a follow-up. The first output applied the tag with `additional_tags`, a field Zendesk ignores on a single ticket update, and the follow-up fixed it. The `flow.js` in this folder is the code after the follow-up, and `pnpm demo new-flow` saves and publishes it in the sandbox.

The builder named the flow "Detect Order Number in New Tickets" and the name was changed to "Order status lookup". The original request was the first prompt of a builder conversation. The follow-up was the first prompt of a new builder conversation on the saved flow.

## Original request

```text
When a ticket is created, look for an order number in the subject, written like Order 12. If you find one, add an internal note saying which order number was detected and add the tag order_lookup. If not, do nothing. Never add a public comment.
```

## Follow-up

```text
The tag order_lookup is not being added to the ticket. Please fix it.
```

## Clarifying questions and answers

Zendesk AI asked no clarifying question for either prompt. At the end of its answer to the follow-up it offered to run a test on a ticket with "Order #12345" in the subject, or to publish the flow. There was no answer in the chat. The flow was tested with the builder Test button on throwaway tickets.
