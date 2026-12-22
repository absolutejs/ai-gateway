import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { request, RequestOptions } from "node:https";
import { transport } from "../src/transport";

test("one fixed HTTPS dispatch with no redirect, retry, partial JSON or unbounded response", async () => {
  for (const path of ["/v1/responses", "/v1/rerank"])
    for (const mode of [
      "redirect",
      "partial",
      "oversize",
      "compression",
      "disconnect",
      "invalid",
      "invalid-utf8",
      "valid",
    ]) {
      const calls: RequestOptions[] = [];
      const connect = (
        options: RequestOptions,
        receive: (res: EventEmitter) => void,
      ) => {
        calls.push(options);
        const req = Object.assign(new EventEmitter(), {
          end() {
            if (mode === "disconnect") {
              req.emit("error", Error("PRIVATE"));
              return;
            }
            const response = Object.assign(new EventEmitter(), {
              destroy: () => {},
              headers: {
                "content-type": "application/json",
                "content-encoding": mode === "compression" ? "gzip" : undefined,
                location: "https://other.invalid",
              },
              statusCode: mode === "redirect" ? 307 : 200,
              complete: mode !== "partial",
            });
            receive(response);
            response.emit(
              "data",
              mode === "oversize"
                ? Buffer.from(
                    "{}" +
                      " ".repeat(path === "/v1/rerank" ? 1048576 : 4194304),
                  )
                : mode === "invalid-utf8"
                  ? Buffer.from([34, 255, 34])
                  : Buffer.from(mode === "invalid" ? "{" : "{}"),
            );
            response.emit("end");
          },
        });
        return req;
      };
      const result = transport(connect as unknown as typeof request)(
        path,
        {},
        "{}",
      );
      if (mode === "valid")
        expect(await result).toEqual(
          path === "/v1/rerank" ? { requestId: undefined, payload: {} } : {},
        );
      else
        await expect(result).rejects.toThrow("Gateway transport unavailable");
      expect(calls).toHaveLength(1);
      expect(calls[0]).toMatchObject({
        hostname: path === "/v1/rerank" ? "api.voyageai.com" : "api.openai.com",
        port: 443,
        method: "POST",
        agent: false,
        rejectUnauthorized: true,
      });
      expect(calls[0]?.signal).toBeDefined();
    }
});

import { mediaTransport } from "../src/replicateTransport";
test("media uses fixed origins, no redirected credentials or automatic replay, and bounded transfers", async () => {
  const calls: RequestOptions[] = [];
  const signal = AbortSignal.timeout(5000);
  let status = 307;
  const send = mediaTransport(((
    url: URL,
    opts: RequestOptions,
    cb: (r: EventEmitter) => void,
  ) => {
    calls.push(opts);
    return Object.assign(new EventEmitter(), {
      end() {
        const r = Object.assign(new EventEmitter(), {
          destroy() {},
          statusCode: status,
          complete: true,
          headers: { "content-type": "image/png", "content-length": "8388609" },
        });
        cb(r);
      },
    });
  }) as unknown as typeof import("node:https").request);
  const file = new URL("https://cdn.replicate.delivery/x");
  for (const url of [
    "http://replicate.delivery/a",
    "https://replicate.delivery.example/x",
    "https://user@replicate.delivery/x",
  ])
    await expect(
      send(new URL(url), signal, { kind: "image" }),
    ).rejects.toThrow();
  await expect(
    send(file, signal, { kind: "image", token: "fixture" }),
  ).rejects.toThrow();
  expect(calls.length).toBe(0);
  await expect(
    send(new URL("https://api.replicate.com/v1/predictions"), signal, {
      token: "fixture",
      body: "{}",
      seconds: 10,
    }),
  ).rejects.toThrow();
  expect(calls).toHaveLength(1);
  expect(calls[0]?.headers).toMatchObject({ "Cancel-After": "10s" });
  status = 200;
  await expect(send(file, signal, { kind: "image" })).rejects.toThrow();
  expect(calls[1]?.headers).toEqual({});
});
