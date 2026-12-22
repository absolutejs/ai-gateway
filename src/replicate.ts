import { createHash } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { count, digest, guard, id } from "./core";
import {
  buildMediaGateway,
  mediaInputKey,
  type MediaGrant,
  type MediaOptions,
} from "./media";
import { protectedMediaStore, type MediaBlobStore } from "./mediaStorage";
import { type ReplicateTransport } from "./replicateTransport";

const models = {
  image: "black-forest-labs/flux-1.1-pro",
  video: "minimax/video-01-director",
} as const;
export type ReplicateTerms = {
  account: string;
  accountType: "user" | "organization";
  model: (typeof models)[keyof typeof models];
  contractId: string;
  approvedBy: string;
  validFrom: number;
  expiresAt: number;
  currency: "USD";
  billing: "binding-single-output-all-inclusive";
  fixedMicros: number;
};
export type ReplicateOptions = {
  client: MediaOptions["client"];
  tenant: string;
  apiToken: string;
  terms: ReplicateTerms;
  blob: MediaBlobStore;
  encryptionKey: Uint8Array;
};
export type MediaApproval = Pick<
  MediaGrant,
  "jobId" | "period" | "authorizationId" | "deadline"
> & { actor: string; prompt: string };
export type MediaWorkerOptions = {
  signal: AbortSignal;
  intervalMs: number;
  onError: (event: {
    jobId?: string;
    reason: "worker" | "review" | "retrieval";
  }) => void | Promise<void>;
};
const table = "billing_spend.gateway_media_approvals";
const sha = (v: Uint8Array) => createHash("sha256").update(v).digest("hex");
const json = (v: Uint8Array) =>
  JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(v));
const providerId = (x: unknown): x is string =>
  typeof x === "string" && /^[a-z0-9]{1,100}$/.test(x);
const text = (prompt: string) => {
  guard(
    typeof prompt === "string" &&
      prompt.trim() &&
      prompt.length <= 4096 &&
      Buffer.from(prompt).toString() === prompt,
  );
  return prompt;
};
export function buildReplicateMediaGateway(
  { client, tenant, apiToken, terms: t, blob, encryptionKey }: ReplicateOptions,
  send: ReplicateTransport,
) {
  const {
    account,
    accountType,
    model,
    contractId,
    approvedBy,
    validFrom,
    expiresAt,
    currency,
    billing,
    fixedMicros,
  } = t;
  guard(
    id(tenant) &&
      id(account) &&
      id(contractId) &&
      id(approvedBy) &&
      (accountType === "user" || accountType === "organization"),
  );
  guard(typeof apiToken === "string" && /^[!-~]+$/.test(apiToken));
  guard(
    currency === "USD" &&
      billing === "binding-single-output-all-inclusive" &&
      count(fixedMicros, 1) &&
      count(validFrom) < count(expiresAt),
  );
  const kind = model === models.image ? "image" : "video";
  guard(model === models[kind]);
  const terms = {
    account,
    accountType,
    model,
    contractId,
    approvedBy,
    validFrom,
    expiresAt,
    currency,
    billing,
    fixedMicros,
  };
  const route = "replicate:" + digest(terms);
  const storage = protectedMediaStore(
    digest([tenant, route]),
    blob,
    encryptionKey,
  );
  const body = (prompt: string) =>
    Buffer.from(
      JSON.stringify({
        input:
          kind === "image"
            ? { prompt: text(prompt), output_format: "png" }
            : { prompt: text(prompt) },
      }),
    );
  const key = (a: string) => digest([tenant, a]);
  const bind = (g: MediaGrant) =>
    digest([
      tenant,
      route,
      g.jobId,
      g.authorizationId,
      g.period,
      g.model,
      g.inputHash,
      g.maximumMicros,
      g.deadline,
    ]);
  const valid = (g: MediaGrant) =>
    g.model === model &&
    g.maximumMicros === fixedMicros &&
    validFrom <= Date.now() &&
    g.deadline <= expiresAt &&
    g.deadline > Date.now() + 6000;
  async function api(
    path: string,
    s: AbortSignal,
    body?: string,
    seconds?: number,
  ) {
    return json(
      await send(new URL("https://api.replicate.com/v1/" + path), s, {
        token: apiToken,
        body,
        seconds,
      }),
    );
  }
  async function identity(s: AbortSignal) {
    const identity = await api("account", s);
    guard(identity.username === account && identity.type === accountType);
  }
  async function checkTicket(g: MediaGrant, p: string) {
    guard(providerId(p));
    const row = (
      await client.query(
        "SELECT receipt FROM " +
          table +
          " WHERE approval=$1 AND binding=$2 AND provider=$3",
        [key(g.authorizationId), bind(g), p],
      )
    ).rows[0];
    guard(row);
    return row;
  }
  async function prediction(g: MediaGrant, p: string, s: AbortSignal) {
    await identity(s);
    const result = await api("predictions/" + p, s);
    guard(
      result.id === p &&
        result.model === model &&
        result.input &&
        Object.keys(result.input).length === (kind === "image" ? 2 : 1),
    );
    guard(kind === "video" || result.input.output_format === "png");
    guard(sha(body(result.input.prompt)) === g.inputHash);
    return result;
  }
  const adapter: MediaOptions["adapter"] = {
    async authorize(r) {
      if (!valid(r)) return false;
      return !!(
        await client.query(
          "SELECT approval FROM " + table + " WHERE approval=$1 AND binding=$2",
          [key(r.authorizationId), bind(r)],
        )
      ).rows.length;
    },
    async submit(r, bytes, s) {
      guard(
        valid(r) &&
          sha(bytes) === r.inputHash &&
          Buffer.from(bytes).equals(body(json(bytes).input.prompt)),
      );
      await identity(s);
      guard(
        (
          await client.query(
            "UPDATE " +
              table +
              " SET dispatched_at=now() WHERE approval=$1 AND binding=$2 AND dispatched_at IS NULL RETURNING approval",
            [key(r.authorizationId), bind(r)],
          )
        ).rows.length,
      );
      const seconds = Math.floor((r.deadline - Date.now()) / 1000) - 1;
      guard(valid(r) && seconds >= 5 && seconds <= 86400);
      const out = await api(
        "models/" + model + "/predictions",
        s,
        Buffer.from(bytes).toString(),
        seconds,
      );
      guard(providerId(out.id) && out.model === model);
      guard(
        (
          await client.query(
            "UPDATE " +
              table +
              " SET provider=$2 WHERE approval=$1 AND provider IS NULL RETURNING approval",
            [key(r.authorizationId), out.id],
          )
        ).rows.length,
      );
      return { providerId: out.id, requestDigest: r.requestDigest };
    },
    async cancel(r, ticket, s) {
      await checkTicket(r, ticket.providerId);
      await identity(s);
      await api("predictions/" + ticket.providerId + "/cancel", s, "{}");
    },
    async lookup(r, ticket, s) {
      const existing = (await checkTicket(r, ticket.providerId))
        .receipt as Record<string, unknown> | null;
      if (existing) {
        const outputReference = existing.outputReference;
        guard(
          existing.requestDigest === r.requestDigest &&
            existing.providerId === ticket.providerId &&
            existing.route === route &&
            existing.actualMicros === fixedMicros &&
            typeof outputReference === "string",
        );
        return {
          ...ticket,
          status: "succeeded",
          actualMicros: fixedMicros,
          evidence: digest([
            r.requestDigest,
            ticket.providerId,
            route,
            outputReference,
            fixedMicros,
          ]),
          outputReference,
        };
      }
      const found = await prediction(r, ticket.providerId, s);
      if (found.status === "starting" || found.status === "processing")
        return { ...ticket, status: "running" };
      // Cancellation, failure and absent usage cannot establish an exact amount.
      guard(
        found.status === "succeeded" &&
          !found.error &&
          typeof found.output === "string" &&
          found.output.length <= 8192 &&
          found.output.length > 0,
      );
      const url = new URL(found.output);
      guard(
        url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !url.port &&
          !url.hash &&
          /^([a-z0-9-]+\.)*replicate\.delivery$/.test(url.hostname),
      );
      const outputReference = digest(found.output);
      const receipt = {
        basis: "contract-output" as const,
        requestDigest: r.requestDigest,
        providerId: ticket.providerId,
        route,
        outputReference,
        actualMicros: fixedMicros,
      };
      guard(
        (
          await client.query(
            "UPDATE " +
              table +
              " SET receipt=$2::text::jsonb WHERE approval=$1 AND (receipt IS NULL OR receipt=$2::text::jsonb) RETURNING approval",
            [key(r.authorizationId), JSON.stringify(receipt)],
          )
        ).rows.length,
      );
      return {
        ...ticket,
        status: "succeeded",
        actualMicros: fixedMicros,
        evidence: digest([
          r.requestDigest,
          ticket.providerId,
          route,
          outputReference,
          fixedMicros,
        ]),
        outputReference,
      };
    },
    async download(r, ticket, s) {
      const row = await checkTicket(r, ticket.providerId);
      const receipt = row.receipt as {
        outputReference: string;
        requestDigest: string;
      };
      guard(receipt?.requestDigest === r.requestDigest);
      const result = await prediction(r, ticket.providerId, s);
      guard(
        result.status === "succeeded" &&
          !result.error &&
          typeof result.output === "string" &&
          digest(result.output) === receipt.outputReference,
      );
      const file = await send(new URL(result.output), s, { kind });
      guard(
        kind === "image"
          ? file.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))
          : file.subarray(4, 8).toString() === "ftyp",
      );
      return file;
    },
  };
  const gateway = buildMediaGateway(
    { client, tenant, account, kind, route, storage, adapter },
    true,
  );
  async function approve(approval: MediaApproval) {
    guard(
      Object.keys(approval).every((k) =>
        [
          "actor",
          "prompt",
          "jobId",
          "period",
          "authorizationId",
          "deadline",
        ].includes(k),
      ),
    );
    const { actor, prompt, jobId, period, authorizationId, deadline } =
      approval;
    const bytes = body(prompt);
    const g = {
      jobId,
      authorizationId,
      period,
      model,
      inputHash: sha(bytes),
      maximumMicros: fixedMicros,
      deadline,
    };
    guard(
      id(actor) &&
        id(jobId) &&
        id(period) &&
        id(authorizationId) &&
        count(deadline) <= Date.now() + 86400000 &&
        valid(g),
    );
    const signal = AbortSignal.timeout(30000);
    await storage.save(mediaInputKey(tenant, kind, g.inputHash), bytes, signal);
    guard(
      (
        await client.query(
          "INSERT INTO " +
            table +
            " AS a(approval,job,binding,actor,terms) VALUES($1,$2,$3,$4,$5::text::jsonb) ON CONFLICT(approval) DO UPDATE SET binding=a.binding WHERE a.binding=excluded.binding AND a.actor=excluded.actor RETURNING approval",
          [
            key(authorizationId),
            key(jobId),
            bind(g),
            actor,
            JSON.stringify(terms),
          ],
        )
      ).rows.length,
    );
    return g;
  }
  async function readOutput(jobId: string) {
    const { outputKey, receipt } = await gateway.inspect(jobId);
    guard(outputKey && receipt?.outputHash);
    const value = await storage.load(
      outputKey,
      kind === "image" ? 8388608 : 33554432,
      AbortSignal.timeout(30000),
    );
    guard(sha(value) === receipt.outputHash);
    return value;
  }
  async function runWorker({
    signal,
    intervalMs,
    onError,
  }: MediaWorkerOptions) {
    guard(
      signal instanceof AbortSignal &&
        count(intervalMs, 250) <= 60000 &&
        typeof onError === "function",
    );
    let delay = intervalMs;
    while (!signal.aborted) {
      try {
        const jobs = await gateway.pending(20);
        for (const jobId of jobs) {
          if (signal.aborted) return;
          let state;
          try {
            state = await gateway.tick(jobId);
          } catch {
            await onError({
              jobId,
              reason:
                (await gateway.inspect(jobId)).state === "settled"
                  ? "retrieval"
                  : "worker",
            });
            continue;
          }
          if (state === "review") await onError({ jobId, reason: "review" });
        }
        delay = intervalMs;
      } catch {
        await onError({ reason: "worker" });
        delay = Math.min(60000, delay * 2);
      }
      await pause(delay, undefined, { signal }).catch((e) => {
        if (!signal.aborted) throw e;
      });
    }
  }
  return { ...gateway, approve, readOutput, runWorker };
}
