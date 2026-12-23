async function workflow() {
  const ticket = input.ticket;
  const orderNumber = step1_detectOrderNumberInSubject(ticket.subject);

  if (!orderNumber) {
    console.log(`Ticket #${ticket.id}: no order number found in subject`);
    return;
  }

  console.log(`Ticket #${ticket.id}: detected order number ${orderNumber}`);
  const order = await step2_lookupOrderByNumber(orderNumber);

  if (order) {
    await step3_addOrderDetailsNoteAndTag(ticket, orderNumber, order);
  } else {
    await step4_addOrderNotFoundNote(ticket, orderNumber);
  }
}

function step1_detectOrderNumberInSubject(subject) {
  const orderPattern = /\border\s*#?\s*(\d+)\b/i;
  const match = (subject || '').match(orderPattern);
  return match ? match[1] : null;
}

async function step2_lookupOrderByNumber(orderNumber) {
  try {
    const order = await connections.example_orders_read.get(`/carts/${orderNumber}`);
    console.log(`Order ${orderNumber} found: total ${order.total}`);
    return order;
  } catch (error) {
    console.log(`Order ${orderNumber} lookup failed: ${error.status || ''} ${error.message}`);
    return null;
  }
}

async function step3_addOrderDetailsNoteAndTag(ticket, orderNumber, order) {
  const noteBody = [
    `Order number detected in ticket subject: ${orderNumber}`,
    `Order total: ${order.total}`,
    `Number of items: ${order.totalQuantity} (${order.totalProducts} distinct products)`,
  ].join('\n');

  const latestTicket = await tickets.get(ticket.id);
  const existingTags = latestTicket.tags || [];
  const updatedTags = existingTags.includes('order_lookup')
    ? existingTags
    : [...existingTags, 'order_lookup'];

  const updatedTicket = await tickets.update(ticket.id, {
    comment: {
      body: noteBody,
      public: false,
    },
    tags: updatedTags,
  });

  const savedTags = updatedTicket.tags || [];
  if (!savedTags.includes('order_lookup')) {
    throw new Error(`Tag "order_lookup" was not applied to ticket #${ticket.id}`);
  }
  console.log(`Added order details note and "order_lookup" tag to ticket #${ticket.id}`);
}

async function step4_addOrderNotFoundNote(ticket, orderNumber) {
  await tickets.update(ticket.id, {
    comment: {
      body: `Order ${orderNumber} could not be found.`,
      public: false,
    },
  });
  console.log(`Added "order not found" note to ticket #${ticket.id}`);
}