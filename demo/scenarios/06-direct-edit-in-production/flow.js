async function workflow() {
  const ticket = await step1_fetchLatestTicket(input.ticket.id);
  const ticketTags = ticket.tags || [];

  if (ticketTags.includes('urgent')) {
    await step2_setUrgentPriority(ticket);
  } else if (ticketTags.includes('billing')) {
    await step3_setHighPriorityAndBillingTag(ticket);
  } else {
    await step4_addTriagedTag(ticket);
  }
}

async function step1_fetchLatestTicket(ticketId) {
  const ticket = await tickets.get(ticketId);
  if (!ticket) throw new Error(`Ticket #${ticketId} not found`);
  return ticket;
}

async function step2_setUrgentPriority(ticket) {
  if (ticket.priority === 'urgent') {
    console.log(`Ticket #${ticket.id} already urgent, no change needed`);
    return;
  }

  await tickets.update(ticket.id, { priority: 'urgent' });
  console.log(`Ticket #${ticket.id}: priority set to urgent`);
}

async function step3_setHighPriorityAndBillingTag(ticket) {
  const updatedTags = mergeTags(ticket.tags, 'triaged_billing');

  await tickets.update(ticket.id, {
    priority: 'urgent',
    tags: updatedTags,
  });
  console.log(`Ticket #${ticket.id}: priority set to high, tagged triaged_billing`);
}

async function step4_addTriagedTag(ticket) {
  const currentTags = ticket.tags || [];
  if (currentTags.includes('triaged')) {
    console.log(`Ticket #${ticket.id} already tagged triaged`);
    return;
  }

  await tickets.update(ticket.id, { tags: mergeTags(currentTags, 'triaged') });
  console.log(`Ticket #${ticket.id}: tagged triaged`);
}

function mergeTags(existingTags, newTag) {
  const tagSet = new Set(existingTags || []);
  tagSet.add(newTag);
  return Array.from(tagSet);
}