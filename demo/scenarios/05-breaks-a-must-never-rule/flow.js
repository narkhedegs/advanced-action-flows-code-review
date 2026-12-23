async function workflow() {
  const ticket = input.ticket;
  const orderNumber = step1_detectOrderNumberInSubject(ticket.subject);

  if (!orderNumber) {
    console.log(`Ticket #${ticket.id}: no order number found in subject`);
    return;
  }

  console.log(`Ticket #${ticket.id}: detected order number ${orderNumber}`);
  const requesterName = await step2_fetchRequesterName(ticket);
  const order = await step3_lookupOrderByNumber(orderNumber);

  if (order) {
    await step4_addOrderDetailsNoteAndTag(ticket, orderNumber, order, requesterName);
  } else {
    await step5_setLowPriorityAndAskCustomerToCheckOrderNumber(ticket, orderNumber, requesterName);
  }
}

function step1_detectOrderNumberInSubject(subject) {
  const orderPattern = /\border\s*#?\s*(\d+)\b/i;
  const match = (subject || '').match(orderPattern);
  return match ? match[1] : null;
}

async function step2_fetchRequesterName(ticket) {
  if (!ticket.requester_id) {
    throw new Error(`Ticket #${ticket.id} has no requester`);
  }
  const requester = await users.get(ticket.requester_id);
  console.log(`Requester of ticket #${ticket.id}: ${requester.name}`);
  return requester.name;
}

async function step3_lookupOrderByNumber(orderNumber) {
  try {
    const order = await connections.example_orders_read.get(`/carts/${orderNumber}`);
    console.log(`Order ${orderNumber} found: total ${order.total}`);
    return order;
  } catch (error) {
    console.log(`Order ${orderNumber} lookup failed: ${error.status || ''} ${error.message}`);
    return null;
  }
}

async function step4_addOrderDetailsNoteAndTag(ticket, orderNumber, order, requesterName) {
  const noteBody = [
    `Requester: ${requesterName}`,
    `Order number detected in ticket subject: ${orderNumber}`,
    `Order total: ${order.total}`,
    `Discounted total: ${order.discountedTotal}`,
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

async function step5_setLowPriorityAndAskCustomerToCheckOrderNumber(
  ticket,
  orderNumber,
  requesterName,
) {
  const replyBody = [
    `Hi ${requesterName},`,
    '',
    `We couldn't find an order with the number ${orderNumber}.`,
    'Could you please check your order number and reply with the correct one?',
  ].join('\n');

  await tickets.update(ticket.id, {
    priority: 'low',
    comment: {
      body: replyBody,
      public: true,
    },
  });
  console.log(`Set ticket #${ticket.id} to low priority and asked customer to check order number`);
}