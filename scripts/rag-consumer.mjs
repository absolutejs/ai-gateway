import { test, mock, expect } from "bun:test";
import { EventEmitter } from "node:events";
let calls = 0,
  stored;
mock.module("https", () => ({
  request(opts, cb) {
    calls++;
    return Object.assign(new EventEmitter(), {
      end(body) {
        const r = Object.assign(new EventEmitter(), {
          complete: true,
          statusCode: 200,
          headers: {
            "content-type": "application/json",
            "x-request-id": "req_test12345",
          },
        });
        cb(r);
        if (opts.path === "/v1/audio/transcriptions") {
          expect(Buffer.isBuffer(body)).toBe(true);
          expect(body.length).toBe(Number(opts.headers["Content-Length"]));
          expect(body.includes(Buffer.from("RIFF"))).toBe(true);
          r.headers["x-request-id"] = "req_transcription_" + calls;
          r.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                text: "recognized",
                usage: { type: "duration", seconds: 1 },
              }),
            ),
          );
          r.emit("end");
          return;
        }
        if (opts.path.startsWith("/v1/responses")) {
          if (body) stored = JSON.parse(body);
          const id = "resp_packed";
          const payload = body
            ? { id }
            : {
                ...stored,
                id,
                object: "response",
                error: null,
                status: "completed",
                previous_response_id: null,
                usage: {
                  input_tokens: 20,
                  output_tokens: 1,
                  input_tokens_details: { cached_tokens: 0 },
                  output_tokens_details: { reasoning_tokens: 0 },
                  total_tokens: 21,
                },
                output: [
                  {
                    type: "message",
                    role: "assistant",
                    status: "completed",
                    content: [{ type: "output_text", text: "verified" }],
                  },
                ],
              };
          r.emit("data", Buffer.from(JSON.stringify(payload)));
          r.emit("end");
          return;
        }
        const req = JSON.parse(body);
        if (opts.path === "/v1/rerank") {
          expect(opts.hostname).toBe("api.voyageai.com");
          expect(req).toEqual({
            model: "rerank-2",
            query: "query",
            documents: ["alpha", "beta"],
            top_k: 1,
            truncation: false,
            return_documents: false,
          });
          r.emit(
            "data",
            Buffer.from(
              JSON.stringify({
                model: req.model,
                data: [{ index: 1, relevance_score: 0.8 }],
                usage: { total_tokens: 8 },
              }),
            ),
          );
          r.emit("end");
          return;
        }
        r.emit(
          "data",
          Buffer.from(
            JSON.stringify({
              model: req.model,
              object: "list",
              usage: { prompt_tokens: 5, total_tokens: 5 },
              data: [
                {
                  index: 0,
                  object: "embedding",
                  embedding: Array(req.dimensions).fill(0.5),
                },
              ],
            }),
          ),
        );
        r.emit("end");
      },
    });
  },
}));
test("one adapter one attempt", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { createProviderBudget } =
    await import("@absolutejs/billing/provider-budget");
  const { resolveRAGEmbeddingProvider, applyRAGReranking } =
    await import("@absolutejs/rag");
  const { createEmbeddingGateway, createRerankGateway, gatewaySchemaSql } =
    await import("@absolutejs/ai-gateway");
  const db = new PGlite();
  try {
    const auth = {
      apiKey: "synthetic",
      project: "project",
      organization: "org",
    };
    const validFrom = 0,
      expiresAt = Date.now() + 120000;
    const client = {
      query: (s, v) => db.query(s, [...v]),
      transaction: (fn) =>
        db.transaction((tx) => fn({ query: (s, v) => tx.query(s, [...v]) })),
    };
    await db.exec(gatewaySchemaSql());
    const budget = {
      scope: "synthetic",
      period: "embedding",
      maxRequests: 1,
      maxMicros: 164,
    };
    await createProviderBudget(client, "billing_spend").configure(budget);
    const { project, organization } = auth;
    const gateway = createEmbeddingGateway({
      ...auth,
      client,
      receipt: "accept-direct-https",
      dimensions: 1536,
      budgetRounding: "ceil-per-attempt",
      price: {
        project,
        organization,
        model: "text-embedding-3-small",
        currency: "USD",
        billing: "flat-embedding-input",
        approvedBy: "operator",
        termsId: "standard-usd",
        version: "embedding-fixture",
        validFrom,
        expiresAt,
        inputMicrosPerMillion: 20000,
      },
    });
    expect(gateway.maximumMicros).toBe(164);
    const grant = {
      ...budget,
      expiresAt,
      authorizationId: "approved-fixture",
      runId: "single-fixture",
    };
    const vector = await gateway
      .run(grant, ({ provider }) =>
        resolveRAGEmbeddingProvider(provider).embed({
          text: "Synthetic embedding check.",
          kind: "query",
        }),
      )
      .catch(() => null);

    expect(calls).toBe(1);
    expect(vector?.length).toBe(1536);
    const { rows } = await db.query(
      "select status,actual from billing_spend.attempts",
    );
    expect(rows.length).toBe(1);
    expect(rows[0].status).toBe("fulfilled");
    expect(Number(rows[0].actual)).toBe(1);
    const limit = { ...budget, period: "voyage", maxMicros: 1600 };
    await createProviderBudget(client, "billing_spend").configure(limit);
    const reranker = createRerankGateway({
      ...auth,
      client,
      maxCandidates: 2,
      receipt: "accept-direct-https",
      budgetRounding: "ceil-per-attempt",
      price: {
        project,
        organization,
        model: "rerank-2",
        billing: "flat-voyage-rerank",
        currency: "USD",
        approvedBy: "operator",
        termsId: "fixture",
        version: "voyage-fixture",
        validFrom,
        expiresAt,
        inputMicrosPerMillion: 50000,
      },
    });
    const result = await reranker.run(
      { ...limit, runId: "rank", authorizationId: "rank", expiresAt },
      ({ provider }) =>
        applyRAGReranking({
          reranker: provider,
          input: {
            query: "query",
            queryVector: [],
            results: ["alpha", "beta", "gamma"].map((chunkText) => ({
              chunkId: chunkText,
              score: 0,
              chunkText,
            })),
            candidateTopK: 2,
            topK: 1,
          },
        }),
    );
    expect(result.map((x) => x.chunkId)).toEqual(["beta"]);
    expect(calls).toBe(2);
    const attempts = await db.query(
      "select status,actual from billing_spend.attempts where kind='rerank'",
    );
    expect(attempts.rows.length).toBe(1);
    expect(attempts.rows[0].status).toBe("fulfilled");
    expect(Number(attempts.rows[0].actual)).toBe(1);

    const { createOCRGateway, model } = await import("@absolutejs/ai-gateway");
    const { createManagedRAGPDFExtractor } = await import("@absolutejs/rag");
    const { PDFDocument } = await import("pdf-lib");
    const pdf = await PDFDocument.create();
    pdf
      .addPage([90, 90])
      .drawRectangle({ x: 10, y: 10, width: 30, height: 30 });
    const data = await pdf.save();
    const store = new Map();
    const ocr = createOCRGateway({
      ...auth,
      client,
      tenant: "tenant",
      mode: "page",
      maxPages: 2,
      maxFileBytes: 65536,
      maxOutputBytes: 65536,
      outputs: {
        async load(k) {
          return store.get(k) ?? null;
        },
        async save(k, v) {
          store.set(k, v);
        },
      },
      storage: "accept-openai-retention",
      zeroDataRetention: false,
      budgetRounding: "ceil-per-attempt",
      price: {
        project,
        organization,
        model,
        validFrom,
        expiresAt,
        version: "ocr",
        approvedBy: "ops",
        termsId: "multimodal",
        tier: "default",
        billing: "flat-multimodal",
        currency: "USD",
        inputMicrosPerMillion: 750000,
        cachedMicrosPerMillion: 75000,
        outputMicrosPerMillion: 4500000,
      },
    });
    const limits = {
      scope: ocr.scope,
      period: "p",
      maxRequests: 1,
      maxMicros: ocr.maximumMicros(100),
    };
    await createProviderBudget(client, "billing_spend").configure(limits);
    const extractor = createManagedRAGPDFExtractor({
      gateway: ocr,
      async authorize() {
        return {
          ...limits,
          runId: "pdf",
          authorizationId: "pdf-grant",
          expiresAt,
          maxOutputTokens: 100,
        };
      },
    });
    expect(
      (await extractor.extract({ data, contentType: "application/pdf" })).text,
    ).toBe("verified");
    expect((await ocr.resume({ data })).text).toBe("verified");
    expect(calls).toBe(4);
    expect(
      (
        await db.query(
          "select status from billing_spend.attempts where kind='extraction'",
        )
      ).rows,
    ).toEqual([{ status: "fulfilled" }]);

    const { createTranscriptionGateway } =
      await import("@absolutejs/ai-gateway");
    const { openaiWhisper } = await import("@absolutejs/voice-openai-whisper");
    const { createManagedRAGMediaExtractor } = await import("@absolutejs/rag");
    const pcm = new Uint8Array(32000);
    for (const mode of ["turn", "upload"]) {
      const gateway = createTranscriptionGateway({
        ...auth,
        client,
        tenant: "tenant",
        mode,
        maxSeconds: 5,
        maxFileBytes: 50000,
        maxOutputBytes: 50000,
        outputs: {
          async load(k) {
            return store.get(k) ?? null;
          },
          async save(k, v) {
            store.set(k, v);
          },
        },
        receipt: "accept-direct-https",
        budgetRounding: "ceil-per-attempt",
        price: {
          project,
          organization,
          model: "gpt-transcribe",
          validFrom,
          expiresAt,
          version: "speech",
          approvedBy: "ops",
          termsId: "duration",
          billing: "ceil-seconds-per-file",
          currency: "USD",
          microsPerMinute: 4500,
        },
      });
      const budget = {
        scope: gateway.scope,
        period: "p",
        maxRequests: 1,
        maxMicros: 75,
      };
      await createProviderBudget(client, "billing_spend").configure(budget);
      const authorize = async ({ sha256, turnId }) => ({
        ...budget,
        expiresAt,
        sha256,
        turnId,
        runId: mode,
        authorizationId: mode + "-grant",
      });
      if (mode === "turn") {
        const session = openaiWhisper({ gateway, authorize }).open({
          sessionId: "call",
          format: {
            container: "raw",
            encoding: "pcm_s16le",
            sampleRateHz: 16000,
            channels: 1,
          },
        });
        const finals = [];
        session.on("final", (e) => finals.push(e.transcript.text));
        await session.send(pcm);
        await Promise.all([session.flush(), session.close()]);
        expect(finals).toEqual(["recognized"]);
      } else {
        const { audioChunks } = await import("@absolutejs/documents/audio");
        const data = audioChunks(pcm)[0].wav;
        const extractor = createManagedRAGMediaExtractor({
          gateway,
          authorize: (sha256) => authorize({ sha256 }),
        });
        const docs = await extractor.extract({
          data,
          name: "test.wav",
          contentType: "audio/wav",
        });
        expect(docs[0].text).toContain("recognized");
        expect((await gateway.resume({ data })).text).toBe("recognized");
      }
    }
    expect(calls).toBe(6);
  } finally {
    await db.close();
  }
}, 30000);
