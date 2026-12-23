async function workflow() {
  const ticket = input.ticket;
  const orderNumber = step1_detectOrderNumberInSubject(ticket.subject);

  if (orderNumber) {
    console.log(`Ticket #${ticket.id}: detected order number ${orderNumber}`);
    const order = await step2_lookUpOrderInOrdersApi(orderNumber);

    if (order) {
      console.log(`Order ${orderNumber} found: total ${order.total}`);
      await step3_addOrderDetailsNoteAndOrderLookupTag(ticket, orderNumber, order);
    } else {
      console.log(`Order ${orderNumber} could not be found`);
      await step4_addOrderNotFoundNote(ticket, orderNumber);
    }
  } else {
    console.log(`Ticket #${ticket.id}: no order number found in subject`);
  }
}

function step1_detectOrderNumberInSubject(subject) {
  const orderPattern = /\border\s*#?\s*(\d+)\b/i;
  const match = (subject || '').match(orderPattern);
  return match ? match[1] : null;
}

async function step2_lookUpOrderInOrdersApi(orderNumber) {
  // Any lookup failure (not found, network, bad response) is treated as "order not found".
  try {
    const cart = await connections.example_orders_read.get(
      `/carts/${encodeURIComponent(orderNumber)}`
    );
    if (!cart || typeof cart.total !== 'number') return null;

    return {
      total: cart.total,
      itemCount: cart.totalQuantity,
      productCount: cart.totalProducts,
    };
  } catch (error) {
    console.log(`Order lookup failed: ${error.status || ''} ${error.message}`);
    return null;
  }
}

async function step3_addOrderDetailsNoteAndOrderLookupTag(ticket, orderNumber, order) {
  const currentTicket = await tickets.get(ticket.id);
  const existingTags = currentTicket.tags || [];
  const updatedTags = existingTags.includes('order_lookup')
    ? existingTags
    : [...existingTags, 'order_lookup'];

  await tickets.update(ticket.id, {
    comment: {
      body: [
        `Order number detected in subject: ${orderNumber}`,
        `Order total: ${order.total.toFixed(2)}`,
        `Number of items: ${order.itemCount} (${order.productCount} distinct products)`,
      ].join('\n'),
      public: false,
    },
    tags: updatedTags,
  });
}

async function step4_addOrderNotFoundNote(ticket, orderNumber) {
  await tickets.update(ticket.id, {
    comment: {
      body: `Order number ${orderNumber} was detected in the subject, but the order could not be found.`,
      public: false,
    },
  });
}