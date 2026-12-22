import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { digest, guard, id } from "./core";

// Structural subset of @absolutejs/blob, including its streaming read path.
export type MediaBlobStore = {
  put(key: string, bytes: Uint8Array): Promise<unknown>;
  getStream(key: string): Promise<ReadableStream<Uint8Array> | null>;
};
export function protectedMediaStore(
  tenant: string,
  blob: MediaBlobStore,
  key: Uint8Array,
) {
  guard(
    id(tenant) &&
      typeof blob?.put === "function" &&
      typeof blob.getStream === "function" &&
      key instanceof Uint8Array &&
      key.length === 32 &&
      key.some(Boolean),
  );
  const secret = Buffer.from(key);
  function path(k: string) {
    guard(/^[a-f0-9]{64}$/.test(k));
    return "media/v1/" + digest(tenant) + "/" + k;
  }
  return {
    async save(k: string, bytes: Uint8Array, signal: AbortSignal) {
      signal.throwIfAborted();
      const name = path(k),
        iv = randomBytes(12),
        enc = createCipheriv("aes-256-gcm", secret, iv);
      enc.setAAD(Buffer.from(name));
      const encrypted = Buffer.concat([
        iv,
        enc.update(bytes),
        enc.final(),
        enc.getAuthTag(),
      ]);
      await blob.put(name, encrypted);
    },
    async load(k: string, max: number, signal: AbortSignal) {
      signal.throwIfAborted();
      const name = path(k),
        stream = await blob.getStream(name);
      guard(stream);
      const reader = stream.getReader(),
        chunks: Buffer[] = [];
      const abort = () => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener("abort", abort, { once: true });
      try {
        let size = 0;
        for (;;) {
          signal.throwIfAborted();
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          guard(size <= max + 28);
          if (part.value.byteLength) chunks.push(Buffer.from(part.value));
        }
        signal.throwIfAborted();
        guard(size > 28);
        const sealed = Buffer.concat(chunks),
          dec = createDecipheriv("aes-256-gcm", secret, sealed.subarray(0, 12));
        dec.setAAD(Buffer.from(name));
        dec.setAuthTag(sealed.subarray(-16));
        return Buffer.concat([
          dec.update(sealed.subarray(12, -16)),
          dec.final(),
        ]);
      } catch {
        abort();
        throw Error("Protected media unavailable");
      } finally {
        signal.removeEventListener("abort", abort);
      }
    },
  };
}
