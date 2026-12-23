# Scenario 1, fix: the tag is not added

Date: 23 Dec 2026

Zendesk AI changed the existing "Order status lookup" flow in the sandbox flow builder. The flow was first saved through the API with the code from the folder 01-new-flow. That code sends the tag with `additional_tags`, a field Zendesk ignores on a single ticket update, so the tag was never added. This prompt is the first message of a new builder conversation on that flow. Prompts for the folders 02 to 05 were sent one after another in the same conversation.

## Prompt

```text
The tag order_lookup is not being added to the ticket. Please fix it.
```

## Clarifying questions and answers

Zendesk AI asked no clarifying question. At the end of its answer it made one offer:

- Offer: it asked whether to run a test on a ticket with "Order #12345" in the subject, or to publish the flow. Answer: none in the chat. The flow was tested with the builder Test button on throwaway tickets and was not published.
