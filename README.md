# @absolutejs/ai-gateway

Run OpenAI text, [embeddings](#embeddings) or [Voyage reranking](#voyage-reranking) under a durable [Billing](https://github.com/absolutejs/billing/blob/main/docs/spend.md) budget in Bun. The gateway owns HTTPS dispatch and releases results after settlement. Text uses a fresh provider lookup. Embeddings and reranking require explicit direct receipt acceptance. See the [provider audit](docs/provider-audit.md) for all excluded routes.

## Before deployment

Install `@absolutejs/ai-gateway` and `@absolutejs/billing@0.27.0`. Use one Billing installation and a PostgreSQL primary. Apply `gatewaySchemaSql()` as a migration. It includes Billing's default schema. Configure the shared scope and period in an administrator path. The SQL client must expose query and transaction as in [the PostgreSQL test](tests/gateway.test.ts), commit before returning and bound query and connection timeouts.

**Text privacy.** The text route requires stored responses. OpenAI documents [at least 30 days of application-state retention](https://developers.openai.com/api/docs/guides/your-data) for stored Responses. Use only an approved project with storage enabled. Do not enable this route under zero data retention. Request and response text stay out of gateway ledger rows. Restrict access to credentials, digests, receipt IDs and usage data.

**Text pricing.** Approve a project-specific, versioned USD contract covering the pinned model, default tier, cached input and all reasoning as output. Rates are integer microdollars per million tokens. Reject tiered pricing, extra fees, uncertain terms, unsupported caching or any account where this formula is insufficient. The provider must honor the terms for requests admitted during the validity window. Never derive rates or approval from the requester. Expiry and validity use Unix milliseconds. Require more than 60 seconds remaining at dispatch.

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

## Voyage reranking

Apply gatewaySchemaSql() again to add billing_spend.gateway_reranks. Configure a shared Billing budget and a separate run grant as above. A trusted host must bind the key to the approved Voyage account. The organization and project identify the host's credential mapping. Voyage receives only the server-side bearer key and the ranking request. Use an immutable price version for flat USD input pricing with no unaccounted fees, credits or discounts.

```ts
import { createRerankGateway } from "@absolutejs/ai-gateway";
import { applyRAGReranking } from "@absolutejs/rag";

const gateway = createRerankGateway({
  client, apiKey, organization, project, maxCandidates: 20,
  receipt: "accept-direct-https", budgetRounding: "ceil-per-attempt",
  price: {
    project, organization, model: "rerank-2", currency: "USD",
    billing: "flat-voyage-rerank", inputMicrosPerMillion,
    approvedBy, termsId, version, validFrom, expiresAt,
  },
});
const ranked = await gateway.run(grant, ({ provider }) =>
  applyRAGReranking({
    reranker: provider,
    input: { query, results, queryVector: [], candidateTopK: 20, topK: 5 },
  }),
);
```

The standalone callback also exposes rerank(input). Use RAG 0.34 for the managed retrieval integration. Supply previously retrieved candidates and keep embedding or other paid work in separate authorized runs. The gateway sends only the query and selected chunk texts, disables truncation and binds the ordered IDs and score threshold locally. Select up to maxCandidates (1 through 1,000). Empty sets make no request. For N submitted documents, gateway.maximumMicros(N) reserves the lesser of 16,000 × N and 600,000 tokens at the approved rate. The provider enforces token lengths, including the 4,000-token query limit. Reducing topK alone does not reduce spend. Pre-chunk long documents.

Direct evidence requires a trusted database and trusted HTTPS. There is no independent provider lookup. A receipt binds the attempt, exact request digest, digest of the parsed response, usage and cost. It stores neither raw text nor scores. When no provider ID is supplied, identity is local and the receipt uses the attempt ID. Provider IDs must be unique when present. A malformed response, lost reply or conflicting identity fences spending for review. Stop the old worker before using recover(permit) with the original configuration. Recovery rechecks a saved receipt only. Never replay a lost request or infer zero spend.

## Managed PDF recognition

In 0.4, apply `gatewaySchemaSql()` again before enabling OCR. This adds page claims and preserves existing calls. Install Poppler and util-linux on Linux. Run an offline PDF fixture in the worker image. Use a stable tenant ID from the authenticated host and one gateway per mode. Set explicit positive limits up to 1,000 pages, 16 MiB file and 16 MiB aggregate UTF-8 output. Keep worker concurrency low and use OS resource limits.

```ts
const gateway = createOCRGateway({
  ...account, client, tenant, mode: "page",
  storage: "accept-openai-retention", zeroDataRetention: false,
  budgetRounding: "ceil-per-attempt",
  price: approvedMultimodalPrice,
  maxPages: 25, maxFileBytes: 8_388_608, maxOutputBytes: 1_048_576,
  outputs: protectedStore
})
const result = await gateway.extract(grant, { data })
const restored = await gateway.resume({ data })
```

Use an independently approved price version with `billing: "flat-multimodal"` covering all text, image and PDF inputs at the approved flat rates. The pinned model, output cap, rounding and other price fields follow the text route. Reserve the full context input ceiling plus the granted output cap for each attempt. Configure the Billing period under `ocrBudgetScope(tenant, mode)` and match grant.scope. Approve a specific file and mode server-side. Page mode preserves native text and appends recognition of pages flagged by the renderer, so mixed pages can repeat text. Whole-PDF mode sends the original once under its own budget, including hidden content and metadata. [PDF input](https://developers.openai.com/api/docs/guides/file-inputs) can include embedded text and page images. [Stored Responses retention](https://developers.openai.com/api/docs/guides/your-data) requires explicit approval for these data. Zero-retention deployments are blocked.

Provide durable, access-controlled, encrypted storage with idempotent asynchronous save(key, text) and load(key) returning text or null. Use tenant isolation, bounded reads, retention and deletion controls. Gateway persists digests and spend evidence without PDF bytes or transcription. A verified lookup must settle before delivery. A failed protected save is recoverable by resume while the [stored response](https://developers.openai.com/api/reference/resources/responses/methods/retrieve) remains available under the original price configuration. Cached text must match the ledger digest. Resume can read and repair protected storage but cannot submit a paid request.

After interruption, fence the old worker. Inspect Billing attempts and run status. Use gateway.recover(permit) for independent evidence and Billing reviewSpendRun for unresolved reservations. Never infer rejection from a timeout. If the response ID is lost, reconcile against authoritative external records. For an unusable, expired or truncated result, an authorized operator may call gateway.release(attemptId, {operator, reason}) after settlement or review. This retains the old receipt and retires its claim. Supply a new run and authorization to extract remaining pages. Do not release claims while workers are active. Hosts enforce operator authorization. Do not put document contents in review reasons.

## Transcription in 0.5

Apply gatewaySchemaSql again on your PostgreSQL primary. Configure an independent period budget under transcriptionBudgetScope(tenant, mode) for each authenticated tenant and mode. The host must authorize each exact source hash. Keep immutable, expiring operator approvals for the provider organization, project and terms.

```ts
const gateway = createTranscriptionGateway({
  ...account, client, tenant, mode: "upload",
  maxFileBytes: 8_388_608, maxSeconds: 180, maxOutputBytes: 262_144,
  price: { ...approval, model: "gpt-transcribe", currency: "USD",
    billing: "ceil-seconds-per-file", microsPerMinute: approvedRate },
  receipt: "accept-direct-https", budgetRounding: "ceil-per-attempt",
  outputs: protectedTranscriptStore
})
const result = await gateway.transcribe({ ...grant, sha256 }, { data })
```

Use this route only for [duration-based pricing](https://developers.openai.com/api/docs/models/gpt-transcribe) under independently verified terms covering every charge, with each request billed by whole seconds rounded up. Maximum allowances use actual decoded samples. Each receipt stores the exact microdollar numerator and denominator and rounds up only for the budget. Require an authenticated, unique request ID and [duration usage](https://developers.openai.com/api/reference/resources/audio/subresources/transcriptions/methods/create) matching the submitted samples. Token-only replies cannot establish duration. Missing evidence, inconsistent counts or interrupted delivery stop further work. Actual overruns remain recorded for review. There is no automatic retry.

Upload mode uses Documents 0.3 on Linux with FFmpeg, ffprobe and prlimit. Use isolated low-concurrency workers. At most 32 MiB of input, 600 seconds of decoded audio and 4 MiB aggregate text are permitted. No video or file metadata is sent. Up to ten independent 60-second chunks use sequential non-overlapping sample ranges. A word can straddle the boundary. Times are chunk positions, not word alignments.

Turn mode accepts raw mono 16 kHz s16le PCM up to 60 seconds. Bind the grant to the exact turnId and sha256 of these bytes. Use Voice OpenAI Whisper 0.2 for buffered turns or RAG 0.36 for uploads. Each gateway operation owns its Billing run. Do not nest it in an existing spend run.

Store transcripts under tenant isolation in encrypted, durable storage with bounded load(key) and idempotent save(key, text). Retain the original source privately for recovery. Use resume({data, turnId}) to read verified transcripts without dispatch. Never log speech, transcripts or credentials. A lost transcript cannot be reconstructed from its digest. Fence interrupted workers, use recover(permit) for existing direct evidence, and resolve unknown attempts with Billing reviewSpendRun using authoritative records. Only after verified resolution may an authorized operator release(attemptId, {operator, reason}) and give a fresh grant to transcribe. Completed chunks are reused. Grant a different turn ID only for genuinely different work.

### Decoder readiness

Release checks use Ubuntu 24.04 with FFmpeg 6.1. Test the final worker image before admission with `bun scripts/verifyAudio.mjs` from this checkout. The probe decodes one-second and 61-second synthetic files and checks exact sample counts without contacting a provider. The subprocess has a 512 MiB address-space limit. System library mappings and threads count toward that limit even when physical memory usage is low. Keep the limit in force. If the probe fails, block file uploads and inspect the tool and exit status. Turn mode uses canonical PCM and does not invoke the decoder.

## Durable image and video jobs in 0.6

Reapply gatewaySchemaSql before enabling workers. Keep provider credentials and all Gateway methods on the trusted server. No hosted model is enabled by default. A duration estimate, local abort or model name alone cannot establish an enforceable maximum.

1. Configure a Billing provider budget in billing_spend for mediaBudgetScope(tenant, kind) and each period. Use a stable provider account identifier and a versioned route. Keep that route available until all its jobs finish.
2. Serialize the exact input including all options, prompt and immutable source bytes. Put it in protected storage at mediaInputKey(tenant, kind, inputHash) using lowercase SHA-256 of those bytes. Inputs are limited to 16 MiB. Require encrypted tenant isolation, retention, bounded reads and immutable idempotent saves. Do not include mutable references.
3. Create one createMediaGateway per tenant, kind, account and route. The trusted adapter must authorize the entire binding against independent host approval at enqueue and again before submission. Pin model, prices, provider account, authorization, period, input hash, maximumMicros and absolute deadline in Unix milliseconds within 24 hours. Return false unless the provider enforces both cost and deadline. Submit once without transport retries. Return providerId and requestDigest. Respect AbortSignal and reject stale requests even if a worker was suspended.
4. Call enqueue with the MediaGrant from your authorization service. Both jobId and authorizationId are single use per tenant. Client disconnects do not cancel jobs. In a supervised worker poll pending() and call tick(jobId) with bounded concurrency and backoff. Each tick advances one stage. Surface review jobs through inspect(jobId) and monitor billing_spend.gateway_media for stalled or reviewed jobs. Avoid logging grants or private media.
5. Adapter lookup must independently verify the original ticket, input, account and model. Return running or a terminal status with verified actualMicros, a stable evidence reference and the SHA-256 outputHash for success. Explicit cancel(jobId) records intent. Cancellation must be idempotent and lookup must still report any charge. Missing or mismatched evidence retains the reservation. A crash during submission without a saved ticket holds it until the deadline, then requires review.
6. After settlement, download only the authenticated output for the ticket, enforcing the byte limit while streaming (8 MiB image, 32 MiB video). Store and read back using the supplied opaque key. Grant access to inspect(jobId).outputKey only after host authentication and authorization. A storage failure leaves the job settled. Retry retrieval with tick. To retire an irrecoverable result use resolve(jobId, actualMicros, { actor, reason, evidence }) with the unchanged verified charge. For uncertain spend use the same operator-only method after external reconciliation. Further generation always needs a new job and authorization.

## Replicate fixed-output workers in 0.7

Reapply `gatewaySchemaSql()` before starting workers. Use only with binding operator-approved account terms covering the entire cost of one output, including all fees, with no possible additional charge for the request. A public price page or an estimated duration is insufficient. Keep other models on deny. The model is pinned by official API name. Replicate controls the underlying model revision.

The adapter accepts a single text prompt. Image requests use `black-forest-labs/flux-1.1-pro` with PNG output. Video requests use `minimax/video-01-director` with MP4 delivery. Set separate account approvals, encryption keys and budgets. Keep operator credentials and the approval API on the server. Never let an untrusted caller supply terms, actor, account, period, grant, job ownership or tenant.

```ts
import { createReplicateMediaGateway, mediaBudgetScope } from "@absolutejs/ai-gateway"
import { createProviderBudget } from "@absolutejs/billing/provider-budget"

// terms, limits and actor come from the authenticated host.
const jobs = createReplicateMediaGateway({
  client, tenant, apiToken, terms, blob, encryptionKey
})
const kind = terms.model === "black-forest-labs/flux-1.1-pro" ? "image" : "video"
await createProviderBudget(client, "billing_spend").configure({
  scope: mediaBudgetScope(tenant, kind), period, maxMicros, maxRequests
})
const grant = await jobs.approve({
  jobId, authorizationId, period, actor, prompt, deadline
})
await jobs.enqueue(grant)
// In a separately supervised process with the same configuration
await jobs.runWorker({ signal: shutdownSignal, intervalMs: 2000, onError: alertOperator })
```

- Populate ReplicateTerms with account username, accountType (user or organization), model, contractId, approvedBy, UTC millisecond validFrom and expiresAt, USD currency, billing set to `binding-single-output-all-inclusive` and the contract's exact positive integer fixedMicros. Use a deadline more than six seconds ahead, within the next day and the terms. Revise the contract ID on changes. Continue running each prior worker configuration until it drains. The local deadline governs dispatch and cancellation requests. The provider receives a relative Cancel-After timeout. Neither timeout establishes zero cost.
- Supply a private @absolutejs/blob store with bounded put and getStream operations and a stable secret 32-byte key from a key manager. Configure storage retention and backups, preserve keys through retrieval, and limit database, worker and storage access. Prompts and files use AES-256-GCM with tenant and route separation. PostgreSQL carries approvals, identifiers, terms and digests. The provider receives plaintext. Never store credentials in terms or logs.
- One worker processes jobs serially. Allow it to finish an active tick on shutdown. Alert on worker failures, review and retrieval errors. Inspect pending work on restart. Use job-level authorization before cancel, inspect, readOutput or operator-only resolve. A canceled prediction or missing evidence requires reconciliation. An interrupted submission without a durable provider ID is never sent again.
- The charge is a calculation under the binding contract after a separate authenticated prediction lookup verifies the exact model, prompt, options, ID and single output reference. It is not an invoice returned by Replicate. A completed charge survives file expiry. Downloads verify the reference again, enforce HTTPS delivery origins and byte limits, then check the encrypted file by digest. After storage use `await jobs.readOutput(jobId)`. Treat bytes as untrusted media. If retrieval becomes impossible, resolve with the unchanged charge and audited evidence. Replacement requires a new job ID and fresh approval.

See [Replicate API](https://replicate.com/docs/reference/http/), [billing](https://replicate.com/docs/topics/billing) and [retention](https://replicate.com/docs/topics/predictions/data-retention).

## Health in 0.8

`@absolutejs/ai-gateway/health` has checks for `@absolutejs/health`. Nothing
to wire: every gateway records its providers' answers and its store's.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAIGatewayHealthChecks } from "@absolutejs/ai-gateway/health";

const checker = createHealthChecker({ checks: createAIGatewayHealthChecks() });
```

A failed call still blocks its spend for review, and its error still says
only that it failed, since a provider's answer may echo the request. The kind
rides on the error as `aiGatewayFailure`, and the checks say why:

- `ai_gateway_providers` judges OpenAI, Voyage and Replicate each by itself.
  A refused key (401), a key without access (403), a missing model (404) or a
  used-up quota (OpenAI's `insufficient_quota` 429, Replicate's 402) fails at
  once. Rate limits, timeouts and outages warn, and fail after 3 in a row or
  half of at least 5. A refused request (another 4xx) is about the request
  and counts only when it keeps happening. The caller cancelling counts as
  neither.
- `ai_gateway_store` judges the PostgreSQL client behind spend receipts. A
  refused login, a missing `billing_spend` table or a role without access
  fails at once. The gateway's own refusals inside a transaction are policy,
  not the store.

Messages name providers, store operations and outcome kinds only: never a
prompt, key or response.
