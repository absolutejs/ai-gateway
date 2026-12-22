import { test, mock, expect } from "bun:test";
import { EventEmitter } from "node:events";
let calls = 0;
mock.module("https", () => ({
  request(opts, cb) {
    calls++;
    return Object.assign(new EventEmitter(), {
      end(body) {
        const r = Object.assign(new EventEmitter(), {
          complete: true,
          statusCode: 200,
          headers: {
            "content-type": "application/json",
            "x-request-id": "req_test12345",
          },
        });
        cb(r);
        const req = JSON.parse(body);
        r.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              model: req.model,
              object: "list",
              usage: { prompt_tokens: 5, total_tokens: 5 },
              data: [
                {
                  index: 0,
                  object: "embedding",
                  embedding: Array(req.dimensions).fill(0.5),
                },
              ],
            }),
          ),
        );
        r.emit("end");
      },
    });
  },
}));
test("one adapter one attempt", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { createProviderBudget } =
    await import("@absolutejs/billing/provider-budget");
  const { resolveRAGEmbeddingProvider } = await import("@absolutejs/rag");
  const { createEmbeddingGateway, gatewaySchemaSql } =
    await import("@absolutejs/ai-gateway");
  const db = new PGlite();
  try {
    const auth = {
      apiKey: "synthetic",
      project: "project",
      organization: "org",
    };
    const validFrom = 0,
      expiresAt = Date.now() + 120000;
    const client = {
      query: (s, v) => db.query(s, [...v]),
      transaction: (fn) =>
        db.transaction((tx) => fn({ query: (s, v) => tx.query(s, [...v]) })),
    };
    await db.exec(gatewaySchemaSql());
    const budget = {
      scope: "synthetic",
      period: "embedding",
      maxRequests: 1,
      maxMicros: 164,
    };
    await createProviderBudget(client, "billing_spend").configure(budget);
    const { project, organization } = auth;
    const gateway = createEmbeddingGateway({
      ...auth,
      client,
      receipt: "accept-direct-https",
      dimensions: 1536,
      budgetRounding: "ceil-per-attempt",
      price: {
        project,
        organization,
        model: "text-embedding-3-small",
        currency: "USD",
        billing: "flat-embedding-input",
        approvedBy: "operator",
        termsId: "standard-usd",
        version: "embedding-fixture",
        validFrom,
        expiresAt,
        inputMicrosPerMillion: 20000,
      },
    });
    expect(gateway.maximumMicros).toBe(164);
    const grant = {
      ...budget,
      expiresAt,
      authorizationId: "approved-fixture",
      runId: "single-fixture",
    };
    const vector = await gateway
      .run(grant, ({ provider }) =>
        resolveRAGEmbeddingProvider(provider).embed({
          text: "Synthetic embedding check.",
          kind: "query",
        }),
      )
      .catch(() => null);

    expect(calls).toBe(1);
    expect(vector?.length).toBe(1536);
    const { rows } = await db.query(
      "select status,actual from billing_spend.attempts",
    );
    expect(rows.length).toBe(1);
    expect(rows[0].status).toBe("fulfilled");
    expect(Number(rows[0].actual)).toBe(1);
  } finally {
    await db.close();
  }
}, 30000);
