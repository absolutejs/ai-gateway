import { request } from "node:https";
import { guard } from "./core";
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
      const fail = () => reject(Error("Unconfirmed media response"));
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
          res.on("aborted", fail).on("error", fail);
          if (
            !(
              res.statusCode === 200 ||
              (!kind && body !== undefined && res.statusCode === 201)
            ) ||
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
            if (!res.complete || !size || signal.aborted) return fail();
            resolve(Buffer.concat(chunks));
          });
        },
      );
      req.on("error", fail);
      req.end(body);
    });

export const replicateTransport = mediaTransport(request);
