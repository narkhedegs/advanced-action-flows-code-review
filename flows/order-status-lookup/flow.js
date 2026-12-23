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
  // additional_tags appends the tag without replacing the ticket's existing tags.
  await tickets.update(ticket.id, {
    comment: {
      body: `Order number detected in subject: ${orderNumber}`,
      public: false,
    },
    additional_tags: ['order_lookup'],
  });
}