import { afterAll, beforeAll, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";
import {
  reviewSpendRun,
  spendCall,
  type SpendPermit,
} from "@absolutejs/billing/spend";
import { streamWithAIContext } from "@absolutejs/ai";
import {
  buildGateway,
  gatewaySchemaSql,
  model,
  type GatewayOptions,
} from "../src/core";

let client: GatewayOptions["client"];
let close: () => Promise<void>;
beforeAll(async () => {
  const url = process.env.GATEWAY_TEST_DB;
  if (url) {
    const db = postgres(url, { max: 6, prepare: false });
    const query =
      (sql: typeof db | postgres.TransactionSql): typeof client.query =>
      async (s, v) => ({ rows: [...(await sql.unsafe(s, v as string[]))] });
    client = {
      query: query(db),
      transaction: async <T>(
        fn: Parameters<typeof client.transaction<T>>[0],
      ) => {
        let result!: T;
        await db.begin(async (sql) => {
          result = await fn({ query: query(sql) });
        });
        return result;
      },
    };
    await db.unsafe(gatewaySchemaSql());
    close = async () => db.end();
  } else {
    const db = new PGlite();
    client = {
      query: (s, v) => db.query(s, [...v]),
      transaction: (fn) =>
        db.transaction((tx) => fn({ query: (s, v) => tx.query(s, [...v]) })),
    };
    await db.exec(gatewaySchemaSql());
    close = () => db.close();
  }
  await createProviderBudget(client, "billing_spend").configure({
    scope: "t",
    period: "p",
    maxMicros: 100000000,
    maxRequests: 500,
  });
}, 30000);
afterAll(async () => close());
const grant = () => ({
  runId: crypto.randomUUID(),
  authorizationId: crypto.randomUUID(),
  scope: "t",
  period: "p",
  maxRequests: 3,
  maxMicros: 900000,
  expiresAt: Date.now() + 120000,
  maxOutputTokens: 100,
});
const options = (): GatewayOptions => ({
  client,
  project: "proj_test",
  organization: "org-test",
  apiKey: "secret",
  storage: "accept-openai-retention",
  zeroDataRetention: false,
  budgetRounding: "ceil-per-attempt",
  price: {
    organization: "org-test",
    project: "proj_test",
    version: "v1",
    approvedBy: "ops",
    termsId: "terms",
    validFrom: 1,
    expiresAt: 4102444800000,
    model,
    currency: "USD",
    tier: "default",
    billing: "flat-text-only",
    inputMicrosPerMillion: 750000,
    cachedMicrosPerMillion: 75000,
    outputMicrosPerMillion: 4500000,
  },
});
function fixture(o = options()) {
  const responses = new Map<string, any>();
  const f = { posts: 0, gets: 0, lost: false, bad: (r: any) => r };
  const gateway = buildGateway(o, async (path, headers, body) => {
    expect(headers.Authorization).toBe("Bearer secret");
    if (body) {
      f.posts++;
      if (f.lost) throw Error("secret");
      const id = "resp_" + crypto.randomUUID();
      const req = JSON.parse(body);
      expect(req.model).toBe(model);
      expect(req.tools).toEqual([]);
      expect(req.store).toBe(true);
      responses.set("/v1/responses/" + id, {
        ...req,
        id,
        object: "response",
        error: null,
        previous_response_id: null,
        status: "completed",
        usage: {
          input_tokens: 11,
          input_tokens_details: { cached_tokens: 1 },
          output_tokens: 2,
          output_tokens_details: { reasoning_tokens: 1 },
          total_tokens: 13,
        },
        output: [
          {
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: "verified" }],
          },
        ],
      });
      return { id, output: "untrusted", usage: { total_tokens: 0 } };
    }
    f.gets++;
    return f.bad(structuredClone(responses.get(path)));
  });
  return { gateway, f };
}
const input = { input: "private message", maxOutputTokens: 32 };
test("exact price, cached input, reasoning and verified output", async () => {
  const { gateway, f } = fixture();
  const g = grant();
  expect(gateway.maximumMicros(32)).toBe(300144);
  expect(await gateway.run(g, (a) => a.generate(input))).toBe("verified");
  const rows = await client.query(
    "SELECT g.usage_receipt,a.actual,a.status FROM billing_spend.attempts a JOIN billing_spend.gateway_calls g ON a.id=g.attempt_id WHERE run_id=$1",
    [g.runId],
  );
  expect(rows.rows[0]?.usage_receipt).toMatchObject({
    trillionthsUSD: "16575000",
    budgetMicros: 17,
  });
  expect(Number(rows.rows[0]?.actual)).toBe(17);
  expect(rows.rows[0]?.status).toBe("fulfilled");
  await expect(gateway.run(g, (a) => a.generate(input))).rejects.toThrow();
  expect(f.posts).toBe(1);
});
test("AI stream dispatch reserves once", async () => {
  const { gateway, f } = fixture();
  await gateway.run(grant(), async (api) => {
    const chunks = await Array.fromAsync(
      streamWithAIContext(
        api.provider,
        { model, messages: [{ role: "user", content: "hey" }], maxTokens: 32 },
        false,
      ),
    );
    expect(chunks).toEqual([
      { type: "text", content: "verified" },
      { type: "done" },
    ]);
  });
  expect(f.posts).toBe(1);
});
test("concurrent admission cannot exceed one maximum", async () => {
  const { gateway, f } = fixture();
  await gateway.run({ ...grant(), maxMicros: 300144 }, async (a) => {
    const results = await Promise.allSettled([
      a.generate(input),
      a.generate(input),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
  expect(f.posts).toBe(1);
});
test("unknown outcomes fence the run, forbid retry and keep the maximum", async () => {
  const { gateway, f } = fixture();
  f.lost = true;
  const g = grant();
  await expect(
    gateway.run(g, async (a) => {
      await expect(a.generate(input)).rejects.toThrow("review");
      await a.generate(input);
    }),
  ).rejects.toThrow("review");
  expect(f.posts).toBe(1);
  const r = (
    await client.query(
      "SELECT status,permit FROM billing_spend.attempts WHERE run_id=$1",
      [g.runId],
    )
  ).rows[0]!;
  expect(r.status).toBe("unknown");
  expect((r.permit as SpendPermit).maximumMicros).toBe(300144);
  await expect(gateway.recover(r.permit as SpendPermit)).rejects.toThrow(
    "review",
  );
});
test("fresh lookup after lost GET supports audited review without another POST", async () => {
  const { gateway, f } = fixture();
  const g = grant();
  f.bad = () => {
    throw Error("secret");
  };
  await expect(gateway.run(g, (a) => a.generate(input))).rejects.toThrow(
    "review",
  );
  const permit = (
    await client.query(
      "SELECT permit FROM billing_spend.attempts WHERE run_id=$1",
      [g.runId],
    )
  ).rows[0]!.permit as SpendPermit;
  f.bad = (r) => r;
  await expect(
    gateway.recover({ ...permit, scope: "wrong" }),
  ).rejects.toThrow();
  const evidence = await gateway.recover(permit);
  await reviewSpendRun(
    client,
    g.runId,
    { actor: "ops", reason: "fenced", evidence: "audit" },
    [evidence],
  );
  expect(f.posts).toBe(1);
  await expect(gateway.run(g, (a) => a.generate(input))).rejects.toThrow();
});
test("reject alternative routes, missing settings, bad terms and invalid allowances before dispatch", async () => {
  const { gateway, f } = fixture();
  for (const fields of [
    { project: "other" },
    { zeroDataRetention: true },
    { storage: null },
    { budgetRounding: null },
    { apiKey: "x\ny" },
  ])
    expect(() =>
      fixture({ ...options(), ...fields } as GatewayOptions),
    ).toThrow();
  for (const fields of [
    { inputMicrosPerMillion: -1 },
    { currency: "GBP" },
    { model: "other" },
    { tier: "auto" },
    { billing: "stepped" },
  ])
    expect(() =>
      fixture({
        ...options(),
        price: { ...options().price, ...fields },
      } as GatewayOptions),
    ).toThrow();
  await expect(
    gateway.run({ ...grant(), expiresAt: Date.now() }, (a) =>
      a.generate(input),
    ),
  ).rejects.toThrow();
  await expect(
    gateway.run({ ...grant(), maxMicros: 300143 }, (a) => a.generate(input)),
  ).rejects.toThrow();
  await expect(
    gateway.run(grant(), (a) => a.generate({ ...input, maxOutputTokens: 101 })),
  ).rejects.toThrow();
  await expect(
    gateway.run(grant(), () =>
      spendCall({ kind: "voice", route: "other", input: {} }, async () => true),
    ),
  ).rejects.toThrow();
  expect(f.posts).toBe(0);
});
test("mismatched usage and response identity never deliver text", async () => {
  for (const mutate of [
    (r: any) => (r.metadata.binding = "bad"),
    (r: any) => (r.model = "alias"),
    (r: any) => (r.id = "resp_other"),
    (r: any) => (r.status = "incomplete"),
    (r: any) => (r.usage.total_tokens = 0),
    (r: any) => (r.service_tier = "priority"),
    (r: any) => (r.usage.input_tokens_details.cached_tokens = 12),
    (r: any) => (r.tools = [{}]),
  ]) {
    const { gateway, f } = fixture();
    f.bad = (r) => {
      mutate(r);
      return r;
    };
    await expect(
      gateway.run(grant(), (a) => a.generate(input)),
    ).rejects.toThrow("review");
    expect(f.posts).toBe(1);
  }
});
test("a persisted price version cannot be redefined", async () => {
  const o = options();
  o.price.inputMicrosPerMillion++;
  const { gateway, f } = fixture(o);
  await expect(
    gateway.run(grant(), (a) => a.generate(input)),
  ).rejects.toThrow();
  expect(f.posts).toBe(0);
});
test("a verified output limit charges the confirmed amount and withholds partial output", async () => {
  const { gateway, f } = fixture();
  f.bad = (r) => ({
    ...r,
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
    output: [],
  });
  const g = grant();
  await expect(gateway.run(g, (a) => a.generate(input))).rejects.toThrow(
    "charged",
  );
  const result = await client.query(
    "SELECT status, actual FROM billing_spend.attempts WHERE run_id=$1",
    [g.runId],
  );
  expect(result.rows[0]?.status).toBe("fulfilled");
  expect(Number(result.rows[0]?.actual)).toBe(17);
});
test("two workers cannot spend the same authorization", async () => {
  const { gateway, f } = fixture();
  const g = grant();
  const results = await Promise.allSettled(
    [g, { ...grant(), authorizationId: g.authorizationId }].map((grant) =>
      gateway.run(grant, (a) => a.generate(input)),
    ),
  );
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(f.posts).toBe(1);
});
test("an overrun is recorded even when text is withheld", async () => {
  const o = options();
  o.price = { ...o.price, version: "overrun" };
  const { gateway, f } = fixture(o);
  f.bad = (r) => {
    r.usage.input_tokens = 500000;
    r.usage.total_tokens = 500002;
    return r;
  };
  const g = grant();
  await expect(gateway.run(g, (a) => a.generate(input))).rejects.toThrow(
    "review",
  );
  const actual = (
    await client.query(
      "SELECT actual FROM billing_spend.attempts WHERE run_id=$1",
      [g.runId],
    )
  ).rows[0]?.actual;
  expect(Number(actual)).toBeGreaterThan(gateway.maximumMicros(32));
});
