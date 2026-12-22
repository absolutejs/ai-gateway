import { defineManifest } from "@absolutejs/manifest";
import { Type } from "typebox";
export const manifest = defineManifest<Record<never, never>>()({
  contract: 2,
  identity: {
    name: "@absolutejs/ai-gateway",
    category: "ai",
    docsUrl: "https://github.com/absolutejs/ai-gateway",
    tagline: "Bound and verify provider spending.",
    description:
      "Use gatewaySchemaSql and createAIGateway to admit pinned, stored OpenAI text responses through Billing, reserve a maximum and retrieve final usage. Use createEmbeddingGateway with direct HTTPS receipt approval for OpenAI small or large embeddings and RAG 0.33.1+. Use createRerankGateway for bounded Voyage rerank-2 with local or provider-identified direct receipts. Use createOCRGateway with ocrBudgetScope and a protected output store for rendered pages or a separately approved whole PDF. Use createTranscriptionGateway for duration-verified recorded media and PCM turns with separate scopes and protected storage. Use createReplicateMediaGateway for single-output FLUX 1.1 Pro or MiniMax Video 01 Director under binding account terms, with encrypted Blob storage and runWorker. Use createMediaGateway with a trusted bounded host adapter, durable workers and protected media storage for images and video. Requires PostgreSQL, an approved price and server-side credentials.",
  },
  settings: Type.Object({}),
  wiring: [],
});
