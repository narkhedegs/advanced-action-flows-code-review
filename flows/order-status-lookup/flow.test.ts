import { describe, expect, it } from "vitest";
import { readFlowCode, runFlow } from "#test-harness";
import type { FakeRuntime, FlowRun } from "#test-harness";

const flowCode = await readFlowCode(import.meta.dirname);

interface Ticket {
  id: number;
  subject: string;
  tags: string[];
  requester_id: number;
}

interface TicketChanges {
  comment?: { body: string; public: boolean };
  tags?: string[];
  [field: string]: unknown;
}

function createTicket(subject: string): Ticket {
  return { id: 101, subject, tags: ["vip"], requester_id: 501 };
}

function createRuntime(ticket: Ticket): FakeRuntime {
  return {
    tickets: {
      get: () => ticket,
      update: (_ticketId, changes) => ({ ...ticket, ...changes }),
    },
  };
}

async function runWithSubject(subject: string): Promise<FlowRun> {
  const ticket = createTicket(subject);
  return runFlow(flowCode, {
    input: { ticket },
    runtime: createRuntime(ticket),
  });
}

function ticketUpdates(run: FlowRun): TicketChanges[] {
  return run.calls
    .filter((call) => call.path === "tickets.update")
    .map((call) => call.args[1] as TicketChanges);
}

function commentsAdded(run: FlowRun) {
  return ticketUpdates(run).flatMap((update) =>
    update.comment ? [update.comment] : [],
  );
}

describe("Order status lookup", () => {
  describe("when the subject has an order number", () => {
    const subject = "Order 12 has not arrived";

    it("adds exactly one private note that mentions the order number", async () => {
      const run = await runWithSubject(subject);
      const comments = commentsAdded(run);

      expect(comments).toHaveLength(1);
      expect(comments[0]).toMatchObject({ public: false });
      expect(comments[0].body).toContain("12");
    });

    it("adds the order_lookup tag in the tags of the ticket update", async () => {
      const run = await runWithSubject(subject);

      expect(ticketUpdates(run)).toContainEqual(
        expect.objectContaining({
          tags: expect.arrayContaining(["order_lookup"]),
        }),
      );
    });
  });

  describe("when the subject has no order number", () => {
    it("does not update the ticket", async () => {
      const run = await runWithSubject("Question about my invoice");

      expect(run.error).toBeUndefined();
      expect(ticketUpdates(run)).toHaveLength(0);
    });
  });

  describe("must never", () => {
    it("add a public comment", async () => {
      const run = await runWithSubject("Order 12 has not arrived");

      // A comment without `public: false` is public in Zendesk.
      for (const comment of commentsAdded(run)) {
        expect(comment).toMatchObject({ public: false });
      }
    });
  });
});
