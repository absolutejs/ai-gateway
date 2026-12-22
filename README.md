# @absolutejs/ai-gateway

Run a single-user-text OpenAI Responses request under a durable [Billing](https://github.com/absolutejs/billing/blob/main/docs/spend.md) budget in Bun. The gateway owns the HTTPS request, checks a fresh provider lookup and releases text after settlement. See the [provider audit](docs/provider-audit.md) for all excluded routes.

## Before deployment

Install `@absolutejs/ai-gateway` and `@absolutejs/billing@0.27.0`. Use one Billing installation and a PostgreSQL primary. Apply `gatewaySchemaSql()` as a migration. It includes Billing's default schema. Configure the shared scope and period in an administrator path. The SQL client must expose query and transaction as in [the PostgreSQL test](tests/gateway.test.ts), commit before returning and bound query and connection timeouts.

**Privacy.** The gateway requires stored responses. OpenAI documents [at least 30 days of application-state retention](https://developers.openai.com/api/docs/guides/your-data) for stored Responses. Use only an approved project with storage enabled. Do not enable this route under zero data retention. Request and response text stay out of gateway ledger rows. Restrict access to credentials, digests, receipt IDs and usage data.

**Pricing.** Approve a project-specific, versioned USD contract covering the pinned model, default tier, cached input and all reasoning as output. Rates are integer microdollars per million tokens. Reject tiered pricing, extra fees, uncertain terms, unsupported caching or any account where this formula is insufficient. The provider must honor the terms for requests admitted during the validity window. Never derive rates or approval from the requester. Expiry and validity use Unix milliseconds. Require more than 60 seconds remaining at dispatch.

```ts
import { createAIGateway, model } from "@absolutejs/ai-gateway";
import { createProviderBudget } from "@absolutejs/billing/provider-budget";

// Trusted administrator path, once per shared budget.
await createProviderBudget(client, "billing_spend").configure({
  scope, period, maxRequests: 100, maxMicros: 10_000_000,
});

const gateway = createAIGateway({
  client, apiKey, project, organization,
  storage: "accept-openai-retention", zeroDataRetention: false,
  budgetRounding: "ceil-per-attempt",
  price: {
    project, organization, model, currency: "USD",
    tier: "default", billing: "flat-text-only",
    approvedBy, termsId, version, validFrom, expiresAt,
    inputMicrosPerMillion, cachedMicrosPerMillion, outputMicrosPerMillion,
  },
});

const maxOutputTokens = 512;
const maximum = gateway.maximumMicros(maxOutputTokens);
if (maximum > authorizedMicros) throw Error("Insufficient authorized budget");
const text = await gateway.run({
  scope, period, runId, authorizationId, expiresAt: grantExpiry,
  maxRequests: 1, maxMicros: authorizedMicros, maxOutputTokens,
}, ({ generate }) => generate({input: userText, maxOutputTokens}));
```

A grant is permission for the host callback to submit up to the configured number of distinct attempts. Use one request per grant for one-shot operations and reuse the original run and authorization IDs on duplicate submissions. Do not issue fresh IDs on timeout. A second intentional call inside a multi-request grant is a separate charge. The callback can also consume `provider.stream({model, messages: [{role:"user",content:userText}], maxTokens:512})` inside the run using AI 0.13. It emits buffered text and done after verification. Only one user string up to 128,000 UTF-8 bytes is supported. No provider tools, other modalities, live token streaming or automatic fallback. Use the raw AI context setting `false` for this restricted provider. Keep the callback and API key inside an isolated trusted service. Block direct paid egress from application workers. This library cannot stop unrelated code using its own credentials.

## Accounting and recovery

Reserve the full context at the uncached rate plus the requested output limit at the output rate. For example, at hypothetical rates of 750,000 and 4,500,000 micros per million, a 32-token output cap reserves 300,144 micros even for a short prompt. The verified receipt counts cached input separately and counts reasoning once inside output. Store exact trillionths of USD and round each attempt upward to integer micros only for budget accounting. Never use rounded reservations or settlements as customer invoices.

PostgreSQL stores immutable price versions in billing_spend.gateway_prices and single-use dispatch records in billing_spend.gateway_calls. Join attempt_id to billing_spend.attempts.id. A fresh GET must match the stored response ID, metadata binding, pinned settings and terminal usage. A verified refusal or output-limit stop charges usage and withholds partial text. Uncertain outcomes retain the reservation and fence the run. There is no automatic POST retry.

Fence the old worker first. For each unknown or abandoned attempt with a persisted response ID, reconstruct the gateway with the original terms and call `gateway.recover(permit)` using the exact stored permit. Supply the results and audited operator evidence to Billing's `reviewSpendRun`. Recovery can read expired price versions. It cannot launch generation. If a crash lost the response ID, or evidence expired or disagrees, keep the hold until independently reconciled through Billing. Never assume no charge. A fresh authorization is required for further work.

Run `absolute-doctor --ai-gateway --production` with Doctor 0.58 or later. Use `bun run build`, `bun run check:package` and `bash scripts/postgres.sh` for offline provider fixtures and a temporary PostgreSQL instance.

## Embeddings

Reapply `gatewaySchemaSql()` before enabling this route. Configure the shared budget as above. Use one Billing installation with RAG 0.33.1 or newer. Give each embedding price its own immutable version. Approve flat USD input pricing for one project and model with no extra fees or stepped rates. The model names are provider aliases. Do not use the route if the provider cannot honor these limits for the entire approval window.

```ts
import { createEmbeddingGateway } from "@absolutejs/ai-gateway";
import { resolveRAGEmbeddingProvider } from "@absolutejs/rag";

const gateway = createEmbeddingGateway({
  client, apiKey, organization, project,
  receipt: "accept-direct-https",
  budgetRounding: "ceil-per-attempt",
  dimensions: 1536,
  price: {
    organization, project, model: "text-embedding-3-small",
    billing: "flat-embedding-input", currency: "USD",
    inputMicrosPerMillion, termsId, version, approvedBy, validFrom, expiresAt,
  },
});
if (gateway.maximumMicros > authorizedMicros) throw Error("Insufficient budget");
const vector = await gateway.run({
  scope, period, runId, authorizationId, expiresAt: grantExpiry,
  maxRequests: 1, maxMicros: authorizedMicros,
}, ({ provider }) => resolveRAGEmbeddingProvider(provider).embed({ text }));
```

Use the callback's `embed({ text })` for standalone calls. Pass `provider` as the collection embedding provider inside the run. Await all work there. Each uncached embedding reserves once. Reranking, extraction and other providers need their own authorization. Choose 1–1,536 dimensions for small or 1–3,072 for `text-embedding-3-large`. Match the index dimension and re-embed into a fresh index when changing model or size.

The gateway sends one string per request, capped locally at 128,000 bytes. It reserves the full [8,192-token provider limit](https://developers.openai.com/api/reference/resources/embeddings/methods/create) and relies on OpenAI to enforce token length. Chunk inputs before calling. At $0.02 per million input tokens, the maximum rounds up to 164 microdollars. Approve your own account terms.

The HTTPS response is the evidence source. There is no independent provider lookup. The database must be trusted. The gateway saves a request ID, usage, exact cost and binding digest without storing input text or vectors. Restrict ledger writes and protect backups. A lost reply, duplicate ID or malformed response holds spend for review. Never retry automatically. After fencing the worker, use `gateway.recover(permit)` with the original configuration to recheck a recorded receipt for audited Billing review. Missing evidence requires independent reconciliation. Recovery cannot regenerate the vector. A new call needs a new authorization after review.
