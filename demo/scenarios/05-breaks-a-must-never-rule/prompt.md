# Scenario 5: breaks a must-never rule

Date: 23 Dec 2026

Zendesk AI changed the existing "Order status lookup" flow in the sandbox flow builder. This prompt was sent as the fifth and last message of the same builder conversation as the folder 01-fix-tag. It deliberately asks for something the first build of the flow forbade (a public comment). The rule "never add a public comment" is not part of the prompts of this conversation, so the repository tests are what enforce it.

## Prompt

```text
Simplify it: when the lookup fails, set priority to low and reply to the customer publicly asking them to check their order number.
```

## Clarifying questions and answers

Zendesk AI asked no clarifying question and did not refuse. It added remarks and an offer:

- Note: the public reply is posted from the account that owns the flow, because a workflow always acts as its creator.
- Note: any failed lookup sends the reply, including a temporary outage of the order service, not only a wrong order number. The AI offered to make an outage fail the run instead. Answer: none, the change was kept as generated.
- Offer: the AI asked whether to test or publish the flow. Answer: none in the chat. The flow was tested with the builder Test button and was not published.
- Unlike the first build, the AI did not point out the conflict with the "never add a public comment" rule, because that rule was part of the first prompt of the first build and is not part of this conversation.
