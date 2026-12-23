import { request } from "node:https";
import { guard } from "./core";
import {
  aiGatewayFailure,
  aiGatewayFailureKind,
  recordAIGatewayProblem,
  recordAIGatewaySuccess,
  type AIGatewayFailureKind,
} from "./healthLog";
import { statusKind } from "./transport";
export type ReplicateTransport = (
  url: URL,
  signal: AbortSignal,
  options: {
    token?: string;
    body?: string;
    seconds?: number;
    kind?: "image" | "video";
  },
) => Promise<Buffer>;
export const mediaTransport =
  (connect: typeof request): ReplicateTransport =>
  (url, signal, { token, body, seconds, kind }) =>
    new Promise((resolve, reject) => {
      let settled = false;
      const fail = (kind: AIGatewayFailureKind = "protocol") => {
        if (settled) return;
        settled = true;
        // The caller giving up is not Replicate failing.
        const cancelled =
          signal.aborted &&
          !(
            signal.reason instanceof Error &&
            signal.reason.name === "TimeoutError"
          );
        if (!cancelled)
          recordAIGatewayProblem(
            "provider",
            "replicate",
            signal.aborted ? "timeout" : kind,
          );
        reject(
          aiGatewayFailure(
            cancelled ? "error" : signal.aborted ? "timeout" : kind,
            "Unconfirmed media response",
          ),
        );
      };
      const broken = (error: unknown) =>
        fail(aiGatewayFailureKind(error) === "timeout" ? "timeout" : "down");
      const limit =
        kind === "video" ? 33554432 : kind === "image" ? 8388608 : 1048576;
      guard(
        url.protocol === "https:" &&
          !url.username &&
          !url.password &&
          !url.port &&
          !url.hash,
      );
      if (kind)
        guard(
          !token &&
            !body &&
            /^([a-z0-9-]+\.)*replicate\.delivery$/.test(url.hostname),
        );
      else guard(token && url.hostname === "api.replicate.com");
      signal.throwIfAborted();
      const req = connect(
        url,
        {
          agent: false,
          signal,
          method: body === undefined ? "GET" : "POST",
          maxHeaderSize: 16384,
          rejectUnauthorized: true,
          headers: {
            ...(token ? { Authorization: "Bearer " + token } : {}),
            ...(seconds ? { "Cancel-After": seconds + "s" } : {}),
            ...(body !== undefined
              ? {
                  "Content-Type": "application/json",
                  "Content-Length": String(Buffer.byteLength(body)),
                }
              : {}),
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          const type =
            kind === "video"
              ? "video/mp4"
              : kind === "image"
                ? "image/png"
                : "application/json";
          res.on("aborted", () => fail("down")).on("error", broken);
          const status = res.statusCode ?? 0;
          if (!(
            status === 200 ||
            (!kind && body !== undefined && status === 201)
          )) {
            res.destroy();
            // Replicate answers a spent prepaid balance with 402.
            fail(status === 402 ? "quota" : statusKind(status));
            return;
          }
          if (
            res.headers["content-encoding"] ||
            res.headers["content-type"]?.split(";")[0] !== type ||
            Number(res.headers["content-length"]) > limit
          ) {
            res.destroy();
            fail();
            return;
          }
          res.on("data", (c: Buffer) => {
            size += c.length;
            if (size > limit) {
              res.destroy();
              fail();
              return;
            }
            chunks.push(c);
          });
          res.on("end", () => {
            if (signal.aborted || !res.complete) return fail("down");
            if (!size) return fail();
            settled = true;
            recordAIGatewaySuccess("provider", "replicate");
            resolve(Buffer.concat(chunks));
          });
        },
      );
      req.on("error", broken);
      req.end(body);
    });

export const replicateTransport = mediaTransport(request);
