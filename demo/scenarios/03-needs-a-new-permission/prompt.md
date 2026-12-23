# Scenario 3: needs a new permission

Date: 23 Dec 2026

Zendesk AI changed the existing "Order status lookup" flow in the sandbox flow builder. This prompt was sent as the third message of the same builder conversation as the folder 01-fix-tag.

## Prompt

```text
Also include the requester's name in the internal note.
```

## Clarifying questions and answers

Zendesk AI asked no clarifying question. The builder showed the new permission and the AI made one closing offer:

- Request: the answer listed the permission `users:read` as required. It was already shown as approved (approved earlier in the same sandbox, permissions are account-wide), so no approval was needed this time. Answer: none.
- Offer: the AI asked whether to test or publish the flow. Answer: none in the chat. The flow was tested with the builder Test button and was not published.
- Note: unlike the first build, the AI put the requester's name in both internal notes (order found and order not found).
