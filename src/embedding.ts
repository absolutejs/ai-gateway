import {
  currentSpendPermit,
  spendCall,
  withSpendRun,
  SpendBlocked,
  type SpendPermit,
  type SpendEvidence,
  type SpendPolicy,
} from "@absolutejs/billing/spend";
import {
  amount,
  count,
  digest,
  guard,
  id,
  pinPrice,
  type Price,
  type GatewayOptions,
  type RunGrant,
} from "./core";
import type { Transport } from "./transport";

const adapter = Symbol.for("@absolutejs/rag/embedding-adapter/1");
const limits = {
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
} as const;
const tokens = 8192;
function isRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{8,160}$/.test(value);
}
export type EmbeddingPrice = Omit<
  Price,
  | "model"
  | "cachedMicrosPerMillion"
  | "outputMicrosPerMillion"
  | "billing"
  | "tier"
> & { model: keyof typeof limits; billing: "flat-embedding-input" };
export type EmbeddingOptions = Pick<
  GatewayOptions,
  "project" | "organization" | "apiKey" | "client" | "budgetRounding"
> & {
  receipt: "accept-direct-https";
  dimensions: number;
  price: EmbeddingPrice;
};
export type EmbeddingGrant = Omit<RunGrant, "maxOutputTokens">;
type Input = {
  text: string;
  model?: string;
  signal?: AbortSignal;
  kind?: "query" | "passage";
};
function record(x: unknown): asserts x is Record<string, unknown> {
  guard(x && typeof x === "object" && !Array.isArray(x));
}
function parse(raw: unknown, model: string, dimensions: number) {
  record(raw);
  const { requestId, payload } = raw;
  guard(isRequestId(requestId));
  record(payload);
  const { data, usage } = payload;
  guard(
    payload.object === "list" &&
      payload.model === model &&
      Array.isArray(data) &&
      data.length === 1,
  );
  const item: unknown = data[0];
  record(item);
  const vector = item.embedding;
  guard(
    item.object === "embedding" &&
      item.index === 0 &&
      Array.isArray(vector) &&
      vector.length === dimensions &&
      vector.every(Number.isFinite) &&
      vector.some((x) => x !== 0),
  );
  record(usage);
  const input = count(usage.prompt_tokens, 1);
  guard(usage.total_tokens === input);
  return { input, requestId, vector: vector as number[] };
}

export function buildEmbeddingGateway(o: EmbeddingOptions, send: Transport) {
  const { apiKey, client, dimensions, organization, project } = o;
  guard(
    o.receipt === "accept-direct-https" &&
      o.budgetRounding === "ceil-per-attempt" &&
      typeof apiKey === "string" &&
      /^[!-~]{1,512}$/.test(apiKey) &&
      typeof client?.query === "function" &&
      typeof client.transaction === "function",
  );
  guard(o.price);
  const {
    version,
    termsId,
    approvedBy,
    model,
    currency,
    billing,
    validFrom,
    expiresAt,
    inputMicrosPerMillion,
  } = o.price;
  guard(
    [organization, project, version, termsId, approvedBy].every(id) &&
      organization === o.price.organization &&
      project === o.price.project,
  );
  guard(
    typeof model === "string" &&
      Object.hasOwn(limits, model) &&
      count(dimensions, 1) <= limits[model] &&
      currency === "USD" &&
      billing === "flat-embedding-input" &&
      count(validFrom) < count(expiresAt),
  );
  count(inputMicrosPerMillion, 1);
  const price = {
    organization,
    project,
    version,
    termsId,
    approvedBy,
    model,
    currency,
    billing,
    validFrom,
    expiresAt,
    inputMicrosPerMillion,
  };
  const prices = [organization, project, version, JSON.stringify(price)];
  const cost = (n: number) =>
    amount(
      {
        inputMicrosPerMillion,
        cachedMicrosPerMillion: 0,
        outputMicrosPerMillion: 0,
      },
      n,
      0,
      0,
    );
  const maximumMicros = cost(tokens).budgetMicros;
  const alive = (deadline: number) => {
    const now = Date.now();
    guard(now >= validFrom && now + 60000 < Math.min(expiresAt, deadline));
  };
  const receipt = (
    permit: SpendPermit,
    requestId: string,
    input: number,
    deadline: number,
  ) => ({
    source: "direct-https",
    attempt: permit.id,
    binding: permit.requestDigest,
    model,
    dimensions,
    requestId,
    input,
    deadline,
    ...cost(input),
  });
  async function verify(
    permit: SpendPermit,
    expected?: string,
  ): Promise<SpendEvidence> {
    const row = (
      await client.query(
        `SELECT g.request_id,g.usage_receipt,g.receipt_digest,g.deadline FROM billing_spend.gateway_embeddings g JOIN billing_spend.gateway_prices t USING(organization,project,version) JOIN billing_spend.attempts a ON a.id=g.attempt_id
 WHERE g.organization=$1 AND g.project=$2 AND g.version=$3 AND t.terms=$4::text::jsonb AND a.id=$5 AND a.permit=$6::text::jsonb AND a.status IN ('reserved','unknown') AND g.recorded_at IS NOT NULL`,
        [...prices, permit.id, JSON.stringify(permit)],
      )
    ).rows[0];
    guard(
      row &&
        permit.maximumMicros === maximumMicros &&
        isRequestId(row.request_id),
    );
    const saved = row.usage_receipt;
    record(saved);
    const exact = receipt(
      permit,
      row.request_id,
      count(saved.input, 1),
      count(Number(row.deadline)),
    );
    guard(
      Object.keys(saved).length === Object.keys(exact).length &&
        Object.entries(exact).every(([k, v]) => saved[k] === v) &&
        digest(exact) === row.receipt_digest &&
        (!expected || expected === row.receipt_digest),
    );
    guard(exact.input <= tokens || exact.budgetMicros > maximumMicros);
    return {
      ...permit,
      evidence: row.request_id,
      actualMicros: exact.budgetMicros,
      outcome: "fulfilled",
    };
  }
  async function recover(permit: SpendPermit) {
    try {
      return await verify(Object.freeze({ ...permit }));
    } catch {
      throw new SpendBlocked("review");
    }
  }
  async function run<T>(
    grant: EmbeddingGrant,
    work: (api: {
      embed: (input: Input) => Promise<number[]>;
      provider: {
        embed: (input: Input) => Promise<number[]>;
        defaultModel: string;
        dimensions: number;
        cacheNamespace: string;
      };
    }) => Promise<T>,
  ) {
    const {
      expiresAt: deadline,
      runId,
      authorizationId,
      scope,
      period,
      maxRequests,
      maxMicros,
    } = grant;
    alive(count(deadline));
    await pinPrice(client, prices);
    const receipts = new Map<string, string>();
    function body(input: Input) {
      const { text, model: selected, signal } = input;
      guard(
        (selected === undefined || selected === model) &&
          !signal?.aborted &&
          typeof text === "string" &&
          text.trim().length &&
          text.length <= 128000 &&
          text.isWellFormed() &&
          Buffer.byteLength(text) <= 128000,
      );
      return JSON.stringify({
        model,
        input: text,
        dimensions,
        encoding_format: "float",
      });
    }
    const policy: SpendPolicy = {
      client,
      runId,
      authorizationId,
      scope,
      period,
      maxRequests,
      maxMicros,
      async approve(action, identity) {
        guard(
          action.kind === "embedding" &&
            action.route === model &&
            action.input &&
            typeof action.input === "object" &&
            Reflect.get(action.input, adapter) === dispatch,
        );
        alive(deadline);
        return {
          maximumMicros,
          enforced: true,
          requestDigest: digest([
            price,
            [
              identity.scope,
              identity.period,
              identity.runId,
              identity.authorizationId,
              identity.id,
            ],
            deadline,
            body(action.input as Input),
          ]),
        };
      },
      async lookup(permit) {
        const expected = receipts.get(permit.id);
        guard(expected);
        receipts.delete(permit.id);
        return verify(permit, expected);
      },
    };
    async function dispatch(input: Input) {
      const permit = currentSpendPermit();
      guard(
        permit &&
          permit.runId === runId &&
          permit.authorizationId === authorizationId,
      );
      const { id, scope, period, runId: run, authorizationId: auth } = permit;
      const encoded = body(input);
      guard(
        permit.requestDigest ===
          digest([price, [scope, period, run, auth, id], deadline, encoded]),
      );
      try {
        await client.transaction(async (sql) => {
          const result = await sql.query(
            `INSERT INTO billing_spend.gateway_embeddings(attempt_id,organization,project,version,deadline)
 SELECT a.id,t.organization,t.project,t.version,$7 FROM billing_spend.gateway_prices t,billing_spend.attempts a JOIN billing_spend.runs r ON r.run_id=a.run_id
 WHERE t.organization=$1 AND t.project=$2 AND t.version=$3 AND t.terms=$4::text::jsonb
 AND a.id=$5 AND a.permit=$6::text::jsonb AND a.status='reserved' AND r.status='active' FOR UPDATE OF r RETURNING attempt_id`,
            [...prices, id, JSON.stringify(permit), deadline],
          );
          guard(result.rows.length === 1);
        });
        guard(!input.signal?.aborted);
        alive(deadline);
        const result = parse(
          await send(
            "/v1/embeddings",
            {
              Authorization: "Bearer " + apiKey,
              "OpenAI-Organization": organization,
              "OpenAI-Project": project,
              "X-Client-Request-Id": id,
            },
            encoded,
          ),
          model,
          dimensions,
        );
        const value = receipt(permit, result.requestId, result.input, deadline);
        const hash = digest(value);
        const saved = await client.query(
          `UPDATE billing_spend.gateway_embeddings SET request_id=$2,usage_receipt=$3::text::jsonb,receipt_digest=$4,recorded_at=now() WHERE attempt_id=$1 AND request_id IS NULL RETURNING attempt_id`,
          [id, result.requestId, JSON.stringify(value), hash],
        );
        guard(saved.rows.length === 1);
        receipts.set(id, hash);
        guard(result.input <= tokens && !input.signal?.aborted);
        return result.vector;
      } catch {
        throw new SpendBlocked("review");
      }
    }
    Object.defineProperty(dispatch, adapter, { value: true });
    const provider = Object.freeze({
      embed: dispatch,
      defaultModel: model,
      dimensions,
      cacheNamespace: "openai/" + model + "/" + dimensions,
    });
    const embed = (input: Input) => {
      const copy = Object.freeze({ ...input, [adapter]: dispatch });
      return spendCall({ kind: "embedding", route: model, input: copy }, () =>
        dispatch(copy),
      );
    };
    return withSpendRun(policy, () => work({ provider, embed }));
  }
  return Object.freeze({ run, recover, maximumMicros });
}
