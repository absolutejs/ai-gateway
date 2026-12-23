import { request } from "node:https";
import {
  aiGatewayFailure,
  aiGatewayFailureKind,
  recordAIGatewayProblem,
  recordAIGatewaySuccess,
  type AIGatewayFailureKind,
} from "./healthLog";

export type Transport<B = string> = (
  path: string,
  headers: Record<string, string>,
  body?: B,
) => Promise<unknown>;

/* What a refusal says about the provider. A missing model is the gateway's
 * configuration; any other 4xx is about this request, not the provider. */
export const statusKind = (status: number): AIGatewayFailureKind =>
  status === 401
    ? "credentials"
    : status === 403
      ? "permission"
      : status === 404
        ? "configuration"
        : status === 408 || status === 504
          ? "timeout"
          : status === 429
            ? "busy"
            : status >= 500
              ? "down"
              : status >= 400
                ? "rejected"
                : "protocol";

/* OpenAI answers a used-up quota with 429 too; only the body tells them
 * apart, and a quota stays used up until someone pays. */
const QUOTA =
  /insufficient_quota|billing_hard_limit|exceeded your current quota/u;

/* The error stays generic (a provider's body may echo the request), with the
 * kind as a hint for `@absolutejs/ai-gateway/health`. */
export const gatewayError = (message: string, kind: AIGatewayFailureKind) =>
  aiGatewayFailure(kind, message);

// No redirects, SDK retries, pooled socket retries or host-supplied URLs.
export const transport =
  (connect: typeof request): Transport<string | Buffer> =>
  (path, headers, body) =>
    new Promise((resolve, reject) => {
      const provider = path === "/v1/rerank" ? "voyage" : "openai";
      let settled = false;
      const fail = (kind: AIGatewayFailureKind = "protocol") => {
        if (settled) return;
        settled = true;
        recordAIGatewayProblem("provider", provider, kind);
        reject(gatewayError("Gateway transport unavailable", kind));
      };
      // The deadline is the only signal, so an abort is always a timeout.
      const broken = (error: unknown) =>
        fail(
          error instanceof Error && error.name === "AbortError"
            ? "timeout"
            : aiGatewayFailureKind(error) === "timeout"
              ? "timeout"
              : "down",
        );
      const req = connect(
        {
          hostname:
            path === "/v1/rerank" ? "api.voyageai.com" : "api.openai.com",
          port: 443,
          path,
          method: body === undefined ? "GET" : "POST",
          agent: false,
          rejectUnauthorized: true,
          headers: {
            ...headers,
            ...(body === undefined
              ? {}
              : {
                  "Content-Type":
                    path === "/v1/audio/transcriptions"
                      ? headers["Content-Type"]!
                      : "application/json",
                  "Content-Length": String(Buffer.byteLength(body)),
                }),
          },
          signal: AbortSignal.timeout(60_000),
          maxHeaderSize: 16384,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("error", broken).on("aborted", () => fail("down"));
          const status = res.statusCode ?? 0;
          if (status === 429) {
            // Read a little of the refusal to tell a quota from a rate limit.
            const parts: Buffer[] = [];
            let read = 0;
            res.on("data", (chunk: Buffer) => {
              read += chunk.length;
              if (read <= 16384) parts.push(chunk);
              else res.destroy();
            });
            res.on("close", () =>
              fail(
                QUOTA.test(Buffer.concat(parts).toString("utf8"))
                  ? "quota"
                  : "busy",
              ),
            );
            return;
          }
          if (status !== 200) {
            res.destroy();
            fail(statusKind(status));
            return;
          }
          if (
            res.headers["content-encoding"] ||
            !/^application\/json(?:;|$)/i.test(
              res.headers["content-type"] ?? "",
            )
          ) {
            res.destroy();
            fail();
            return;
          }
          res.on("data", (chunk: Buffer) => {
            size += chunk.length;
            if (size > (path === "/v1/rerank" ? 1 : 4) * 1024 * 1024) {
              res.destroy();
              fail();
              return;
            }
            chunks.push(chunk);
          });
          res.on("end", () => {
            try {
              if (!res.complete) return fail("down");
              const payload = JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(chunks),
                ),
              );
              settled = true;
              recordAIGatewaySuccess("provider", provider);
              resolve(
                path === "/v1/embeddings" ||
                  path === "/v1/rerank" ||
                  path === "/v1/audio/transcriptions"
                  ? { requestId: res.headers["x-request-id"], payload }
                  : payload,
              );
            } catch {
              fail();
            }
          });
        },
      );
      req.on("error", broken);
      req.end(body);
    });
export const send = transport(request);
