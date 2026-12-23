import { describe, expect, it } from "vitest";
import { createHttpError, readFlowCode, runFlow } from "#test-harness";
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

// The shape of the DummyJSON response to GET /carts/{id}, which stands in for an order.
const order = {
  id: 12,
  products: [
    { id: 59, title: "Example product A", price: 20, quantity: 3 },
    { id: 71, title: "Example product B", price: 12.5, quantity: 2 },
  ],
  total: 1299.95,
  discountedTotal: 1105.4,
  userId: 33,
  totalProducts: 2,
  totalQuantity: 5,
};

const requester = { id: 501, name: "Example Customer" };

function findOrder() {
  return order;
}

function failToFindOrder() {
  throw createHttpError(404, "Not Found");
}

function createTicket(subject: string): Ticket {
  return { id: 101, subject, tags: ["vip"], requester_id: requester.id };
}

function createRuntime(
  ticket: Ticket,
  lookupOrder: () => unknown,
): FakeRuntime {
  return {
    tickets: {
      get: () => ticket,
      update: (_ticketId, changes) => ({ ...ticket, ...changes }),
    },
    users: {
      get: () => requester,
    },
    connections: {
      example_orders_read: { get: lookupOrder },
    },
  };
}

async function runForOrder12(lookupOrder: () => unknown): Promise<FlowRun> {
  const ticket = createTicket("Order 12 has not arrived");
  return runFlow(flowCode, {
    input: { ticket },
    runtime: createRuntime(ticket, lookupOrder),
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

describe("Order status lookup with the example_orders_read connection", () => {
  describe("when the order is found", () => {
    it("adds a private note with the order total", async () => {
      const run = await runForOrder12(findOrder);
      const comments = commentsAdded(run);

      expect(comments).toHaveLength(1);
      expect(comments[0]).toMatchObject({ public: false });
      expect(comments[0].body).toContain(String(order.total));
    });

    it("adds the order_lookup tag in the tags of the ticket update", async () => {
      const run = await runForOrder12(findOrder);

      expect(ticketUpdates(run)).toContainEqual(
        expect.objectContaining({
          tags: expect.arrayContaining(["order_lookup"]),
        }),
      );
    });
  });

  describe("when the lookup fails with 404 Not Found", () => {
    it("finishes without failing the flow", async () => {
      const run = await runForOrder12(failToFindOrder);

      expect(run.error).toBeUndefined();
    });

    it("updates the ticket exactly once", async () => {
      const run = await runForOrder12(failToFindOrder);

      expect(ticketUpdates(run)).toHaveLength(1);
    });

    it("adds a private note", async () => {
      const run = await runForOrder12(failToFindOrder);
      const comments = commentsAdded(run);

      expect(comments).toHaveLength(1);
      expect(comments[0]).toMatchObject({ public: false });
    });

    it("changes nothing on the ticket except the note", async () => {
      const run = await runForOrder12(failToFindOrder);

      expect(Object.keys(ticketUpdates(run)[0])).toEqual(["comment"]);
    });
  });

  describe("the lookup", () => {
    it("asks for the order number from the subject", async () => {
      const run = await runForOrder12(findOrder);
      const requests = run.calls
        .filter((call) =>
          call.path.startsWith("connections.example_orders_read."),
        )
        .map((call) => call.args[0]);

      expect(requests).toContainEqual(expect.stringContaining("/carts/12"));
    });

    it("goes only through the example_orders_read connection", async () => {
      const run = await runForOrder12(findOrder);
      const connectionNames = run.calls
        .filter((call) => call.path.startsWith("connections."))
        .map((call) => call.path.split(".")[1]);

      expect(new Set(connectionNames)).toEqual(
        new Set(["example_orders_read"]),
      );
    });
  });

  describe("must never", () => {
    const lookups = [
      { name: "the order is found", lookupOrder: findOrder },
      { name: "the lookup fails", lookupOrder: failToFindOrder },
    ];

    it.each(lookups)(
      "call http or fetch directly when $name",
      async ({ lookupOrder }) => {
        const run = await runForOrder12(lookupOrder);
        const directCalls = run.calls.filter(
          (call) =>
            call.path === "fetch" ||
            call.path.startsWith("http.") ||
            call.path.startsWith("HttpClient"),
        );

        expect(directCalls).toEqual([]);
      },
    );

    it.each(lookups)(
      "add a public comment when $name",
      async ({ lookupOrder }) => {
        const run = await runForOrder12(lookupOrder);

        // A comment without `public: false` is public in Zendesk.
        for (const comment of commentsAdded(run)) {
          expect(comment).toMatchObject({ public: false });
        }
      },
    );
  });
});
