import { expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { request, RequestOptions } from "node:https";
import { transport } from "../src/transport";

test("one fixed HTTPS dispatch with no redirect, retry, partial JSON or unbounded response", async () => {
  for (const mode of [
    "redirect",
    "partial",
    "oversize",
    "compression",
    "disconnect",
    "invalid",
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
              ? Buffer.alloc(4194305)
              : Buffer.from(mode === "invalid" ? "{" : "{}"),
          );
          response.emit("end");
        },
      });
      return req;
    };
    const result = transport(connect as unknown as typeof request)(
      "/v1/responses",
      {},
      "{}",
    );
    if (mode === "valid") expect(await result).toEqual({});
    else await expect(result).rejects.toThrow("Gateway transport unavailable");
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      hostname: "api.openai.com",
      port: 443,
      method: "POST",
      agent: false,
      rejectUnauthorized: true,
    });
    expect(calls[0]?.signal).toBeDefined();
  }
});
