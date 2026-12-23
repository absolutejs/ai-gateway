import { createHash } from "node:crypto";
import {
  createProviderBudget,
  type BudgetReview,
} from "@absolutejs/billing/provider-budget";
import { count, digest, guard, id, type GatewayOptions } from "./core";
import { watchGatewayClient } from "./store";

type Client = GatewayOptions["client"];
type Kind = "image" | "video";
export type MediaGrant = {
  jobId: string;
  authorizationId: string;
  period: string;
  model: string;
  inputHash: string;
  maximumMicros: number;
  deadline: number;
};
type Binding = MediaGrant & {
  tenant: string;
  account: string;
  kind: Kind;
  route: string;
  requestDigest: string;
};
type Ticket = { providerId: string; requestDigest: string };
type Final = Ticket & {
  status: "succeeded" | "failed" | "canceled";
  actualMicros: number;
  evidence: string;
  outputHash?: string;
  outputReference?: string;
};
type Lookup = Final | (Ticket & { status: "running" });
export type MediaOptions = {
  client: Client;
  tenant: string;
  account: string;
  kind: Kind;
  route: string;
  adapter: {
    authorize(request: Binding, signal: AbortSignal): Promise<boolean>;
    submit(
      request: Binding,
      input: Uint8Array,
      signal: AbortSignal,
    ): Promise<Ticket>;
    lookup(
      request: Binding,
      ticket: Ticket,
      signal: AbortSignal,
    ): Promise<Lookup>;
    cancel(
      request: Binding,
      ticket: Ticket,
      signal: AbortSignal,
    ): Promise<void>;
    download(
      request: Binding,
      ticket: Ticket,
      signal: AbortSignal,
    ): Promise<Uint8Array>;
  };
  storage: {
    load(key: string, limit: number, signal: AbortSignal): Promise<Uint8Array>;
    save(key: string, value: Uint8Array, signal: AbortSignal): Promise<void>;
  };
};
type State =
  | "queued"
  | "submitting"
  | "running"
  | "review"
  | "settled"
  | "stored"
  | "resolved";
type Job = {
  request: Binding;
  state: State;
  providerId?: string;
  receipt?: Final;
  review?: BudgetReview;
  actualMicros?: number;
};
const table = "billing_spend.gateway_media";
const hash = (s: string) => typeof s === "string" && /^[a-f0-9]{64}$/.test(s);
const check = (b: Uint8Array, h: string, max: number) => {
  guard(b instanceof Uint8Array && b.length > 0 && b.length <= max);
  const copy = Buffer.from(b);
  guard(createHash("sha256").update(copy).digest("hex") === h);
  return copy;
};
export function mediaBudgetScope(tenant: string, kind: Kind) {
  guard(id(tenant) && (kind === "image" || kind === "video"));
  return "media:" + kind + ":" + digest(tenant);
}
export function mediaInputKey(tenant: string, kind: Kind, inputHash: string) {
  guard(hash(inputHash));
  return digest([mediaBudgetScope(tenant, kind), "input", inputHash]);
}
async function bounded<T>(fn: (signal: AbortSignal) => Promise<T>, ms = 30000) {
  const signal = AbortSignal.timeout(ms);
  try {
    return await Promise.race([
      fn(signal),
      new Promise<never>((_, reject) =>
        signal.addEventListener("abort", () => reject(Error()), { once: true }),
      ),
    ]);
  } catch {
    throw Error("Media operation unconfirmed");
  }
}
export function createMediaGateway({
  client,
  tenant,
  account,
  kind,
  route,
  adapter,
  storage,
}: MediaOptions) {
  return buildMediaGateway({
    client: watchGatewayClient(client),
    tenant,
    account,
    kind,
    route,
    adapter,
    storage,
  });
}
export function buildMediaGateway(
  { client, tenant, account, kind, route, adapter, storage }: MediaOptions,
  deferred = false,
) {
  const scope = mediaBudgetScope(tenant, kind);
  guard(
    id(account) &&
      id(route) &&
      [
        adapter?.authorize,
        adapter?.submit,
        adapter?.lookup,
        adapter?.cancel,
        adapter?.download,
        storage?.load,
        storage?.save,
      ].every((x) => typeof x === "function"),
  );
  const key = (jobId: string) => {
    guard(id(jobId));
    return digest([tenant, jobId]);
  };
  const output = (r: Binding) => digest(["output", r.requestDigest]);
  const budget = (r: Binding) => ({
    scope,
    period: r.period,
    id: key(r.jobId),
    maximumMicros: r.maximumMicros,
    requestDigest: r.requestDigest,
  });
  const transaction = <T>(
    fn: (
      sql: Pick<Client, "query">,
      b: ReturnType<typeof createProviderBudget>,
    ) => Promise<T>,
  ) =>
    client.transaction((sql) =>
      fn(
        sql,
        createProviderBudget(
          { query: sql.query.bind(sql), transaction: (f) => f(sql) },
          "billing_spend",
        ),
      ),
    );
  const read = async (
    jobId: string,
    sql: Pick<Client, "query"> = client,
    lock = false,
  ) => {
    const row = (
      await sql.query(
        "SELECT data,cancel FROM " +
          table +
          " WHERE k=$1" +
          (lock ? " FOR UPDATE" : ""),
        [key(jobId)],
      )
    ).rows[0];
    guard(row);
    const job = row.data as Job;
    const r = job.request;
    guard(
      r.tenant === tenant &&
        r.jobId === jobId &&
        r.account === account &&
        r.kind === kind &&
        r.route === route,
    );
    return { job, cancel: row.cancel === true };
  };
  const save = async (sql: Pick<Client, "query">, j: Job) => {
    await sql.query(
      "UPDATE " +
        table +
        " SET touched=now(),data=$2::text::jsonb,provider=$3 WHERE k=$1",
      [
        key(j.request.jobId),
        JSON.stringify(j),
        j.providerId ? digest([account, j.providerId]) : null,
      ],
    );
  };
  async function enqueue(g: MediaGrant) {
    const {
      jobId,
      authorizationId,
      model,
      period,
      inputHash,
      maximumMicros,
      deadline,
    } = g;
    guard(
      id(jobId) &&
        id(authorizationId) &&
        id(period) &&
        hash(inputHash) &&
        typeof model === "string" &&
        /^[a-zA-Z0-9_.:/-]{1,180}$/.test(model),
    );
    count(maximumMicros, 1);
    guard(count(deadline) > Date.now() && deadline <= Date.now() + 86400000);
    const fields = {
      tenant,
      account,
      kind,
      route,
      jobId,
      authorizationId,
      model,
      period,
      inputHash,
      maximumMicros,
      deadline,
    };
    const request = { ...fields, requestDigest: digest(fields) };
    guard(
      (await bounded((s) => adapter.authorize({ ...request }, s))) === true,
    );
    return transaction(async (sql, b) => {
      guard(Date.now() < deadline);
      const inserted = await sql.query(
        "INSERT INTO " +
          table +
          "(k,owner,grant_id,data) VALUES($1,$2,$3,$4::text::jsonb) ON CONFLICT DO NOTHING RETURNING k",
        [
          key(jobId),
          digest([scope, account, route]),
          digest([tenant, authorizationId]),
          JSON.stringify({ request, state: "queued" }),
        ],
      );
      if (!inserted.rows.length) {
        guard(
          (await read(jobId, sql)).job.request.requestDigest ===
            request.requestDigest,
        );
        return false;
      }
      guard(await b.reserve(budget(request)));
      return true;
    });
  }
  async function cancel(jobId: string) {
    await transaction(async (sql) => {
      const { job } = await read(jobId, sql, true);
      guard(["queued", "submitting", "running"].includes(job.state));
      await sql.query("UPDATE " + table + " SET cancel=true WHERE k=$1", [
        key(jobId),
      ]);
    });
  }
  async function tick(jobId: string) {
    const claim = await transaction(async (sql, b) => {
      await sql.query("UPDATE " + table + " SET touched=now() WHERE k=$1", [
        key(jobId),
      ]);
      const { job: j, cancel } = await read(jobId, sql, true);
      const expired = Date.now() >= j.request.deadline;
      if (j.state === "queued") {
        if (expired || cancel) {
          await b.settle(budget(j.request), "rejected", 0);
          j.state = "resolved";
          j.actualMicros = 0;
        } else j.state = "submitting";
        await save(sql, j);
        return { j, start: j.state === "submitting", cancel };
      }
      if (deferred && j.state === "submitting") {
        // A worker may have saved the provider ticket before committing this job transition.
        const recovered = (
          await sql.query(
            "SELECT provider FROM billing_spend.gateway_media_approvals WHERE approval=$1 AND provider IS NOT NULL",
            [digest([tenant, j.request.authorizationId])],
          )
        ).rows[0];
        if (recovered && id(recovered.provider)) {
          j.state = "running";
          j.providerId = String(recovered.provider);
          await save(sql, j);
        }
      }
      if (j.state === "submitting" && expired) {
        await b.settle(budget(j.request), "unknown", null);
        j.state = "review";
        await save(sql, j);
      }
      return { j, start: false, cancel };
    });
    const { j, start } = claim,
      r = j.request;
    const update = async (
      expected: State,
      change: (
        job: Job,
        b: ReturnType<typeof createProviderBudget>,
      ) => Promise<void>,
    ) =>
      transaction(async (sql, b) => {
        const { job } = await read(jobId, sql, true);
        if (job.state !== expected) return job.state;
        await change(job, b);
        await save(sql, job);
        return job.state;
      });
    if (start) {
      try {
        const limit = 16 * 1024 * 1024;
        const input = check(
          await bounded((s) =>
            storage.load(mediaInputKey(tenant, kind, r.inputHash), limit, s),
          ),
          r.inputHash,
          limit,
        );
        guard((await bounded((s) => adapter.authorize({ ...r }, s))) === true);
        if ((await read(jobId)).cancel)
          return update("submitting", async (job, b) => {
            await b.settle(budget(r), "rejected", 0);
            job.state = "resolved";
            job.actualMicros = 0;
          });
        const left = r.deadline - Date.now();
        guard(left > 0);
        const { providerId, requestDigest } = await bounded(
          (s) => adapter.submit({ ...r }, input, s),
          Math.min(left, 30000),
        );
        guard(id(providerId) && requestDigest === r.requestDigest);
        return await update("submitting", async (job) => {
          job.providerId = providerId;
          job.state = "running";
        });
      } catch {
        return update("submitting", async (job, b) => {
          await b.settle(budget(r), "unknown", null);
          job.state = "review";
        });
      }
    }
    if (j.state !== "running" && j.state !== "settled") return j.state;
    guard(j.providerId);
    const ticket = { providerId: j.providerId, requestDigest: r.requestDigest };
    if (j.state === "running") {
      const expired = Date.now() >= r.deadline;
      if (expired || claim.cancel)
        await bounded((s) => adapter.cancel({ ...r }, { ...ticket }, s)).catch(
          () => {},
        );
      let receipt: Final;
      try {
        const found = await bounded((s) =>
          adapter.lookup({ ...r }, { ...ticket }, s),
        );
        guard(
          found.providerId === ticket.providerId &&
            found.requestDigest === ticket.requestDigest,
        );
        if (found.status === "running" && !expired) return "running";
        guard(
          found.status !== "running" &&
            ["failed", "canceled", "succeeded"].includes(found.status) &&
            id(found.evidence),
        );
        const { status, actualMicros, evidence, outputHash, outputReference } =
          found;
        count(actualMicros);
        if (status === "succeeded")
          guard(
            deferred
              ? outputReference && hash(outputReference)
              : outputHash && hash(outputHash),
          );
        receipt = {
          ...ticket,
          status,
          actualMicros,
          evidence,
          ...(status === "succeeded"
            ? deferred
              ? { outputReference }
              : { outputHash }
            : {}),
        };
      } catch {
        return update("running", async (job, b) => {
          await b.settle(budget(r), "unknown", null);
          job.state = "review";
        });
      }
      return update("running", async (job, b) => {
        await b.settle(budget(r), "fulfilled", receipt.actualMicros);
        job.receipt = receipt;
        job.state = receipt.status === "succeeded" ? "settled" : "resolved";
      });
    }
    const max = kind === "image" ? 8 * 1024 * 1024 : 32 * 1024 * 1024;
    if (deferred && j.receipt?.outputHash) {
      try {
        check(
          await bounded((s) => storage.load(output(r), max, s)),
          j.receipt.outputHash,
          max,
        );
        return update("settled", async (job) => {
          job.state = "stored";
        });
      } catch {
        /* Retry only the exact provider file. */
      }
    }
    const bytes = await bounded((s) =>
      adapter.download({ ...r }, { ...ticket }, s),
    );
    guard(bytes instanceof Uint8Array && bytes.length <= max);
    const h = deferred
      ? createHash("sha256").update(bytes).digest("hex")
      : j.receipt?.outputHash;
    guard(h);
    const data = check(bytes, h, max);
    if (deferred) {
      const state = await update("settled", async (job) => {
        guard(
          job.receipt &&
            (!job.receipt.outputHash || job.receipt.outputHash === h),
        );
        job.receipt.outputHash = h;
      });
      if (state !== "settled") return state;
    }
    await bounded((s) => storage.save(output(r), data, s));
    check(await bounded((s) => storage.load(output(r), max, s)), h, max);
    return update("settled", async (job) => {
      guard(job.receipt);
      job.receipt.outputHash = h;
      job.state = "stored";
    });
  }
  async function resolve(
    jobId: string,
    actualMicros: number,
    review: BudgetReview,
  ) {
    const audit = {
      actor: review.actor,
      reason: review.reason,
      evidence: review.evidence,
    };
    return transaction(async (sql, b) => {
      const { job } = await read(jobId, sql, true);
      if (job.state === "settled") {
        guard(
          actualMicros === job.receipt?.actualMicros &&
            id(audit.actor) &&
            id(audit.evidence) &&
            typeof audit.reason === "string" &&
            audit.reason.trim() &&
            audit.reason.length <= 512,
        );
      } else {
        guard(job.state === "review");
        await b.resolve(budget(job.request), "fulfilled", actualMicros, audit);
      }
      job.state = "resolved";
      job.review = audit;
      job.actualMicros = actualMicros;
      await save(sql, job);
    });
  }
  return {
    enqueue,
    cancel,
    tick,
    resolve,
    inspect: async (jobId: string) => {
      const { job, cancel } = await read(jobId);
      return {
        ...job,
        cancel,
        outputKey: job.state === "stored" ? output(job.request) : null,
      };
    },
    pending: async (limit = 50) => {
      guard(count(limit, 1) <= 500);
      return (
        await client.query(
          "SELECT data->'request'->>'jobId' AS id FROM " +
            table +
            " WHERE owner=$1 AND data->>'state' IN ('queued','submitting','running','settled') ORDER BY touched,k LIMIT $2",
          [digest([scope, account, route]), limit],
        )
      ).rows.map((row) => String(row.id));
    },
  };
}
