import { beforeEach, describe, expect, test } from "bun:test";
import { SpendBlocked } from "@absolutejs/billing/spend";
import { EventEmitter } from "node:events";
import type { request } from "node:https";
import {
  clearAIGatewayHealthLog,
  createAIGatewayHealthChecks,
} from "../src/health";
import { mediaTransport } from "../src/replicateTransport";
import { watchGatewayClient } from "../src/store";
import { transport } from "../src/transport";

const check = (name: string) => {
  const found = createAIGatewayHealthChecks({ graceMs: 0 }).find(
    (definition) => definition.name === name,
  );
  if (!found) throw new Error(`no ${name}`);
  return found.check();
};

type Answer =
  { status: number; body?: string; type?: string } | { error: Error };

/* A connection that answers once, the way node:https does. */
const connecting =
  (answer: Answer) =>
  (...args: unknown[]) => {
    // node:https takes (options, callback) or (url, options, callback).
    const receive = args.at(-1) as (res: EventEmitter) => void;
    const req = Object.assign(new EventEmitter(), {
      end() {
        if ("error" in answer) {
          req.emit("error", answer.error);
          return;
        }
        const response = Object.assign(new EventEmitter(), {
          complete: true,
          destroy() {
            response.emit("close");
          },
          headers: { "content-type": answer.type ?? "application/json" },
          statusCode: answer.status,
        });
        receive(response);
        response.emit("data", Buffer.from(answer.body ?? "{}"));
        response.emit("end");
        response.emit("close");
      },
    });
    return req;
  };

const openai = (answer: Answer, path = "/v1/responses") =>
  transport(connecting(answer) as unknown as typeof request)(path, {}, "{}");

const aborted = (name: "AbortError" | "TimeoutError") =>
  Object.assign(new Error("aborted"), { name });

beforeEach(clearAIGatewayHealthLog);

describe("ai_gateway_providers", () => {
  test("a refused key fails at once and the error says only that it failed", async () => {
    const failure = await openai({ status: 401, body: "sk-PRIVATE" }).catch(
      (error: unknown) => error,
    );
    expect(String(failure)).toBe("Error: Gateway transport unavailable");
    expect(await check("ai_gateway_providers")).toMatchObject({
      message: "An AI provider failed: it refuses the API key",
      observed: { failing: ["openai"] },
      status: "fail",
    });
  });

  test("a used-up quota fails at once; a rate limit only warns", async () => {
    await openai({
      status: 429,
      body: '{"error":{"code":"insufficient_quota"}}',
    }).catch(() => undefined);
    expect(await check("ai_gateway_providers")).toMatchObject({
      message: "An AI provider failed: the account is out of quota or credit",
      status: "fail",
    });
    clearAIGatewayHealthLog();
    await openai({
      status: 429,
      body: '{"error":{"code":"rate_limit"}}',
    }).catch(() => undefined);
    expect(await check("ai_gateway_providers")).toMatchObject({
      message:
        "An AI provider failed 1 time in the last 15 min: it is rate limiting or out of capacity",
      status: "warn",
    });
  });

  test("Voyage is judged apart from OpenAI, and outages and timeouts are named", async () => {
    for (let i = 0; i < 3; i += 1)
      await openai({ status: 503 }, "/v1/rerank").catch(() => undefined);
    await openai({ status: 200 });
    expect(await check("ai_gateway_providers")).toMatchObject({
      message: "An AI provider failed 3 times in a row: it can't be reached",
      observed: { failing: ["voyage"], successes: 1 },
      status: "fail",
    });
    clearAIGatewayHealthLog();
    await openai({ error: aborted("AbortError") }).catch(() => undefined);
    expect(await check("ai_gateway_providers")).toMatchObject({
      message:
        "An AI provider failed 1 time in the last 15 min: it doesn't answer in time",
    });
  });

  test("a refused request is about the request, until it keeps happening", async () => {
    await openai({ status: 400 }).catch(() => undefined);
    expect(await check("ai_gateway_providers")).toMatchObject({
      status: "pass",
    });
    await openai({ status: 400 }).catch(() => undefined);
    await openai({ status: 400 }).catch(() => undefined);
    expect(await check("ai_gateway_providers")).toMatchObject({
      status: "fail",
    });
  });

  test("Replicate: a spent balance fails at once; the caller cancelling doesn't count", async () => {
    const replicate = (answer: Answer, signal = new AbortController().signal) =>
      mediaTransport(connecting(answer) as unknown as typeof request)(
        new URL("https://api.replicate.com/v1/account"),
        signal,
        { token: "r8_key" },
      );
    const cancel = new AbortController();
    cancel.abort();
    await replicate({ status: 200 }, cancel.signal).catch(() => undefined);
    expect(await check("ai_gateway_providers")).toMatchObject({
      status: "pass",
    });
    // The deadline passes while Replicate is still answering.
    const deadline = new AbortController();
    await mediaTransport(((_options: unknown) => {
      const req = Object.assign(new EventEmitter(), {
        end() {
          deadline.abort(aborted("TimeoutError"));
          req.emit("error", aborted("AbortError"));
        },
      });
      return req;
    }) as unknown as typeof request)(
      new URL("https://api.replicate.com/v1/account"),
      deadline.signal,
      { token: "r8_key" },
    ).catch(() => undefined);
    expect(await check("ai_gateway_providers")).toMatchObject({
      message:
        "An AI provider failed 1 time in the last 15 min: it doesn't answer in time",
    });
    await replicate({ status: 402 }).catch(() => undefined);
    expect(await check("ai_gateway_providers")).toMatchObject({
      observed: { failing: ["replicate"] },
      status: "fail",
    });
  });
});

describe("ai_gateway_store", () => {
  const sqlError = (code: string) =>
    Object.assign(new Error("db said no"), { code });

  test("a missing table fails at once and names the fix", async () => {
    const client = watchGatewayClient({
      query: async () => {
        throw sqlError("42P01");
      },
      transaction: async (run) => run({ query: async () => ({ rows: [] }) }),
    });
    await client.query("SELECT 1", []).catch(() => undefined);
    expect(await check("ai_gateway_store")).toMatchObject({
      message:
        "The AI spend store failed: the billing_spend tables aren't there (run gatewaySchemaSql)",
      status: "fail",
    });
  });

  test("the gateway refusing inside a transaction is policy, not the store", async () => {
    const client = watchGatewayClient({
      query: async () => ({ rows: [] }),
      transaction: async (run) => run({ query: async () => ({ rows: [] }) }),
    });
    for (let i = 0; i < 5; i += 1)
      await client
        .transaction(async (sql) => {
          await sql.query("SELECT 1", []);
          throw new SpendBlocked("policy");
        })
        .catch(() => undefined);
    expect(await check("ai_gateway_store")).toMatchObject({
      observed: { failures: 0 },
      status: "pass",
    });
    expect(watchGatewayClient(client)).toBe(client);
  });

  test("a refused query inside a transaction is the store", async () => {
    const client = watchGatewayClient({
      query: async () => ({ rows: [] }),
      transaction: async (run) =>
        run({
          query: async () => {
            throw sqlError("28P01");
          },
        }),
    });
    await client
      .transaction((sql) => sql.query("SELECT 1", []))
      .catch(() => undefined);
    expect(await check("ai_gateway_store")).toMatchObject({
      message:
        "The AI spend store failed: the database refuses the app's login",
      status: "fail",
    });
  });
});
