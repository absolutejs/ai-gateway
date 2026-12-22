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

export type DirectPrice = Omit<
  Price,
  | "model"
  | "cachedMicrosPerMillion"
  | "outputMicrosPerMillion"
  | "billing"
  | "tier"
> & { model: string; billing: string };
export type DirectOptions = Pick<
  GatewayOptions,
  "project" | "organization" | "apiKey" | "client" | "budgetRounding"
> & { receipt: "accept-direct-https"; price: DirectPrice };
export type DirectGrant = Omit<RunGrant, "maxOutputTokens">;
export function record(x: unknown): asserts x is Record<string, unknown> {
  guard(x && typeof x === "object" && !Array.isArray(x));
}
export function isRequestId(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9_-]{8,160}$/.test(value);
}
type Prepared<O> = {
  binding: unknown;
  claim?: { key: string; hash: string };
  candidateCount?: number;
  tokens: number;
  signal?: AbortSignal;
  send: (permit: SpendPermit) => Promise<{
    input: number;
    requestId: string;
    value: O;
    responseDigest?: string;
  }>;
};
export function buildDirect<I extends object, O, API>(
  o: DirectOptions,
  config: {
    ceiling: (n: number) => number;
    kind: "embedding" | "rerank" | "extraction";
    adapter: symbol;
    dimensions?: number;
    maxCandidates?: number;
    prepare: (input: I, apiKey: string) => Prepared<O>;
    api: (dispatch: (i: I) => Promise<O>, call: (i: I) => Promise<O>) => API;
  },
) {
  const { adapter, kind, dimensions, maxCandidates } = config;
  const audio = kind === "extraction";
  const table = audio
    ? "gateway_audio"
    : kind === "embedding"
      ? "gateway_embeddings"
      : "gateway_reranks";
  const { apiKey, client, organization, project } = o;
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
  guard(currency === "USD" && count(validFrom) < count(expiresAt));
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
    ...(audio
      ? { microsPerMinute: inputMicrosPerMillion }
      : { inputMicrosPerMillion }),
  };
  const prices = [organization, project, version, JSON.stringify(price)];
  const cost = (n: number) =>
    audio
      ? {
          microsNumerator: String(BigInt(n) * BigInt(inputMicrosPerMillion)),
          microsDenominator: 60,
          budgetMicros: count(
            Number((BigInt(n) * BigInt(inputMicrosPerMillion) + 59n) / 60n),
          ),
        }
      : amount(
          {
            inputMicrosPerMillion,
            cachedMicrosPerMillion: 0,
            outputMicrosPerMillion: 0,
          },
          n,
          0,
          0,
        );
  const maximum = (tokens: number) => cost(count(tokens, 1)).budgetMicros;
  const alive = (deadline: number) => {
    const now = Date.now();
    guard(now >= validFrom && now + 60000 < Math.min(expiresAt, deadline));
  };
  const receipt = (
    permit: SpendPermit,
    requestId: string,
    input: number,
    deadline: number,
    tokens: number,
    candidateCount: number | undefined,
    responseDigest?: string,
  ) => ({
    source: "direct-https",
    attempt: permit.id,
    binding: permit.requestDigest,
    model,
    ...(audio
      ? { samples: candidateCount, seconds: tokens, responseDigest }
      : kind === "embedding"
        ? { dimensions }
        : {
            maxCandidates,
            candidateCount,
            tokens,
            responseDigest,
            identity: requestId.startsWith("local:") ? "local" : "provider",
          }),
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
        `SELECT g.request_id,g.usage_receipt,g.receipt_digest,g.deadline FROM billing_spend.${table} g JOIN billing_spend.gateway_prices t USING(organization,project,version) JOIN billing_spend.attempts a ON a.id=g.attempt_id
 WHERE g.organization=$1 AND g.project=$2 AND g.version=$3 AND t.terms=$4::text::jsonb AND a.id=$5 AND a.permit=$6::text::jsonb AND a.status IN ('reserved','unknown') AND g.recorded_at IS NOT NULL`,
        [...prices, permit.id, JSON.stringify(permit)],
      )
    ).rows[0];
    guard(
      row &&
        (isRequestId(row.request_id) ||
          (kind === "rerank" && row.request_id === "local:" + permit.id)),
    );
    const saved = row.usage_receipt;
    record(saved);
    const candidateCount = audio
      ? count(saved.samples, 1)
      : kind === "rerank"
        ? count(saved.candidateCount, 1)
        : undefined;
    const tokens = config.ceiling(candidateCount ?? 1);
    const maximumMicros = maximum(tokens);
    guard(permit.maximumMicros === maximumMicros);
    const responseDigest = saved.responseDigest;
    if (kind === "rerank" || audio)
      guard(
        typeof responseDigest === "string" &&
          /^[0-9a-f]{64}$/.test(responseDigest),
      );
    const exact = receipt(
      permit,
      row.request_id,
      count(saved.input, 1),
      count(Number(row.deadline)),
      tokens,
      candidateCount,
      responseDigest as string | undefined,
    );
    guard(
      Object.keys(saved).length === Object.keys(exact).length &&
        Object.entries(exact).every(([k, v]) => saved[k] === v) &&
        digest(
          audio ? Object.fromEntries(Object.entries(exact).sort()) : exact,
        ) === row.receipt_digest &&
        (!expected || expected === row.receipt_digest),
    );
    guard(
      audio
        ? exact.input === tokens || exact.budgetMicros > maximumMicros
        : exact.input <= tokens || exact.budgetMicros > maximumMicros,
    );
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
  async function run<T>(grant: DirectGrant, work: (api: API) => Promise<T>) {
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
    const conflicts = new Set<string>();
    const receipts = new Map<string, string>();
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
          action.kind === kind &&
            action.route === model &&
            action.input &&
            typeof action.input === "object" &&
            Reflect.get(action.input, adapter) === dispatch,
        );
        alive(deadline);
        const prepared = config.prepare(action.input as I, apiKey);
        return {
          maximumMicros: maximum(prepared.tokens),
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
            prepared.binding,
          ]),
        };
      },
      async lookup(permit) {
        if (conflicts.delete(permit.id))
          return {
            ...permit,
            actualMicros: 0,
            outcome: "rejected",
            evidence: "audio-conflict:" + permit.id,
          };
        const expected = receipts.get(permit.id);
        guard(expected);
        receipts.delete(permit.id);
        return verify(permit, expected);
      },
    };
    async function dispatch(input: I) {
      const permit = currentSpendPermit();
      guard(
        permit &&
          permit.runId === runId &&
          permit.authorizationId === authorizationId,
      );
      const { id, scope, period, runId: run, authorizationId: auth } = permit;
      const prepared = config.prepare(input, apiKey);
      guard(
        permit.requestDigest ===
          digest([
            price,
            [scope, period, run, auth, id],
            deadline,
            prepared.binding,
          ]),
      );
      try {
        await client.transaction(async (sql) => {
          const result = await sql.query(
            `INSERT INTO billing_spend.${table}(attempt_id,organization,project,version,deadline${audio ? ",unit_key,audio_hash" : ""})
 SELECT a.id,t.organization,t.project,t.version,$7${audio ? ",$8,$9" : ""} FROM billing_spend.gateway_prices t,billing_spend.attempts a JOIN billing_spend.runs r ON r.run_id=a.run_id
 WHERE t.organization=$1 AND t.project=$2 AND t.version=$3 AND t.terms=$4::text::jsonb
 AND a.id=$5 AND a.permit=$6::text::jsonb AND a.status='reserved' AND r.status='active' FOR UPDATE OF r ${audio ? "ON CONFLICT (unit_key) WHERE released IS NULL DO NOTHING" : ""} RETURNING attempt_id`,
            [
              ...prices,
              id,
              JSON.stringify(permit),
              deadline,
              ...(audio ? [prepared.claim!.key, prepared.claim!.hash] : []),
            ],
          );
          if (audio && !result.rows.length) {
            const existing = await sql.query(
              "SELECT attempt_id FROM billing_spend.gateway_audio WHERE unit_key=$1 AND released IS NULL",
              [prepared.claim!.key],
            );
            if (existing.rows.length) conflicts.add(id);
          }
          guard(result.rows.length === 1);
        });
        guard(!prepared.signal?.aborted);
        alive(deadline);
        const result = await prepared.send(permit);
        guard(
          isRequestId(result.requestId) ||
            (kind === "rerank" && result.requestId === "local:" + permit.id),
        );
        const value = receipt(
          permit,
          result.requestId,
          result.input,
          deadline,
          prepared.tokens,
          prepared.candidateCount,
          result.responseDigest,
        );
        const hash = digest(
          audio ? Object.fromEntries(Object.entries(value).sort()) : value,
        );
        const saved = await client.query(
          `UPDATE billing_spend.${table} SET request_id=$2,usage_receipt=$3::text::jsonb,receipt_digest=$4,recorded_at=now() WHERE attempt_id=$1 AND request_id IS NULL RETURNING attempt_id`,
          [id, result.requestId, JSON.stringify(value), hash],
        );
        guard(saved.rows.length === 1);
        receipts.set(id, hash);
        guard(result.input <= prepared.tokens && !prepared.signal?.aborted);
        return result.value;
      } catch {
        throw new SpendBlocked("review");
      }
    }
    Object.defineProperty(dispatch, adapter, { value: true });
    const call = (input: I) => {
      const copy = Object.freeze({ ...input, [adapter]: dispatch }) as I;
      return spendCall({ kind, route: model, input: copy }, () =>
        dispatch(copy),
      );
    };
    return withSpendRun(policy, () => work(config.api(dispatch, call)));
  }
  return Object.freeze({ maximum, run, recover });
}
