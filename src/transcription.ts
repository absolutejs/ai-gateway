import { createHash, randomUUID } from "node:crypto";
import {
  audioChunks,
  prepareAudio,
  validateAudioLimits,
} from "@absolutejs/documents/audio";
import { SpendBlocked, type SpendPermit } from "@absolutejs/billing/spend";
import { count, digest, guard, id } from "./core";
import {
  buildDirect,
  isRequestId,
  record,
  type DirectOptions,
  type DirectPrice,
  type DirectGrant,
} from "./direct";
import type { Transport } from "./transport";

type Mode = "upload" | "turn";
export type TranscriptionPrice = Omit<
  DirectPrice,
  "model" | "billing" | "inputMicrosPerMillion"
> & {
  model: "gpt-transcribe";
  billing: "ceil-seconds-per-file";
  microsPerMinute: number;
};
export type TranscriptionOptions = Omit<DirectOptions, "price"> & {
  price: TranscriptionPrice;
  tenant: string;
  mode: Mode;
  maxSeconds: number;
  maxFileBytes: number;
  maxOutputBytes: number;
  outputs: {
    load(key: string): Promise<string | null>;
    save(key: string, text: string): Promise<void>;
  };
};
export type TranscriptionGrant = DirectGrant & {
  sha256: string;
  turnId?: string;
};
export type TranscriptionInput = {
  data: Uint8Array;
  turnId?: string;
  signal?: AbortSignal;
};
const adapter = Symbol("transcription");
const sha = (data: Uint8Array) =>
  createHash("sha256").update(data).digest("hex");
type Unit = { wav: Buffer; samples: number; key: string; signal?: AbortSignal };
type Result = { text: string; attempt: string };
export function transcriptionBudgetScope(tenant: string, mode: Mode) {
  guard(id(tenant) && (mode === "upload" || mode === "turn"));
  return "transcription:" + mode + ":" + digest(tenant);
}
export function buildTranscriptionGateway(
  o: TranscriptionOptions,
  send: Transport<Buffer>,
) {
  const {
    tenant,
    mode,
    organization,
    project,
    client,
    outputs,
    maxSeconds,
    maxFileBytes,
    maxOutputBytes,
  } = o;
  const scope = transcriptionBudgetScope(tenant, mode);
  validateAudioLimits({ maxSeconds, maxFileBytes });
  guard(mode !== "turn" || maxSeconds <= 60);
  guard(
    count(maxOutputBytes, 1) <= 4194304 &&
      typeof outputs?.load === "function" &&
      typeof outputs.save === "function",
  );
  const price = { ...o.price };
  guard(
    price.billing === "ceil-seconds-per-file" &&
      price.model === "gpt-transcribe",
  );
  const ceiling = (samples: number) => {
    guard(count(samples, 1) <= 960000);
    return Math.ceil(samples / 16000);
  };
  const direct = buildDirect<Unit, Result, (u: Unit) => Promise<Result>>(
    { ...o, price: { ...price, inputMicrosPerMillion: price.microsPerMinute } },
    {
      kind: "extraction",
      adapter,
      ceiling,
      api: (_, call) => call,
      prepare({ key, wav, samples, signal }, apiKey) {
        const hash = sha(wav);
        return {
          binding: [key, hash, samples, "json"],
          claim: { key, hash },
          candidateCount: samples,
          tokens: ceiling(samples),
          signal,
          async send(permit) {
            const boundary = "abs-" + randomUUID();
            const field = (name: string, value: string) =>
              "--" +
              boundary +
              '\r\nContent-Disposition: form-data; name="' +
              name +
              '"\r\n\r\n' +
              value +
              "\r\n";
            const body = Buffer.concat([
              Buffer.from(
                field("model", price.model) +
                  field("response_format", "json") +
                  "--" +
                  boundary +
                  '\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n',
              ),
              wav,
              Buffer.from("\r\n--" + boundary + "--\r\n"),
            ]);
            const raw = await send(
              "/v1/audio/transcriptions",
              {
                Authorization: "Bearer " + apiKey,
                "OpenAI-Project": project,
                "OpenAI-Organization": organization,
                "X-Client-Request-Id": permit.id,
                "Content-Type": "multipart/form-data; boundary=" + boundary,
              },
              body,
            );
            record(raw);
            guard(isRequestId(raw.requestId));
            const p = raw.payload;
            record(p);
            record(p.usage);
            guard(
              p.usage.type === "duration" &&
                !p.error &&
                (!("model" in p) || p.model === price.model) &&
                (!("status" in p) || p.status === "completed") &&
                !p.incomplete_details &&
                typeof p.text === "string" &&
                !!p.text.trim() &&
                p.text.isWellFormed(),
            );
            return {
              input: count(p.usage.seconds, 1),
              requestId: raw.requestId,
              responseDigest: digest(p.text),
              value: { text: p.text, attempt: permit.id },
            };
          },
        };
      },
    },
  );
  async function process(input: TranscriptionInput, g?: TranscriptionGrant) {
    const { data, turnId, signal } = input;
    guard(
      data instanceof Uint8Array &&
        data.length > 0 &&
        data.length <= maxFileBytes,
    );
    const bytes = new Uint8Array(data);
    const file = sha(bytes);
    guard(
      mode === "turn"
        ? id(turnId) && bytes.length <= maxSeconds * 32000
        : turnId === undefined,
    );
    if (g) guard(g.scope === scope && file === g.sha256 && g.turnId === turnId);
    signal?.throwIfAborted();
    const chunks =
      mode === "turn"
        ? audioChunks(bytes)
        : await prepareAudio(bytes, { signal, maxSeconds, maxFileBytes });
    async function work(call?: (u: Unit) => Promise<Result>) {
      const segments: { startMs: number; endMs: number; text: string }[] = [];
      let total = 0;
      for (const { wav, samples, startMs, endMs } of chunks) {
        signal?.throwIfAborted();
        const key = digest([scope, turnId ?? file, startMs]);
        const row = (
          await client.query(
            `SELECT g.*,a.evidence,a.actual,a.status,a.permit FROM billing_spend.gateway_audio g JOIN billing_spend.attempts a ON a.id=g.attempt_id WHERE g.unit_key=$1 AND g.released IS NULL`,
            [key],
          )
        ).rows[0];
        let text: string;
        if (row) {
          const saved = row.usage_receipt;
          record(saved);
          const permit = row.permit as SpendPermit;
          guard(
            row.organization === organization &&
              row.project === project &&
              row.audio_hash === sha(wav) &&
              row.status === "fulfilled" &&
              row.request_id === row.evidence &&
              isRequestId(row.request_id) &&
              saved.binding === permit.requestDigest &&
              saved.attempt === permit.id &&
              permit.scope === scope &&
              saved.samples === samples &&
              saved.input === ceiling(samples) &&
              saved.budgetMicros === Number(row.actual) &&
              Number(row.actual) <= permit.maximumMicros &&
              digest(Object.fromEntries(Object.entries(saved).sort())) ===
                row.receipt_digest,
          );
          const cached = await outputs.load(digest([key, permit.id]));
          guard(
            typeof cached === "string" &&
              digest(cached) === saved.responseDigest,
          );
          text = cached;
        } else {
          if (!call) throw new SpendBlocked("review");
          const result = await call({ wav, samples, key, signal });
          text = result.text;
          await outputs.save(digest([key, result.attempt]), text);
        }
        total += Buffer.byteLength(text) + (segments.length ? 1 : 0);
        guard(total <= maxOutputBytes);
        segments.push({ text, startMs, endMs });
      }
      return { text: segments.map((s) => s.text).join("\n"), segments };
    }
    return g ? direct.run(g, work) : work();
  }
  async function release(
    attemptId: string,
    review: { operator: string; reason: string },
  ) {
    guard(
      id(attemptId) &&
        id(review.operator) &&
        typeof review.reason === "string" &&
        review.reason.trim() &&
        review.reason.length <= 512,
    );
    const r = await client.query(
      `UPDATE billing_spend.gateway_audio g SET released=$5::text::jsonb FROM billing_spend.attempts a JOIN billing_spend.runs r ON r.run_id=a.run_id WHERE g.attempt_id=a.id AND a.id=$1 AND r.scope=$2 AND g.organization=$3 AND g.project=$4 AND g.released IS NULL AND r.status IN ('closed','reviewed') AND a.status IN ('fulfilled','rejected') RETURNING g.attempt_id`,
      [
        attemptId,
        scope,
        organization,
        project,
        JSON.stringify({
          operator: review.operator,
          reason: review.reason,
          at: Date.now(),
        }),
      ],
    );
    guard(r.rows.length === 1);
  }
  const clean = (error: unknown): never => {
    if (error instanceof SpendBlocked) throw error;
    throw new SpendBlocked("review");
  };
  return Object.freeze({
    mode,
    scope,
    release,
    maximumMicros: (samples: number) => direct.maximum(ceiling(samples)),
    recover: (permit: SpendPermit) => {
      guard(permit.scope === scope);
      return direct.recover(permit);
    },
    transcribe: (grant: TranscriptionGrant, input: TranscriptionInput) =>
      process(input, { ...grant }).catch(clean),
    resume: (input: TranscriptionInput) => process(input).catch(clean),
  });
}
