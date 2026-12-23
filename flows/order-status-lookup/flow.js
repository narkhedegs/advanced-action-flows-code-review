async function workflow() {
  const ticket = input.ticket;
  const orderNumber = step1_detectOrderNumberInSubject(ticket.subject);

  if (orderNumber) {
    console.log(`Ticket #${ticket.id}: detected order number ${orderNumber}`);
    await step2_addInternalNoteAndOrderTag(ticket, orderNumber);
  } else {
    console.log(`Ticket #${ticket.id}: no order number found in subject`);
  }
}

function step1_detectOrderNumberInSubject(subject) {
  const orderPattern = /\border\s*#?\s*(\d+)\b/i;
  const match = (subject || '').match(orderPattern);
  return match ? match[1] : null;
}

async function step2_addInternalNoteAndOrderTag(ticket, orderNumber) {
  const latestTicket = await tickets.get(ticket.id);
  const existingTags = latestTicket.tags || [];
  const updatedTags = existingTags.includes('order_lookup')
    ? existingTags
    : [...existingTags, 'order_lookup'];

  const updatedTicket = await tickets.update(ticket.id, {
    comment: {
      body: `Order number detected in ticket subject: ${orderNumber}`,
      public: false,
    },
    tags: updatedTags,
  });

  const savedTags = updatedTicket.tags || [];
  if (!savedTags.includes('order_lookup')) {
    throw new Error(`Tag "order_lookup" was not applied to ticket #${ticket.id}`);
  }
  console.log(`Added internal note and "order_lookup" tag to ticket #${ticket.id}`);
}