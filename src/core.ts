import { createHash } from "node:crypto";
import {
  currentSpendPermit,
  spendCall,
  spendSchemaSql,
  withSpendRun,
  SpendBlocked,
  type SpendPolicy,
  type SpendPermit,
  type SpendEvidence,
} from "@absolutejs/billing/spend";
import type { Transport } from "./transport";

export const model = "gpt-5.4-mini-2026-03-17";
const route = "openai/responses/text";
const context = 400_000;
const path = "/v1/responses";

export type Price = {
  version: string;
  approvedBy: string;
  termsId: string;
  organization: string;
  project: string;
  model: typeof model;
  currency: "USD";
  tier: "default";
  billing: "flat-text-only";
  validFrom: number;
  expiresAt: number;
  inputMicrosPerMillion: number;
  cachedMicrosPerMillion: number;
  outputMicrosPerMillion: number;
};
export type GatewayOptions = {
  client: SpendPolicy["client"];
  project: string;
  organization: string;
  apiKey: string;
  storage: "accept-openai-retention";
  zeroDataRetention: false;
  budgetRounding: "ceil-per-attempt";
  price: Price;
};
export type RunGrant = Pick<
  SpendPolicy,
  "scope" | "period" | "runId" | "authorizationId" | "maxMicros" | "maxRequests"
> & { expiresAt: number; maxOutputTokens: number };
export type TextRequest = { input: string; maxOutputTokens: number };
type Params = {
  messages: { role: string; content: unknown }[];
  model: string;
  maxTokens?: number;
  signal?: AbortSignal;
};
type Chunk = { type: "text"; content: string } | { type: "done" };

export function gatewaySchemaSql() {
  return (
    spendSchemaSql() +
    `
CREATE TABLE IF NOT EXISTS billing_spend.gateway_prices (
 organization text NOT NULL,project text NOT NULL,version text NOT NULL,terms jsonb NOT NULL,
 PRIMARY KEY(organization,project,version));
CREATE TABLE IF NOT EXISTS billing_spend.gateway_calls (
 attempt_id text PRIMARY KEY REFERENCES billing_spend.attempts(id),
 organization text NOT NULL,project text NOT NULL,version text NOT NULL,
 deadline bigint NOT NULL,output_cap integer NOT NULL,
 started_at timestamptz NOT NULL DEFAULT now(),response_id text UNIQUE,
 usage_receipt jsonb,verified_at timestamptz,
 FOREIGN KEY(organization,project,version) REFERENCES billing_spend.gateway_prices);
CREATE TABLE IF NOT EXISTS billing_spend.gateway_embeddings (
 attempt_id text PRIMARY KEY REFERENCES billing_spend.attempts(id),
 organization text NOT NULL, project text NOT NULL, version text NOT NULL,
 deadline bigint NOT NULL, started_at timestamptz NOT NULL DEFAULT now(),
 request_id text UNIQUE, usage_receipt jsonb, receipt_digest text, recorded_at timestamptz,
 FOREIGN KEY(organization,project,version) REFERENCES billing_spend.gateway_prices);
CREATE TABLE IF NOT EXISTS billing_spend.gateway_reranks (
 attempt_id text PRIMARY KEY REFERENCES billing_spend.attempts(id),
 organization text NOT NULL, project text NOT NULL, version text NOT NULL,
 deadline bigint NOT NULL, started_at timestamptz NOT NULL DEFAULT now(),
 request_id text UNIQUE, usage_receipt jsonb, receipt_digest text, recorded_at timestamptz,
 FOREIGN KEY(organization,project,version) REFERENCES billing_spend.gateway_prices);
`
  );
}

export function guard(ok: unknown): asserts ok {
  if (!ok) throw new SpendBlocked("policy");
}
export function id(x: unknown) {
  return typeof x === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(x);
}
export function count(n: unknown, min = 0) {
  guard(typeof n === "number" && Number.isSafeInteger(n) && n >= min);
  return n;
}
function cap(n: number) {
  guard(count(n, 16) <= 128000);
  return n;
}
export function amount(
  p: Pick<
    Price,
    | "inputMicrosPerMillion"
    | "cachedMicrosPerMillion"
    | "outputMicrosPerMillion"
  >,
  input: number,
  cached: number,
  output: number,
) {
  guard(count(input) >= count(cached));
  const exact =
    BigInt(input - cached) * BigInt(p.inputMicrosPerMillion) +
    BigInt(cached) * BigInt(p.cachedMicrosPerMillion) +
    BigInt(count(output)) * BigInt(p.outputMicrosPerMillion);
  return {
    trillionthsUSD: String(exact),
    budgetMicros: count(Number((exact + 999999n) / 1000000n)),
  };
}
function priceOf(o: GatewayOptions) {
  const p = o.price;
  guard(
    o.storage === "accept-openai-retention" &&
      o.zeroDataRetention === false &&
      o.budgetRounding === "ceil-per-attempt",
  );
  guard(
    typeof o.apiKey === "string" &&
      /^[!-~]{1,512}$/.test(o.apiKey) &&
      typeof o.client?.transaction === "function" &&
      typeof o.client.query === "function",
  );
  guard(
    p &&
      [p.version, p.approvedBy, p.termsId, p.organization, p.project].every(
        id,
      ) &&
      p.project === o.project &&
      p.organization === o.organization,
  );
  guard(
    p.model === model &&
      p.currency === "USD" &&
      p.tier === "default" &&
      p.billing === "flat-text-only",
  );
  guard(count(p.validFrom) < count(p.expiresAt));
  guard(count(p.cachedMicrosPerMillion) <= count(p.inputMicrosPerMillion, 1));
  count(p.outputMicrosPerMillion, 1);
  // Allowlist persisted fields. No host secrets, request text or raw responses.
  return Object.freeze({
    version: p.version,
    approvedBy: p.approvedBy,
    termsId: p.termsId,
    organization: p.organization,
    project: p.project,
    model,
    currency: p.currency,
    tier: p.tier,
    billing: p.billing,
    validFrom: p.validFrom,
    expiresAt: p.expiresAt,
    inputMicrosPerMillion: p.inputMicrosPerMillion,
    cachedMicrosPerMillion: p.cachedMicrosPerMillion,
    outputMicrosPerMillion: p.outputMicrosPerMillion,
  } as const);
}
export function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}
function responseId(x: unknown): x is string {
  return typeof x === "string" && /^resp_[A-Za-z0-9_-]{1,160}$/.test(x);
}
function record(x: unknown): asserts x is Record<string, any> {
  guard(x && typeof x === "object" && !Array.isArray(x));
}
function parse(
  raw: unknown,
  permit: SpendPermit,
  responseId: string,
  limit: number,
  p: Price,
) {
  record(raw);
  guard(
    raw.id === responseId &&
      raw.object === "response" &&
      raw.model === model &&
      raw.store === true &&
      raw.service_tier === "default" &&
      raw.max_output_tokens === limit,
  );
  guard(
    raw.metadata?.attempt === permit.id &&
      raw.metadata?.binding === permit.requestDigest,
  );
  guard(
    raw.error === null &&
      (raw.status === "completed" ||
        (raw.status === "incomplete" &&
          raw.incomplete_details?.reason === "max_output_tokens")) &&
      raw.previous_response_id === null &&
      raw.tool_choice === "none" &&
      Array.isArray(raw.tools) &&
      raw.tools.length === 0,
  );
  const u = raw.usage;
  record(u);
  const input = count(u.input_tokens, 1),
    cached = count(u.input_tokens_details?.cached_tokens),
    output = count(u.output_tokens),
    reasoning = count(u.output_tokens_details?.reasoning_tokens);
  guard(count(u.total_tokens) === input + output && reasoning <= output);
  guard(Array.isArray(raw.output));
  const texts: string[] = [];
  let deliver = raw.status === "completed";
  for (const item of raw.output) {
    if (item.type === "reasoning") continue;
    guard(
      item.type === "message" &&
        item.role === "assistant" &&
        (item.status === "completed" ||
          (!deliver && item.status === "incomplete")) &&
        Array.isArray(item.content),
    );
    for (const part of item.content) {
      if (part.type === "refusal" && typeof part.refusal === "string") {
        deliver = false;
        continue;
      }
      guard(part.type === "output_text" && typeof part.text === "string");
      texts.push(part.text);
    }
  }
  guard(!deliver || texts.length > 0);
  const receipt = {
    input,
    cached,
    output,
    reasoning,
    ...amount(p, input, cached, output),
  };
  return { text: deliver ? texts.join("") : null, receipt };
}

export async function pinPrice(
  client: GatewayOptions["client"],
  prices: string[],
) {
  try {
    await client.transaction(async (sql) => {
      await sql.query(
        `INSERT INTO billing_spend.gateway_prices VALUES ($1,$2,$3,$4::text::jsonb) ON CONFLICT DO NOTHING`,
        prices,
      );
      const stored = await sql.query(
        `SELECT version FROM billing_spend.gateway_prices
WHERE organization=$1 AND project=$2 AND version=$3 AND terms=$4::text::jsonb`,
        prices,
      );
      guard(stored.rows.length === 1);
    });
  } catch {
    throw new SpendBlocked("policy");
  }
}
export function buildGateway(options: GatewayOptions, send: Transport) {
  const p = priceOf(options),
    { client } = options;
  const auth = {
    Authorization: "Bearer " + options.apiKey,
    "OpenAI-Project": p.project,
    "OpenAI-Organization": p.organization,
  };
  const prices = [p.organization, p.project, p.version, JSON.stringify(p)];
  const maximum = (n: number) => amount(p, context, 0, cap(n)).budgetMicros;
  function alive(deadline: number) {
    const now = Date.now();
    guard(now >= p.validFrom && now + 60_000 < Math.min(p.expiresAt, deadline));
  }
  async function verify(permit: SpendPermit) {
    const row = (
      await client.query(
        `SELECT g.response_id,g.output_cap,g.usage_receipt
 FROM billing_spend.gateway_calls g JOIN billing_spend.attempts a ON a.id=g.attempt_id
 JOIN billing_spend.gateway_prices t USING(organization,project,version)
 WHERE g.organization=$1 AND g.project=$2 AND g.version=$3 AND t.terms=$4::text::jsonb
 AND a.id=$5 AND a.permit=$6::text::jsonb AND a.status IN ('reserved','unknown')`,
        [...prices, permit.id, JSON.stringify(permit)],
      )
    ).rows[0];
    guard(
      row &&
        responseId(row.response_id) &&
        typeof row.output_cap === "number" &&
        maximum(row.output_cap) === permit.maximumMicros,
    );
    const rid = row.response_id;
    const result = parse(
      await send(path + "/" + rid, { ...auth }),
      permit,
      rid,
      row.output_cap,
      p,
    );
    const saved = await client.query(
      `UPDATE billing_spend.gateway_calls SET usage_receipt=$2::text::jsonb,verified_at=now()
 WHERE attempt_id=$1 AND response_id=$3 AND (usage_receipt IS NULL OR usage_receipt=$2::text::jsonb) RETURNING attempt_id`,
      [permit.id, JSON.stringify(result.receipt), rid],
    );
    guard(saved.rows.length === 1);
    const evidence: SpendEvidence = {
      ...permit,
      evidence: rid,
      actualMicros: result.receipt.budgetMicros,
      outcome: "fulfilled",
    };
    return {
      evidence,
      text: result.text,
      valid:
        result.receipt.input <= context &&
        result.receipt.output <= row.output_cap,
    };
  }
  async function recover(permit: SpendPermit): Promise<SpendEvidence> {
    try {
      return (await verify(Object.freeze({ ...permit }))).evidence;
    } catch {
      throw new SpendBlocked("review");
    }
  }
  async function run<T>(
    grant: RunGrant,
    work: (api: {
      generate: (input: TextRequest) => Promise<string>;
      provider: { stream: (params: Params) => AsyncIterable<Chunk> };
    }) => Promise<T>,
  ) {
    const {
      scope,
      runId,
      period,
      authorizationId,
      maxMicros,
      maxRequests,
      expiresAt,
      maxOutputTokens,
    } = grant;
    cap(maxOutputTokens);
    alive(count(expiresAt));
    // Reject redefinition before reserving. Dispatch rechecks the same terms
    // inside the transaction that consumes the permit.
    await pinPrice(client, prices);
    const pending = new WeakSet<object>();
    const bindings = new WeakMap<object, string>();
    const results = new Map<string, string | null>();
    const policy: SpendPolicy = {
      client,
      scope,
      runId,
      period,
      authorizationId,
      maxMicros,
      maxRequests,
      async approve(a, attempt) {
        guard(
          a.kind === "text" &&
            a.route === route &&
            typeof a.input === "object" &&
            a.input &&
            pending.delete(a.input),
        );
        const input = a.input as TextRequest;
        alive(expiresAt);
        const requestDigest = digest([p, attempt, expiresAt, input]);
        bindings.set(input, requestDigest);
        return {
          requestDigest,
          maximumMicros: maximum(input.maxOutputTokens),
          enforced: true,
        };
      },
      async lookup(permit) {
        const result = await verify(permit);
        if (
          !result.valid &&
          result.evidence.actualMicros <= permit.maximumMicros
        )
          throw new SpendBlocked("review");
        results.set(permit.id, result.text);
        return result.evidence;
      },
    };
    async function generate(request: TextRequest) {
      const { input, maxOutputTokens: limit } = request;
      guard(
        typeof input === "string" &&
          input.length > 0 &&
          input.length <= 128000 &&
          Buffer.byteLength(input) <= 128000 &&
          input.isWellFormed() &&
          cap(limit) <= maxOutputTokens,
      );
      const exact = Object.freeze({ input, maxOutputTokens: limit });
      pending.add(exact);
      const key = await spendCall(
        { kind: "text", route, input: exact },
        async () => {
          const permit = currentSpendPermit();
          guard(
            permit &&
              bindings.get(exact) === permit.requestDigest &&
              bindings.delete(exact),
          );
          const body = JSON.stringify({
            model,
            input,
            max_output_tokens: limit,
            store: true,
            stream: false,
            service_tier: "default",
            tools: [],
            tool_choice: "none",
            truncation: "disabled",
            metadata: { attempt: permit.id, binding: permit.requestDigest },
          });
          try {
            await client.transaction(async (sql) => {
              const row = await sql.query(
                `INSERT INTO billing_spend.gateway_calls(attempt_id,organization,project,version,deadline,output_cap)
 SELECT a.id,t.organization,t.project,t.version,$7,$8 FROM billing_spend.gateway_prices t,billing_spend.attempts a
 JOIN billing_spend.runs r ON r.run_id=a.run_id
 WHERE t.organization=$1 AND t.project=$2 AND t.version=$3 AND t.terms=$4::text::jsonb
 AND a.id=$5 AND a.permit=$6::text::jsonb AND a.status='reserved' AND r.status='active'
 FOR UPDATE OF r RETURNING attempt_id`,
                [
                  ...prices,
                  permit.id,
                  JSON.stringify(permit),
                  expiresAt,
                  limit,
                ],
              );
              guard(row.rows.length === 1);
            });
            alive(expiresAt);
            const response = await send(
              path,
              { ...auth, "X-Client-Request-Id": permit.id },
              body,
            );
            record(response);
            guard(responseId(response.id));
            const saved = await client.query(
              `UPDATE billing_spend.gateway_calls SET response_id=$2 WHERE attempt_id=$1 AND response_id IS NULL RETURNING attempt_id`,
              [permit.id, response.id],
            );
            guard(saved.rows.length === 1);
            return permit.id;
          } catch {
            throw new SpendBlocked("review");
          }
        },
      );
      const text = results.get(key);
      results.delete(key);
      if (text === null) throw new SpendBlocked("charged");
      guard(text !== undefined);
      return text;
    }
    async function* stream(params: Params): AsyncGenerator<Chunk> {
      const [message] = params.messages;
      guard(
        params.model === model &&
          params.messages.length === 1 &&
          message?.role === "user" &&
          typeof message.content === "string" &&
          params.maxTokens !== undefined,
      );
      guard(
        Object.entries(params).every(
          ([k, v]) =>
            v === undefined ||
            ["model", "messages", "maxTokens", "signal"].includes(k),
        ),
      );
      guard(!params.signal?.aborted);
      const content = await generate({
        input: message.content,
        maxOutputTokens: params.maxTokens,
      });
      guard(!params.signal?.aborted);
      yield { type: "text", content };
      yield { type: "done" };
    }
    Object.defineProperty(
      stream,
      Symbol.for("@absolutejs/ai/guarded-stream/1"),
      { value: true },
    );
    const provider = Object.freeze({ stream });
    return withSpendRun(policy, () => work({ generate, provider }));
  }
  return Object.freeze({ maximumMicros: maximum, run, recover });
}
