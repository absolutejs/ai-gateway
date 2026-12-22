import { request } from "node:https";

export type Transport = (
  path: string,
  headers: Record<string, string>,
  body?: string,
) => Promise<unknown>;

// No redirects, SDK retries, pooled socket retries or host-supplied URLs.
export const transport =
  (connect: typeof request): Transport =>
  (path, headers, body) =>
    new Promise((resolve, reject) => {
      const fail = () => reject(new Error("Gateway transport unavailable"));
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
                  "Content-Type": "application/json",
                  "Content-Length": String(Buffer.byteLength(body)),
                }),
          },
          signal: AbortSignal.timeout(60_000),
          maxHeaderSize: 16384,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let size = 0;
          res.on("error", fail).on("aborted", fail);
          if (
            res.statusCode !== 200 ||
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
              if (!res.complete) return fail();
              const payload = JSON.parse(
                new TextDecoder("utf-8", { fatal: true }).decode(
                  Buffer.concat(chunks),
                ),
              );
              resolve(
                path === "/v1/embeddings" || path === "/v1/rerank"
                  ? { requestId: res.headers["x-request-id"], payload }
                  : payload,
              );
            } catch {
              fail();
            }
          });
        },
      );
      req.on("error", fail);
      req.end(body);
    });
export const send = transport(request);
