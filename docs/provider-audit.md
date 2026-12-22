# Provider admission audit

This is the 0.1 decision record for [AI 0.13](https://github.com/absolutejs/ai/tree/c332b7c0/src/ai), [RAG 0.33](https://github.com/absolutejs/rag/tree/2ed07170/src/providers), [Voice 0.1](https://github.com/absolutejs/voice/tree/83e7c427/src) and [its 17 adapters](https://github.com/absolutejs/voice-adapters/tree/cdd802d1). The decision concerns the gateway. Installing it does not intercept other transports. Denial means the reviewed integration lacks a verified combination of enforceable maximum, exclusive dispatch and retrievable settlement. Vendors may offer additional contracts. All unlisted routes are denied.

## Text and media

| Route | Evidence and decision |
| --- | --- |
| OpenAI Responses, gateway-owned | **Conditional.** Pin [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini) to gpt-5.4-mini-2026-03-17. Reserve the full 400,000-token context as input plus the requested output cap of 16–128,000. Require approved flat default-tier terms. Use [stored retrieval](https://developers.openai.com/api/reference/resources/responses/methods/retrieve) and verify the response ID, attempt metadata, settings, status and usage before releasing text. [Storage acceptance](https://developers.openai.com/api/docs/guides/your-data) is mandatory. |
| OpenAI chat, direct Responses, capacity APIs, images, audio | Deny. Only the fixed text body uses the gateway permit. Other [billable modalities and tools](https://developers.openai.com/api/docs/pricing) need separate limits and receipt checks. |
| Anthropic messages and OCR | Deny. [Server tools can exceed a single token limit](https://platform.claude.com/docs/en/api/python/messages/create). No independently verified final lookup is wired. |
| Gemini text, image, extraction and embeddings | Deny. [Usage metadata](https://ai.google.dev/api/generate-content) in a successful reply cannot resolve lost replies by itself. Bound all candidates, thinking and media before adding a route. |
| OpenRouter HTTP and SDK | Deny. [Generation lookup](https://openrouter.ai/docs/api/api-reference/generations/get-generation) is promising. Require pinned upstream routing and costs, disabled fallback and SDK retries, and response identity recovery. |
| Replicate predictions, uploads, images and video | Deny. [Prediction deadlines](https://replicate.com/docs/topics/predictions/create-a-prediction) do not establish a maximum price across arbitrary models, hardware or outputs. Require final billable units by prediction ID. |
| Alibaba, DeepSeek, Google compatibility endpoint, Meta, Mistral, Moonshot, xAI and arbitrary OpenAI-compatible hosts | Deny individually. The shared protocol cannot establish the receiving account, price, caps or final receipt for any of these destinations. This applies to embedding aliases as well. |
| Ollama, custom providers, proxies, remote images and tools | Deny. Explicitly trusted offline work belongs in Billing's local scope. A client-selected endpoint or model name cannot establish zero cost. |

## Retrieval

Gateway 0.2 adds one conditional exception for [OpenAI embeddings](https://developers.openai.com/api/reference/resources/embeddings/methods/create). Require explicit direct HTTPS receipt acceptance. One string, one approved model, an explicit dimension and a reservation for 8,192 tokens. Only the gateway can save the response usage and request ID. Independent retrieval remains unavailable. Fence missing or invalid evidence for review. See the [usage guide](../README.md#embeddings). Other direct adapters, OCR, transcription and reranking remain excluded. The [embedding adapters](https://github.com/absolutejs/rag/blob/2ed07170/src/providers/embeddingProviders.ts) would need batch, model and input limits and a durable usage lookup. [Extractors](https://github.com/absolutejs/rag/blob/2ed07170/src/providers/extractorProviders.ts) also need independent page, media or duration bounds. For [Cohere](https://docs.cohere.com/reference/rerank), [Voyage](https://docs.voyageai.com/docs/faq) and [Jina](https://jina.ai/reranker), validate actual billable units across query and document sets, truncation and chunks. No final per-attempt reader was established here. Treat custom rankers and embedding callbacks as unknown.

## Voice

All 19 factories are denied. A future session permit must cover every send, reconnect, buffered close, fallback, concurrent channel and late provider event. A local close timeout cannot prove the provider stopped billing.

| Adapters | Missing proof or next check |
| --- | --- |
| [AssemblyAI](https://www.assemblyai.com/docs/faq/how-does-universal-streaming-session-based-pricing-work), [Deepgram](https://developers.deepgram.com/docs/using-logs-usage), Gladia, [Soniox](https://soniox.com/pricing), [Speechmatics](https://docs.speechmatics.com/administration/billing) | Enforce billed session or audio duration upstream. Match final records to every stream, including reconnects. Usage logs alone are insufficient. |
| Azure STT and TTS, [Google Speech REST and streaming](https://cloud.google.com/speech-to-text/pricing), OpenAI Whisper | Verify recognition channels, billed rounding, synthesis input and close-time uploads independently. Both Google factories need separate authorization. |
| [OpenAI Realtime](https://developers.openai.com/api/docs/pricing), Gemini Live | Require a total ceiling across all turns, audio, history and generated tokens. |
| [Cartesia](https://docs.cartesia.ai/get-started/overview), [ElevenLabs](https://elevenlabs.io/docs/help-center/account/general/have-characters-changed), Neets, [PlayHT](https://docs.play.ht/reference/api-rate-limits), [Rime](https://docs.rime.ai/docs/identifiers), [Smallest](https://docs.smallest.ai/overview/administration/subscription-plans) | Establish the exact provider billing unit, model multiplier, buffered synthesis and receipt for every submission. No complete guarantee verified, including for Neets where documentation was inconclusive. |
| [LMNT](https://docs.lmnt.com/) | Vendor reports shutdown. Keep the package available for migration and warn in Doctor. |

For every addition, demonstrate rejection before sending over budget, concurrent claim fencing, exact request binding, no implicit retries, receipt recovery after a restart, tamper rejection and overrun review. This audit uses documentation, source review and synthetic fixtures. No vendor account or paid traffic was used.

## Reranking review for Gateway 0.3

This decision supersedes the earlier retrieval exclusion only for the gateway-owned Voyage route. The existing RAG vendor clients use separate transports. Hardening those clients does not admit them to a managed run.

| Provider | Decision and evidence |
| --- | --- |
| Voyage | Admit only [rerank-2](https://docs.voyageai.com/reference/reranker-api) with explicit direct evidence acceptance and trusted flat terms. [Usage](https://docs.voyageai.com/docs/pricing) counts the query for every candidate. Enforce the documented query-document and total ceilings through the provider with truncation disabled. Validate the returned model, usage and ranked indices. Use the single-use attempt identity when no provider ID exists. Recovery needs a committed receipt. |
| Cohere | Deny. The [pricing rules](https://cohere.com/pricing) count chunks toward search units. The [API](https://docs.cohere.com/reference/rerank) also describes document truncation and model-dependent usage. A candidate count alone cannot prove the billable unit ceiling for the existing adapter. |
| Jina | Deny. [Jina](https://jina.ai/en-US/reranker) describes token pricing and automatic chunking. A context length alone does not bound the total charged across chunks. |

These findings use public contracts and offline fixtures. No live reranker traffic or paid provider tests were used.
