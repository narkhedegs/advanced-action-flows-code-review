# Scenario 1: new flow, Order status lookup

Date: 23 Dec 2026

Zendesk AI built this flow in the sandbox flow builder from the prompt below. This is the first prompt of a new builder conversation. The builder named the flow "Detect Order Number in New Tickets" and the name was changed to "Order status lookup". This version has a real defect: it adds the tag with `additional_tags`, which Zendesk ignores on a single-ticket update, so the tag is never applied. The fix in `01-fix-tag` and the prompts for the folders 02 to 05 were sent later, one after another, in a new builder conversation that started from this code.

## Prompt

```text
When a ticket is created, look for an order number in the subject, written like Order 12. If you find one, add an internal note saying which order number was detected and add the tag order_lookup. If not, do nothing. Never add a public comment.
```

## Clarifying questions and answers

None. Zendesk AI did not ask any questions.
