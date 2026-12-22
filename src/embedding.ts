import type { Transport } from "./transport";
import {
  guard,
  count,
  type GatewayOptions,
  type Price,
  type RunGrant,
} from "./core";
import { buildDirect, isRequestId, record } from "./direct";
const adapter = Symbol.for("@absolutejs/rag/embedding-adapter/1");
const limits = {
  "text-embedding-3-small": 1536,
  "text-embedding-3-large": 3072,
} as const;
const tokens = 8192;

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
  const { dimensions, organization, project } = o;
  const model = o.price?.model;
  guard(
    typeof model === "string" &&
      Object.hasOwn(limits, model) &&
      count(dimensions, 1) <= limits[model] &&
      o.price.billing === "flat-embedding-input",
  );
  const {
    maximum,
    run: runDirect,
    recover,
  } = buildDirect(o, {
    kind: "embedding",
    ceiling: () => tokens,
    adapter,
    dimensions,
    prepare(input: Input, apiKey) {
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
      const encoded = JSON.stringify({
        model,
        input: text,
        dimensions,
        encoding_format: "float",
      });

      return {
        binding: encoded,
        tokens,
        signal,
        async send({ id }) {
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

          return { ...result, value: result.vector };
        },
      };
    },
    api(dispatch, embed) {
      const provider = Object.freeze({
        embed: dispatch,
        defaultModel: model,
        dimensions,
        cacheNamespace: "openai/" + model + "/" + dimensions,
      });
      return { provider, embed };
    },
  });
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
    return runDirect(grant, work);
  }
  return Object.freeze({ run, recover, maximumMicros: maximum(tokens) });
}
