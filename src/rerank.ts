import { prepareRanking } from "@absolutejs/rag/rerank";
import { count, digest, guard } from "./core";
import {
  buildDirect,
  record,
  isRequestId,
  type DirectPrice,
  type DirectOptions,
  type DirectGrant,
} from "./direct";
import type { Transport } from "./transport";

const model = "rerank-2";
const adapter = Symbol("voyage-rerank");
export type RerankPrice = DirectPrice & {
  model: typeof model;
  billing: "flat-voyage-rerank";
};
export type RerankOptions = DirectOptions & {
  price: RerankPrice;
  maxCandidates: number;
};
export type RerankGrant = DirectGrant;
export type RerankCandidate = {
  chunkId: string;
  chunkText: string;
  score: number;
};
export type RerankRequest = {
  model?: string;
  query: string;
  results: RerankCandidate[];
  topK: number;
  candidateTopK?: number;
  scoreThreshold?: number;
  signal?: AbortSignal;
};
type Rank = (input: RerankRequest) => Promise<RerankCandidate[]>;
type Api = {
  rerank: Rank;
  provider: { defaultModel: string; providerName: string; rerank: Rank };
};

export function buildRerankGateway(o: RerankOptions, send: Transport) {
  const { maxCandidates } = o;
  guard(
    o.price?.model === model &&
      o.price.billing === "flat-voyage-rerank" &&
      count(maxCandidates, 1) <= 1000,
  );
  function ceiling(n: number) {
    guard(count(n, 1) <= maxCandidates);
    return Math.min(600000, n * 16000);
  }
  const { maximum, run, recover } = buildDirect<
    RerankRequest,
    RerankCandidate[],
    Api
  >(o, {
    kind: "rerank",
    ceiling,
    adapter,
    maxCandidates,
    prepare(input, apiKey) {
      const {
        query,
        documents,
        ids,
        rank,
        topN,
        model: selected,
        scoreThreshold,
      } = prepareRanking(input, maxCandidates);
      guard(selected === undefined || selected === model);
      const signal = input.signal;
      guard(!signal?.aborted);
      const tokens = ceiling(documents.length);
      const body = JSON.stringify({
        model,
        query,
        documents,
        top_k: topN,
        truncation: false,
        return_documents: false,
      });
      guard(Buffer.byteLength(body) <= 4194304);
      return {
        tokens,
        candidateCount: documents.length,
        signal,
        binding: [body, ids, scoreThreshold, maxCandidates],
        async send({ id }) {
          const raw = await send(
            "/v1/rerank",
            { Authorization: "Bearer " + apiKey },
            body,
          );
          record(raw);
          const { payload, requestId } = raw;
          record(payload);
          guard(
            payload.model === model &&
              payload.error == null &&
              payload.results === undefined,
          );
          record(payload.usage);
          const used = count(payload.usage.total_tokens, 1);
          const identifiers = [
            requestId,
            payload.id,
            payload.request_id,
          ].filter((v) => v !== undefined);
          guard(
            identifiers.every((v) => isRequestId(v) && v === identifiers[0]),
          );
          const value = rank(payload.data);
          return {
            input: used,
            requestId: (identifiers[0] as string | undefined) ?? "local:" + id,
            value,
            responseDigest: digest(payload),
          };
        },
      };
    },
    api(_dispatch, call) {
      // RAG recognizes functions that already reserve their own Billing attempt.
      const rerank: Rank = async (input) => {
        if (Array.isArray(input.results) && input.results.length === 0)
          return [];
        return call(input);
      };
      Object.defineProperty(
        rerank,
        Symbol.for("@absolutejs/rag/spend-rerank/1"),
        { value: true },
      );
      return {
        rerank,
        provider: Object.freeze({
          defaultModel: model,
          providerName: "voyage",
          rerank,
        }),
      };
    },
  });
  return Object.freeze({
    maximumMicros: (candidates: number) => maximum(ceiling(candidates)),
    run,
    recover,
  });
}
