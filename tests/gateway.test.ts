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
  await createProviderBudget(client, "billing_spend").configure({
    scope: "embeddings",
    period: "p",
    maxRequests: 500,
    maxMicros: 100000000,
  });
  await createProviderBudget(client, "billing_spend").configure({
    scope: "rank",
    period: "p",
    maxRequests: 500,
    maxMicros: 100000000,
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
  const send: import("../src/transport").Transport = async (
    path,
    headers,
    body,
  ) => {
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
  };
  return { gateway: buildGateway(o, send), f, send };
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

import { buildEmbeddingGateway, type EmbeddingOptions } from "../src/embedding";
const embeddingGrant = () => ({ ...grant(), scope: "embeddings" });
const embeddingOptions = (large = false): EmbeddingOptions => {
  const { client, project, organization, apiKey, budgetRounding, price } =
    options();
  const { approvedBy, termsId, currency, expiresAt, validFrom } = price;
  return {
    client,
    project,
    organization,
    apiKey,
    budgetRounding,
    receipt: "accept-direct-https",
    dimensions: 2,
    price: {
      project,
      organization,
      approvedBy,
      termsId,
      currency,
      expiresAt,
      validFrom,
      version: large ? "large" : "small",
      model: large ? "text-embedding-3-large" : "text-embedding-3-small",
      billing: "flat-embedding-input",
      inputMicrosPerMillion: large ? 130000 : 20000,
    },
  };
};
function embeddingFixture(o = embeddingOptions()) {
  const f = { posts: 0, alter: (x: any) => x };
  const gateway = buildEmbeddingGateway(o, async (path, h, body) => {
    f.posts++;
    expect(path).toBe("/v1/embeddings");
    expect(h["X-Client-Request-Id"]).toBeTruthy();
    expect(JSON.parse(body!)).toEqual({
      model: o.price.model,
      input: "hello",
      dimensions: 2,
      encoding_format: "float",
    });
    return f.alter({
      requestId: "req_" + crypto.randomUUID(),
      payload: {
        model: o.price.model,
        object: "list",
        usage: { prompt_tokens: 51, total_tokens: 51 },
        data: [{ object: "embedding", index: 0, embedding: [0.6, 0.8] }],
      },
    });
  });
  return { gateway, f };
}
const embeddingRows = async (runId: string) =>
  (
    await client.query(
      "SELECT a.actual,a.status,a.permit,g.usage_receipt FROM billing_spend.attempts a LEFT JOIN billing_spend.gateway_embeddings g ON g.attempt_id=a.id WHERE a.run_id=$1",
      [runId],
    )
  ).rows;
test("single dispatch and exact receipt for both embedding models", async () => {
  for (const large of [false, true]) {
    const { gateway, f } = embeddingFixture(embeddingOptions(large));
    expect(gateway.maximumMicros).toBe(large ? 1065 : 164);
    const g = { ...embeddingGrant(), maxRequests: 1 };
    const attempt = () =>
      gateway.run(g, ({ embed }) => embed({ text: "hello" }));
    const results = await Promise.allSettled([attempt(), attempt()]);
    expect(
      results.filter((x) => x.status === "fulfilled").map((x) => x.value),
    ).toEqual([[0.6, 0.8]]);
    expect(f.posts).toBe(1);
    const [row] = await embeddingRows(g.runId);
    expect(Number(row?.actual)).toBe(large ? 7 : 2);
    expect(row?.usage_receipt).toMatchObject({
      trillionthsUSD: large ? "6630000" : "1020000",
      dimensions: 2,
    });
    expect(JSON.stringify(row)).not.toContain("hello");
  }
});
test("reject invalid configuration, underfunded or mismatched requests before sending", async () => {
  const o = embeddingOptions();
  for (const override of [
    { dimensions: 0 },
    { dimensions: 1537 },
    { receipt: undefined },
    { price: { ...o.price, project: "other" } },
  ])
    expect(() =>
      embeddingFixture({ ...o, ...override } as EmbeddingOptions),
    ).toThrow();
  const { gateway, f } = embeddingFixture();
  await expect(
    gateway.run({ ...embeddingGrant(), maxMicros: 163 }, ({ embed }) =>
      embed({ text: "hello" }),
    ),
  ).rejects.toThrow();
  await expect(
    gateway.run(embeddingGrant(), ({ embed }) =>
      embed({ text: "hello", model: "other" }),
    ),
  ).rejects.toThrow();
  await expect(
    gateway.run(embeddingGrant(), () =>
      spendCall(
        { kind: "embedding", route: o.price.model, input: { text: "hello" } },
        async () => {
          f.posts++;
        },
      ),
    ),
  ).rejects.toThrow();
  expect(f.posts).toBe(0);
});
test("lost, conflicting and malformed replies fence the run and withhold vectors", async () => {
  for (const edit of [
    (x: any) => {
      throw Error("secret");
    },
    (x: any) => delete x.requestId,
    (x: any) => (x.payload.model = "other"),
    (x: any) => x.payload.usage.total_tokens++,
    (x: any) => (x.payload.data[0].embedding = [NaN, 0]),
    (x: any) => (x.payload.data[0].embedding = [1]),
    (x: any) => x.payload.data.push(x.payload.data[0]),
  ]) {
    const { gateway, f } = embeddingFixture();
    f.alter = (x) => {
      edit(x);
      return x;
    };
    const g = embeddingGrant();
    await expect(
      gateway.run(g, async ({ embed }) => {
        try {
          await embed({ text: "hello" });
        } catch {}
        return embed({ text: "hello" });
      }),
    ).rejects.toThrow();
    expect(f.posts).toBe(1);
    const [row] = await embeddingRows(g.runId);
    expect(row?.status).toBe("unknown");
    await expect(gateway.recover(row?.permit as SpendPermit)).rejects.toThrow();
  }
});
test("recover after receipt commit but lost acknowledgement, refuse altered evidence and never replay", async () => {
  const o = embeddingOptions();
  o.client = {
    ...client,
    async query(s, v) {
      const result = await client.query(s, v);
      if (s.includes("UPDATE billing_spend.gateway_embeddings")) throw Error();
      return result;
    },
  };
  const { gateway, f } = embeddingFixture(o);
  const g = embeddingGrant();
  await expect(
    gateway.run(g, ({ embed }) => embed({ text: "hello" })),
  ).rejects.toThrow();
  const [row] = await embeddingRows(g.runId);
  const fresh = embeddingFixture();
  const permit = row?.permit as SpendPermit;
  expect((await fresh.gateway.recover(permit)).actualMicros).toBe(2);
  await client.query(
    "UPDATE billing_spend.gateway_embeddings SET usage_receipt='{}' WHERE attempt_id=$1",
    [permit.id],
  );
  await expect(fresh.gateway.recover(permit)).rejects.toThrow();
  expect(f.posts + fresh.f.posts).toBe(1);
});
test("duplicate provider ids cannot pay for a second vector", async () => {
  const { gateway, f } = embeddingFixture();
  f.alter = (x) => ({ ...x, requestId: "req_duplicate" });
  const attempt = () =>
    gateway.run(embeddingGrant(), ({ embed }) => embed({ text: "hello" }));
  await attempt();
  await expect(attempt()).rejects.toThrow();
  expect(f.posts).toBe(2);
});
test("overrun withholds the vector and records the actual cost", async () => {
  const { gateway, f } = embeddingFixture();
  f.alter = (x) => {
    x.payload.usage = { prompt_tokens: 9000, total_tokens: 9000 };
    return x;
  };
  const g = embeddingGrant();
  await expect(
    gateway.run(g, ({ embed }) => embed({ text: "hello" })),
  ).rejects.toThrow();
  expect(Number((await embeddingRows(g.runId))[0]?.actual)).toBe(180);
});
import { buildRerankGateway, type RerankOptions } from "../src/rerank";
const rerankOptions = (): RerankOptions => {
  const { project, organization, apiKey, budgetRounding, price } = options();
  const { approvedBy, termsId, currency, expiresAt, validFrom } = price;
  return {
    project,
    organization,
    apiKey,
    budgetRounding,
    client,
    maxCandidates: 1000,
    receipt: "accept-direct-https",
    price: {
      project,
      organization,
      approvedBy,
      termsId,
      currency,
      expiresAt,
      validFrom,
      model: "rerank-2",
      billing: "flat-voyage-rerank",
      version: "voyage",
      inputMicrosPerMillion: 50000,
    },
  };
};
const rankingInput = () => ({
  query: "private query",
  results: ["one", "two"].map((chunkText) => ({
    chunkId: "private-" + chunkText,
    chunkText,
    score: 0,
  })),
  topK: 1,
});
const rankingGrant = () => ({
  ...grant(),
  scope: "rank",
  maxMicros: 1600,
  maxRequests: 1,
});
function rankFixture(o = rerankOptions()) {
  const f = { calls: 0, edit: (r: any) => r };
  const gateway = buildRerankGateway(o, async (path, headers, body) => {
    f.calls++;
    expect(path).toBe("/v1/rerank");
    expect(headers).toEqual({ Authorization: "Bearer secret" });
    expect(JSON.parse(body!)).toEqual({
      model: "rerank-2",
      query: "private query",
      documents: ["one", "two"],
      top_k: 1,
      truncation: false,
      return_documents: false,
    });
    return f.edit({
      payload: {
        model: "rerank-2",
        usage: { total_tokens: 41 },
        data: [{ index: 1, relevance_score: 0.75 }],
      },
    });
  });
  return { gateway, f };
}
const rankRow = async (runId: string) =>
  (
    await client.query(
      "SELECT a.actual,a.status,a.permit,g.usage_receipt FROM billing_spend.attempts a LEFT JOIN billing_spend.gateway_reranks g ON g.attempt_id=a.id WHERE a.run_id=$1",
      [runId],
    )
  ).rows[0]!;
test("Voyage reserves every selected pair once and records local evidence without document contents", async () => {
  const { gateway, f } = rankFixture();
  expect(gateway.maximumMicros(1)).toBe(800);
  expect(gateway.maximumMicros(38)).toBe(30000);
  expect(gateway.maximumMicros(1000)).toBe(30000);
  const g = rankingGrant();
  const run = () => gateway.run(g, ({ rerank }) => rerank(rankingInput()));
  const outcomes = await Promise.allSettled([run(), run()]);
  expect(
    outcomes.filter((x) => x.status === "fulfilled").map((x) => x.value),
  ).toEqual([[{ chunkId: "private-two", chunkText: "two", score: 0.75 }]]);
  expect(f.calls).toBe(1);
  const row = await rankRow(g.runId);
  expect(row.usage_receipt).toMatchObject({
    identity: "local",
    candidateCount: 2,
    tokens: 32000,
    trillionthsUSD: "2050000",
    budgetMicros: 3,
    responseDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
  });
  expect(JSON.stringify(row)).not.toContain("private");
  expect(Number(row.actual)).toBe(3);
});
test("reject unsupported models, invalid caps, substitute actions and short budgets before sending", async () => {
  const { gateway, f } = rankFixture();
  for (const maxCandidates of [0, 1001, NaN])
    expect(() => rankFixture({ ...rerankOptions(), maxCandidates })).toThrow();
  const o = rerankOptions();
  expect(() =>
    rankFixture({
      ...o,
      price: { ...o.price, model: "rerank-3" as "rerank-2" },
    }),
  ).toThrow();
  await expect(
    gateway.run({ ...rankingGrant(), maxMicros: 1599 }, ({ rerank }) =>
      rerank(rankingInput()),
    ),
  ).rejects.toThrow();
  await expect(
    gateway.run(rankingGrant(), ({ rerank }) =>
      rerank({ ...rankingInput(), model: "cohere" }),
    ),
  ).rejects.toThrow();
  await expect(
    gateway.run(rankingGrant(), () =>
      spendCall(
        { kind: "rerank", route: "rerank-2", input: rankingInput() },
        async () => {
          f.calls++;
        },
      ),
    ),
  ).rejects.toThrow();
  expect(f.calls).toBe(0);
});
test("reordered candidates during reservation cannot change the approved request", async () => {
  const input = rankingInput(),
    o = rerankOptions();
  o.client = {
    ...client,
    transaction: (fn) =>
      client.transaction((tx) =>
        fn({
          query: async (s, v) => {
            const rows = await tx.query(s, v);
            if (s.includes("INSERT INTO billing_spend.attempts"))
              input.results.reverse();
            return rows;
          },
        }),
      ),
  };
  const { gateway, f } = rankFixture(o);
  await expect(
    gateway.run(rankingGrant(), ({ rerank }) => rerank(input)),
  ).rejects.toThrow();
  expect(f.calls).toBe(0);
});
test("missing or inconsistent usage, invalid rows and network errors hold the run without retry", async () => {
  for (const edit of [
    (r: any) => delete r.payload.usage,
    (r: any) => (r.payload.model = "rerank-3"),
    (r: any) => (r.payload.data[0].index = 4),
    (r: any) => (r.payload.usage.total_tokens = -1),
    (r: any) => (r.requestId = ""),
    () => {
      throw Error("secret");
    },
  ]) {
    const { gateway, f } = rankFixture();
    f.edit = (r) => {
      edit(r);
      return r;
    };
    const g = { ...rankingGrant(), maxRequests: 2, maxMicros: 3200 };
    await expect(
      gateway.run(g, async ({ rerank }) => {
        try {
          await rerank(rankingInput());
        } catch {}
        return rerank(rankingInput());
      }),
    ).rejects.toThrow("review");
    const row = await rankRow(g.runId);
    expect(row.status).toBe("unknown");
    await expect(gateway.recover(row.permit as SpendPermit)).rejects.toThrow();
    expect(f.calls).toBe(1);
  }
});
test("deduplicate provider receipts and recover acknowledged storage without replay", async () => {
  const o = rerankOptions();
  o.client = {
    ...client,
    async query(s, v) {
      const result = await client.query(s, v);
      if (s.includes("UPDATE billing_spend.gateway_reranks")) throw Error();
      return result;
    },
  };
  const first = rankFixture(o),
    second = rankFixture();
  const g = rankingGrant();
  first.f.edit = second.f.edit = (r) => ({
    ...r,
    requestId: "voyage_fixture_01",
  });
  await expect(
    first.gateway.run(g, ({ rerank }) => rerank(rankingInput())),
  ).rejects.toThrow();
  const row = await rankRow(g.runId);
  const permit = row.permit as SpendPermit;
  expect((await second.gateway.recover(permit)).actualMicros).toBe(3);
  expect(second.f.calls).toBe(0);
  await expect(
    second.gateway.run(rankingGrant(), ({ rerank }) => rerank(rankingInput())),
  ).rejects.toThrow();
  await client.query(
    "UPDATE billing_spend.gateway_reranks SET receipt_digest='' WHERE attempt_id=$1",
    [permit.id],
  );
  await expect(second.gateway.recover(permit)).rejects.toThrow();
});
test("record unexpected overrun without releasing ranks", async () => {
  const { gateway, f } = rankFixture();
  f.edit = (r) => {
    r.payload.usage.total_tokens = 33000;
    return r;
  };
  const g = rankingGrant();
  await expect(
    gateway.run(g, ({ rerank }) => rerank(rankingInput())),
  ).rejects.toThrow();
  expect(Number((await rankRow(g.runId)).actual)).toBe(1650);
});

import { buildOCRGateway } from "../src/ocr";
import { PDFDocument } from "pdf-lib";
async function ocr(mode: "page" | "whole-pdf" = "page") {
  const { send, f } = fixture();
  const store = new Map<string, string>();
  const doc = await PDFDocument.create();
  doc
    .addPage([100, 100])
    .drawRectangle({ x: 10, y: 10, width: 40, height: 40 });
  const input = { data: await doc.save() };
  const config = {
    ...options(),
    mode,
    tenant: crypto.randomUUID(),
    price: {
      ...options().price,
      version: "ocr1",
      billing: "flat-multimodal" as const,
    },
    maxPages: 2,
    maxFileBytes: 100000,
    maxOutputBytes: 100000,
    outputs: {
      async load(key: string) {
        return store.get(key) ?? null;
      },
      async save(key: string, text: string) {
        store.set(key, text);
      },
    },
  };
  const requests: any[] = [];
  const make = () =>
    buildOCRGateway(config, async (...args) => {
      if (args[2]) requests.push(JSON.parse(args[2]));
      return send(...args);
    });
  const gateway = make();
  const auth = () => ({ ...grant(), scope: gateway.scope });
  await createProviderBudget(client, "billing_spend").configure({
    scope: gateway.scope,
    period: "p",
    maxMicros: 5000000,
    maxRequests: 10,
  });
  return { make, gateway, config, store, f, input, auth, requests };
}
test("page claim survives concurrent workers and a protected-store outage", async () => {
  const { gateway, make, config, store, f, input, auth, requests } =
    await ocr();
  const save = config.outputs.save;
  config.outputs.save = async () => {
    throw Error("private");
  };
  const result = await Promise.allSettled([
    gateway.extract(auth(), input),
    make().extract(auth(), input),
  ]);
  expect(result.every((r) => r.status === "rejected")).toBe(true);
  expect(f.posts).toBe(1);
  expect(
    requests[0].input[0].content[1].image_url.startsWith(
      "data:image/png;base64,",
    ),
  ).toBe(true);
  config.outputs.save = save;
  expect((await make().resume(input)).text).toBe("verified");
  expect(f.gets).toBe(2);
  expect((await make().extract(auth(), input)).text).toBe("verified");
  expect(f.gets).toBe(2);
  store.set([...store.keys()][0]!, "tampered");
  await expect(make().resume(input)).rejects.toThrow();
  expect(f.posts).toBe(1);
});
test("whole PDF uses its own scope, never replays a lost submission", async () => {
  const { gateway, make, f, input, auth, requests } = await ocr("whole-pdf");
  await expect(gateway.extract(grant(), input)).rejects.toThrow();
  expect(f.posts).toBe(0);
  f.lost = true;
  await expect(gateway.extract(auth(), input)).rejects.toThrow();
  f.lost = false;
  await expect(make().extract(auth(), input)).rejects.toThrow();
  expect(
    requests[0].input[0].content[1].file_data.startsWith(
      "data:application/pdf;base64,",
    ),
  ).toBe(true);
  expect(f.posts).toBe(1);
});
test("truncated results cannot be resumed or replaced without reviewed release", async () => {
  const { gateway, f, input, auth, requests } = await ocr("whole-pdf");
  f.bad = (r) => ({
    ...r,
    status: "incomplete",
    incomplete_details: { reason: "max_output_tokens" },
  });
  await expect(gateway.extract(auth(), input)).rejects.toThrow();
  await expect(gateway.resume(input)).rejects.toThrow();
  expect(f.posts).toBe(1);
  await gateway.release(requests[0].metadata.attempt, {
    operator: "ops",
    reason: "confirmed truncation",
  });
  f.bad = (r) => r;
  expect((await gateway.extract(auth(), input)).text).toBe("verified");
  expect(f.posts).toBe(2);
});
test("stored OCR lookup can recover a held attempt with no second POST", async () => {
  const { gateway, f, input, auth } = await ocr("whole-pdf");
  const g = auth();
  f.bad = () => {
    throw Error("temporary lookup failure");
  };
  await expect(gateway.extract(g, input)).rejects.toThrow();
  const [row] = (
    await client.query(
      "SELECT permit,status FROM billing_spend.attempts WHERE run_id=$1",
      [g.runId],
    )
  ).rows;
  expect(row?.status).toBe("unknown");
  const permit = row!.permit as SpendPermit;
  await expect(
    gateway.release(permit.id, { operator: "ops", reason: "not settled" }),
  ).rejects.toThrow();
  f.bad = (r) => r;
  const evidence = await gateway.recover(permit);
  await expect(gateway.resume(input)).rejects.toThrow();
  await reviewSpendRun(
    client,
    g.runId,
    { actor: "ops", reason: "verified", evidence: "lookup" },
    [evidence],
  );
  expect((await gateway.resume(input)).text).toBe("verified");
  expect(f.posts).toBe(1);
});
test("native and white pages stay local and page limits apply before sending", async () => {
  const { gateway, f, auth, make, config } = await ocr();
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText("native");
  pdf.addPage();
  const data = await pdf.save();
  expect((await gateway.extract(auth(), { data })).text).toBe("native");
  config.maxPages = 1;
  await expect(make().extract(auth(), { data })).rejects.toThrow();
  expect(f.posts).toBe(0);
});
import {
  buildTranscriptionGateway,
  type TranscriptionOptions,
} from "../src/transcription";
import { audioChunks } from "@absolutejs/documents/audio";
async function speech(mode: "turn" | "upload" = "turn") {
  const texts = new Map<string, string>();
  const o: TranscriptionOptions = {
    client,
    tenant: crypto.randomUUID(),
    mode,
    maxSeconds: mode === "turn" ? 60 : 120,
    maxFileBytes: 4000000,
    maxOutputBytes: 1024,
    project: "proj_test",
    organization: "org-test",
    apiKey: "secret",
    receipt: "accept-direct-https",
    budgetRounding: "ceil-per-attempt",
    price: {
      version: "speech",
      organization: "org-test",
      project: "proj_test",
      approvedBy: "ops",
      termsId: "seconds",
      model: "gpt-transcribe",
      billing: "ceil-seconds-per-file",
      currency: "USD",
      validFrom: 0,
      expiresAt: 4102444800000,
      microsPerMinute: 4501,
    },
    outputs: {
      async load(k) {
        return texts.get(k) ?? null;
      },
      async save(k, v) {
        texts.set(k, v);
      },
    },
  };
  const state = {
    calls: 0,
    missing: false,
    seconds: 1,
    lost: false,
    loseAt: 0,
  };
  const make = () =>
    buildTranscriptionGateway(o, async (path, headers, body) => {
      state.calls++;
      expect(path).toBe("/v1/audio/transcriptions");
      const form = await new Response(new Uint8Array(body!), {
        headers: { "Content-Type": headers["Content-Type"]! },
      }).formData();
      expect(form.get("model")).toBe("gpt-transcribe");
      expect(form.get("response_format")).toBe("json");
      const wav = Buffer.from(await (form.get("file") as File).arrayBuffer());
      expect(wav.readUInt32LE(24)).toBe(16000);
      expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
      if (state.lost || state.calls === state.loseAt) throw Error("private");
      return {
        requestId: "req_" + crypto.randomUUID(),
        payload: {
          text: "sensitive transcript",
          usage: state.missing
            ? { type: "tokens" }
            : { type: "duration", seconds: state.seconds },
        },
      };
    });
  const gateway = make();
  await createProviderBudget(client, "billing_spend").configure({
    scope: gateway.scope,
    period: "p",
    maxMicros: 100000,
    maxRequests: 50,
  });
  const input = {
    data:
      mode === "turn"
        ? new Uint8Array(32000)
        : audioChunks(new Uint8Array(32000))[0]!.wav,
    turnId: mode === "turn" ? "turn-1" : undefined,
  };
  const auth = () => ({
    ...grant(),
    scope: gateway.scope,
    sha256: new Bun.CryptoHasher("sha256").update(input.data).digest("hex"),
    turnId: input.turnId,
  });
  return { gateway, make, input, auth, texts, state, o };
}
test("turn claims, rounded duration, digest and protected transcript", async () => {
  const { gateway, make, input, auth, texts, state } = await speech();
  await expect(
    gateway.transcribe({ ...auth(), sha256: "invalid" }, input),
  ).rejects.toThrow();
  expect(state.calls).toBe(0);
  const pair = await Promise.allSettled([
    gateway.transcribe(auth(), input),
    make().transcribe(auth(), input),
  ]);
  expect(pair.some((p) => p.status === "fulfilled")).toBe(true);
  expect(state.calls).toBe(1);
  expect((await make().resume(input)).text).toBe("sensitive transcript");
  expect(gateway.maximumMicros(16000)).toBe(76);
  input.data[0] = 1;
  await expect(gateway.transcribe(auth(), input)).rejects.toThrow();
  input.data[0] = 0;
  texts.set([...texts.keys()][0]!, "tampered");
  await expect(make().resume(input)).rejects.toThrow();
  expect(state.calls).toBe(1);
});
test("unknown duration, lost replies and inconsistent usage fence retries", async () => {
  for (const problem of [{ missing: true }, { lost: true }, { seconds: 2 }]) {
    const { gateway, input, auth, state } = await speech();
    Object.assign(state, problem);
    await expect(gateway.transcribe(auth(), input)).rejects.toThrow();
    await expect(gateway.transcribe(auth(), input)).rejects.toThrow();
    expect(state.calls).toBe(1);
  }
});
test("stored duration evidence survives lost output, reviewed replacement requires a new grant", async () => {
  const { gateway, input, auth, state, o } = await speech("upload");
  const old = auth();
  const save = o.outputs.save;
  o.outputs.save = async () => {
    throw Error("private");
  };
  await expect(gateway.transcribe(old, input)).rejects.toThrow();
  o.outputs.save = save;
  await expect(gateway.transcribe(auth(), input)).rejects.toThrow();
  expect(state.calls).toBe(1);
  const [row] = (
    await client.query(
      "SELECT a.id,a.status,g.usage_receipt FROM billing_spend.attempts a JOIN billing_spend.gateway_audio g ON g.attempt_id=a.id WHERE a.run_id=$1",
      [old.runId],
    )
  ).rows;
  expect(row?.status).toBe("fulfilled");
  expect(JSON.stringify(row)).not.toContain("sensitive transcript");
  await gateway.release(String(row!.id), {
    operator: "ops",
    reason: "confirmed lost transcript",
  });
  await expect(gateway.transcribe(old, input)).rejects.toThrow();
  expect((await gateway.transcribe(auth(), input)).text).toBe(
    "sensitive transcript",
  );
  expect(state.calls).toBe(2);
});
test("61 seconds, one completed chunk, one missing receipt, reviewed continuation", async () => {
  const { gateway, input, auth, state } = await speech("upload");
  const wav = Buffer.alloc(44 + 61 * 32000);
  wav.set(audioChunks(new Uint8Array(2))[0]!.wav);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - 44, 40);
  input.data = wav;
  state.seconds = 60;
  state.loseAt = 2;
  const first = auth();
  await expect(gateway.transcribe(first, input)).rejects.toThrow();
  expect(state.calls).toBe(2);
  await expect(gateway.transcribe(auth(), input)).rejects.toThrow();
  expect(state.calls).toBe(2);
  const [unknown] = (
    await client.query(
      "SELECT permit FROM billing_spend.attempts WHERE run_id=$1 AND status='unknown'",
      [first.runId],
    )
  ).rows;
  const permit = unknown!.permit as SpendPermit;
  await reviewSpendRun(
    client,
    first.runId,
    { actor: "ops", reason: "verified rejection", evidence: "audit" },
    [
      {
        ...permit,
        outcome: "rejected",
        actualMicros: 0,
        evidence: "external-confirmation",
      },
    ],
  );
  await gateway.release(permit.id, {
    operator: "ops",
    reason: "provider confirmed rejection",
  });
  state.seconds = 1;
  const result = await gateway.transcribe(auth(), input);
  expect(result.segments.map((s) => [s.startMs, s.endMs])).toEqual([
    [0, 60000],
    [60000, 61000],
  ]);
  expect(state.calls).toBe(3);
});

import {
  createMediaGateway,
  mediaBudgetScope,
  mediaInputKey,
  type MediaOptions,
} from "../src/media";
import { createHash as mediaSha } from "node:crypto";
test("media claims survive restart and race, verified charges survive lost outputs", async () => {
  const tenant = "media1",
    kind = "image",
    period = "p";
  const scope = mediaBudgetScope(tenant, kind);
  await createProviderBudget(client, "billing_spend").configure({
    scope,
    period,
    maxRequests: 10,
    maxMicros: 500,
  });
  const bytes = Buffer.from("fixture"),
    inputHash = mediaSha("sha256").update(bytes).digest("hex");
  const files = new Map([[mediaInputKey(tenant, kind, inputHash), bytes]]);
  let saves = 0,
    creates = 0,
    cancels = 0;
  const o: MediaOptions = {
    client,
    tenant,
    kind,
    account: "fixture",
    route: "bounded",
    storage: {
      async load(k) {
        return files.get(k)!;
      },
      async save(k, b) {
        if (++saves === 1) throw Error("lost");
        files.set(k, Buffer.from(b));
      },
    },
    adapter: {
      async authorize(r) {
        return r.model === "pinned";
      },
      async submit(r) {
        creates++;
        if (r.jobId === "lost") throw Error("unknown");
        return { requestDigest: r.requestDigest, providerId: r.jobId };
      },
      async lookup(r, t) {
        return {
          ...t,
          providerId: r.jobId === "wrong" ? "foreign" : t.providerId,
          status: r.jobId === "cancel" ? "canceled" : "succeeded",
          evidence: "lookup",
          outputHash: inputHash,
          actualMicros: 7,
        };
      },
      async cancel() {
        cancels++;
        throw Error("lost cancel response");
      },
      async download() {
        return bytes;
      },
    },
  };
  const grant = (jobId: string) => ({
    jobId,
    inputHash,
    period,
    authorizationId: jobId,
    model: "pinned",
    deadline: Date.now() + 60000,
    maximumMicros: 20,
  });
  const g = createMediaGateway(o),
    a = grant("a");
  const winners = await Promise.all(
    Array.from({ length: 24 }, () => g.enqueue(a)),
  );
  expect(winners.filter(Boolean)).toHaveLength(1);
  await expect(g.enqueue({ ...a, maximumMicros: 30 })).rejects.toThrow();
  await expect(
    g.enqueue({ ...grant("b"), authorizationId: "a" }),
  ).rejects.toThrow();
  await expect(g.enqueue({ ...grant("b"), model: "other" })).rejects.toThrow();
  expect(await g.pending()).toContain("a");
  await Promise.all([g.tick("a"), createMediaGateway(o).tick("a")]);
  expect(creates).toBe(1);
  const restart = createMediaGateway(o);
  if ((await g.inspect("a")).state === "running") await restart.tick("a");
  await expect(restart.tick("a")).rejects.toThrow();
  expect((await g.inspect("a")).state).toBe("settled");
  expect(await restart.tick("a")).toBe("stored");
  expect(creates).toBe(1);
  await g.enqueue(grant("cancel"));
  await g.tick("cancel");
  await g.cancel("cancel");
  await restart.tick("cancel");
  expect(cancels).toBe(1);
  expect((await g.inspect("cancel")).receipt?.actualMicros).toBe(7);
  await g.enqueue(grant("early"));
  await g.cancel("early");
  expect(await g.tick("early")).toBe("resolved");
  for (const name of ["lost", "wrong"]) {
    await g.enqueue(grant(name));
    await g.tick(name);
    expect(await restart.tick(name)).toBe("review");
    await g.resolve(name, 9, {
      actor: "operator",
      reason: "verified",
      evidence: "provider",
    });
    expect(await g.tick(name)).toBe("resolved");
  }
  expect(creates).toBe(4);
  expect(
    (
      await client.query(
        "select sum(actual) as n from billing_spend.requests where scope=$1",
        [scope],
      )
    ).rows.map((r) => Number(r.n)),
  ).toEqual([32]);
});

import {
  buildReplicateMediaGateway,
  type ReplicateOptions,
} from "../src/replicate";
import type { ReplicateTransport } from "../src/replicateTransport";

for (const kind of ["image", "video"] as const)
  test(
    "fixed Replicate " +
      kind +
      " checks approvals, retrieves independently and fences lost output",
    async () => {
      const tenant = "fixed" + kind,
        period = "fixed",
        scope = mediaBudgetScope(tenant, kind);
      const model =
        kind === "image"
          ? "black-forest-labs/flux-1.1-pro"
          : "minimax/video-01-director";
      const files = new Map<string, Buffer>();
      const options: ReplicateOptions = {
        tenant,
        client,
        apiToken: "fixture",
        encryptionKey: Buffer.alloc(32, 7),
        blob: {
          async put(k, b) {
            files.set(k, Buffer.from(b));
          },
          async getStream(k) {
            const b = files.get(k);
            return b
              ? new ReadableStream({
                  start(c) {
                    c.enqueue(b);
                    c.close();
                  },
                })
              : null;
          },
        },
        terms: {
          account: "fixture",
          accountType: "organization",
          approvedBy: "operator",
          validFrom: 1,
          expiresAt: Date.now() + 3600000,
          contractId: "contract",
          billing: "binding-single-output-all-inclusive",
          currency: "USD",
          model,
          fixedMicros: 15,
        },
      };
      await createProviderBudget(client, "billing_spend").configure({
        scope,
        period,
        maxRequests: 50,
        maxMicros: 5000,
      });
      const bytes =
        kind === "image"
          ? Buffer.from("89504e470d0a1a0a", "hex")
          : Buffer.from("1234ftypvideo");
      const prompt = "private prompt";
      const input =
        kind === "image" ? { prompt, output_format: "png" } : { prompt };
      let requests = 0,
        mode = "normal",
        downloads = 0,
        lookups = 0;
      const encode = (x: unknown) => Buffer.from(JSON.stringify(x));
      const send: ReplicateTransport = async (url, signal, o) => {
        signal.throwIfAborted();
        if (o.kind) {
          downloads++;
          expect(o.token).toBeUndefined();
          expect(url.hostname).toBe("replicate.delivery");
          if (mode === "expired") throw Error("unavailable");
          return bytes;
        }
        expect(o.token).toBe("fixture");
        expect(url.hostname).toBe("api.replicate.com");
        if (url.pathname === "/v1/account")
          return encode({
            username: mode === "account" ? "wrong" : "fixture",
            type: "organization",
          });
        if (url.pathname.endsWith("/cancel")) return encode({});
        if (o.body) {
          requests++;
          expect(url.pathname).toBe("/v1/models/" + model + "/predictions");
          expect(JSON.parse(o.body)).toEqual({ input });
          expect(o.seconds).toBeGreaterThanOrEqual(5);
          if (mode === "lost") throw Error(prompt);
          return encode({
            id: kind + requests,
            model,
            status: "succeeded",
            output: "https://untrusted.invalid",
          });
        }
        lookups++;
        if (mode === "offline") throw Error();
        return encode({
          id: kind + requests,
          model,
          input: mode === "changed" ? { prompt: "wrong" } : input,
          status: mode === "cancel" ? "canceled" : "succeeded",
          output: "https://replicate.delivery/file",
        });
      };
      const build = () => buildReplicateMediaGateway(options, send);
      const g = build();
      const grant = (jobId: string) => ({
        jobId,
        actor: "operator",
        period,
        authorizationId: jobId,
        prompt,
        deadline: Date.now() + 60000,
      });
      expect(() =>
        buildReplicateMediaGateway(
          {
            ...options,
            terms: { ...options.terms, billing: "estimate" as never },
          },
          send,
        ),
      ).toThrow();
      const first = grant("job");
      const a = await g.approve(first);
      const extra = { ...first, url: "https://example.invalid" };
      await expect(g.approve(extra)).rejects.toThrow();
      await expect(
        g.approve({ ...first, prompt: "changed" }),
      ).rejects.toThrow();
      await expect(g.enqueue({ ...a, maximumMicros: 30 })).rejects.toThrow();
      await expect(
        g.enqueue({ ...a, authorizationId: "fake" }),
      ).rejects.toThrow();
      expect([...files.values()].some((b) => b.includes(prompt))).toBe(false);
      await g.enqueue(a);
      await Promise.all([g.tick("job"), build().tick("job")]);
      expect(requests).toBe(1);
      if ((await g.inspect("job")).state === "running") await g.tick("job");
      expect(lookups).toBeGreaterThan(0);
      expect(downloads).toBe(0);
      expect(await build().tick("job")).toBe("stored");
      expect(await g.readOutput("job")).toEqual(bytes);
      const output = [...files.keys()].find(
        (k) => files.get(k)?.length === bytes.length + 28,
      )!;
      files.get(output)!.fill(0);
      await expect(g.readOutput("job")).rejects.toThrow();
      mode = "expired";
      await g.enqueue(await g.approve(grant(mode)));
      await g.tick(mode);
      expect(await g.tick(mode)).toBe("settled");
      await expect(g.tick(mode)).rejects.toThrow();
      expect((await g.inspect(mode)).receipt?.actualMicros).toBe(15);
      const audit = { actor: "ops", reason: "expired", evidence: "contract" };
      await expect(g.resolve(mode, 0, audit)).rejects.toThrow();
      await g.resolve(mode, 15, audit);
      expect(requests).toBe(2);
      for (const name of ["account", "lost", "changed", "cancel"]) {
        mode = name;
        await g.enqueue(await g.approve(grant(name)));
        await g.tick(name);
        if (name === "cancel") await g.cancel(name);
        expect(await build().tick(name)).toBe("review");
      }
      expect(requests).toBe(5);
      mode = "normal";
      const recover = await g.approve(grant("recover"));
      await g.enqueue(recover);
      await g.tick("recover");
      await client.query(
        "UPDATE billing_spend.gateway_media SET provider=NULL,data=jsonb_set(data-'providerId','{state}','\"submitting\"') WHERE data->'request'->>'tenant'=$1 AND data->'request'->>'jobId'='recover'",
        [tenant],
      );
      let transactions = 0;
      const crash: typeof client = {
        query: client.query.bind(client),
        transaction: (fn) => {
          if (++transactions === 2) throw Error("simulated stop after receipt");
          return client.transaction(fn);
        },
      };
      const interrupted = buildReplicateMediaGateway(
        { ...options, client: crash },
        send,
      );
      await expect(interrupted.tick("recover")).rejects.toThrow(
        "simulated stop",
      );
      expect((await g.inspect("recover")).state).toBe("running");
      mode = "offline";
      expect(await build().tick("recover")).toBe("settled");
      await g.resolve("recover", 15, audit);
      expect(requests).toBe(6);
      mode = "normal";
      const bad = await g.approve(grant("worker"));
      await g.enqueue(bad);
      mode = "lost";
      const stop = new AbortController(),
        events: string[] = [];
      await g.runWorker({
        signal: stop.signal,
        intervalMs: 250,
        onError: (e) => {
          events.push(e.reason);
          stop.abort();
        },
      });
      expect(events).toContain("review");
    },
    30000,
  );
