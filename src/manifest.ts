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
      "Use gatewaySchemaSql and createAIGateway to admit pinned, stored OpenAI text responses through Billing, reserve a maximum and retrieve final usage. Requires PostgreSQL, an approved price and server-side credentials.",
  },
  settings: Type.Object({}),
  wiring: [],
});
