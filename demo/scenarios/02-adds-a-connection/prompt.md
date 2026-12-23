# Scenario 2: adds a connection

Date: 23 Dec 2026

Zendesk AI changed the existing "Order status lookup" flow in the sandbox flow builder. This prompt was sent as the second message of the same builder conversation as the follow-up prompt in the folder 01-new-flow. While generating, the AI read the documentation of the fake order API (DummyJSON) and made two read-only test calls to it. The builder also asked to pick a connection and `example_orders_read` was picked.

## Prompt

```text
Look up the order with the example_orders_read connection (GET /carts/{order number}) and put the order total and number of items in the internal note. If the lookup fails, add an internal note saying the order could not be found and change nothing else.
```

## Clarifying questions and answers

Zendesk AI asked no clarifying question. The builder showed one request and the AI left no open offer:

- Request: pick a connection. The builder showed a picker with the existing connection `example_orders_read` (type API key) and an "Add connection" option. The picker title named an unrelated third-party product, a wording quirk of the builder. Answer: picked `example_orders_read`. The AI then said "Using example_orders_read".
- Besides the pick, the AI read the documentation page of the fake order API (DummyJSON) first. After the pick it made two read-only lookups (one existing order and one missing order, which returned 404) to learn the response shapes.
