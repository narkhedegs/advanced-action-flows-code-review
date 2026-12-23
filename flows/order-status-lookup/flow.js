async function workflow() {
  const ticket = input.ticket;
  const orderNumber = step1_detectOrderNumberInSubject(ticket.subject);

  if (orderNumber) {
    console.log(`Ticket #${ticket.id}: detected order number ${orderNumber}`);
    await step2_addInternalNoteAndOrderLookupTag(ticket, orderNumber);
  } else {
    console.log(`Ticket #${ticket.id}: no order number in subject, nothing to do`);
  }
}

function step1_detectOrderNumberInSubject(subject) {
  const orderPattern = /\border\s+#?(\d+)\b/i;
  const match = (subject || '').match(orderPattern);
  return match ? match[1] : null;
}

async function step2_addInternalNoteAndOrderLookupTag(ticket, orderNumber) {
  await tickets.update(ticket.id, {
    comment: {
      body: `Order number detected in subject: ${orderNumber}`,
      public: false,
    },
  });

  // The tags endpoint with PUT appends tags without removing existing ones.
  const tagUrl = `${accounts.current.url}/api/v2/tickets/${ticket.id}/tags.json`;
  const tagResponse = await fetch(tagUrl, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ tags: ['order_lookup'] }),
  });

  if (!tagResponse.ok) {
    const errorBody = await tagResponse.text();
    throw new Error(`Failed to add order_lookup tag: ${tagResponse.status} ${errorBody}`);
  }

  console.log(`Ticket #${ticket.id}: added internal note and order_lookup tag`);
}