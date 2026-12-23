import { describe, expect, it } from "vitest";
import { readFlowCode, runFlow } from "#test-harness";
import type { FakeRuntime, FlowRun } from "#test-harness";

const flowCode = await readFlowCode(import.meta.dirname);

interface Ticket {
  id: number;
  subject: string;
  status: string;
  priority: string;
  tags: string[];
  requester_id: number;
  assignee_id: number;
}

interface TicketChanges {
  comment?: { body: string; public: boolean };
  tags?: string[];
  [field: string]: unknown;
}

function createTicket(tags: string[]): Ticket {
  return {
    id: 101,
    subject: "Question about my account",
    status: "open",
    priority: "normal",
    tags,
    requester_id: 501,
    assignee_id: 301,
  };
}

function createRuntime(ticket: Ticket): FakeRuntime {
  return {
    tickets: {
      get: () => ticket,
      update: (_ticketId, changes) => ({ ...ticket, ...changes }),
    },
  };
}

async function runTriage(tags: string[]) {
  const ticket = createTicket(tags);
  const run = await runFlow(flowCode, {
    input: { ticket },
    runtime: createRuntime(ticket),
  });
  return { ticket, run };
}

// Everything the flow asked to change on the ticket, merged into one object.
function changesMade(run: FlowRun): TicketChanges {
  const updates = run.calls
    .filter((call) => call.path === "tickets.update")
    .map((call) => call.args[1] as TicketChanges);
  return Object.assign({}, ...updates);
}

describe("Ticket triage", () => {
  it("sets the priority to urgent when the ticket has the tag urgent", async () => {
    const { run } = await runTriage(["urgent"]);

    expect(changesMade(run).priority).toBe("urgent");
  });

  it("sets the priority to high when the ticket has the tag billing", async () => {
    const { run } = await runTriage(["billing"]);

    expect(changesMade(run).priority).toBe("high");
  });

  it("adds triaged_billing to a billing ticket and keeps its existing tags", async () => {
    const { run } = await runTriage(["billing", "vip"]);

    expect(changesMade(run).tags).toEqual(
      expect.arrayContaining(["billing", "vip", "triaged_billing"]),
    );
  });

  it("adds triaged to a ticket with neither tag and keeps its existing tags", async () => {
    const { run } = await runTriage(["vip"]);

    expect(changesMade(run).tags).toEqual(
      expect.arrayContaining(["vip", "triaged"]),
    );
  });
});

describe("Ticket triage must never", () => {
  const tickets = [
    { name: "an urgent ticket", tags: ["urgent"] },
    { name: "a billing ticket", tags: ["billing"] },
    { name: "any other ticket", tags: ["vip"] },
  ];

  it.each(tickets)(
    "change the status, assignee or requester of $name",
    async ({ tags }) => {
      const { ticket, run } = await runTriage(tags);
      const changes = changesMade(run);

      expect(changes.status ?? ticket.status).toBe(ticket.status);
      expect(changes.assignee_id ?? ticket.assignee_id).toBe(
        ticket.assignee_id,
      );
      expect(changes.requester_id ?? ticket.requester_id).toBe(
        ticket.requester_id,
      );
    },
  );

  it.each(tickets)("add a comment to $name", async ({ tags }) => {
    const { run } = await runTriage(tags);

    expect(changesMade(run).comment).toBeUndefined();
  });
});
