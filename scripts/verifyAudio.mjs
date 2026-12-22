import { audioChunks, prepareAudio } from "@absolutejs/documents/audio";
for (const seconds of [1, 61]) {
  const wav = Buffer.alloc(44 + seconds * 32000);
  wav.set(audioChunks(new Uint8Array(2))[0].wav);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.writeUInt32LE(wav.length - 44, 40);
  try {
    const parts = await prepareAudio(wav, {
      maxFileBytes: 4000000,
      maxSeconds: 120,
    });
    if (parts.reduce((n, c) => n + c.samples, 0) !== seconds * 16000)
      throw Error("unexpected samples");
    console.log("Decoded", seconds, "seconds", parts.length, "chunks");
  } catch (e) {
    console.error("Offline fixture decoder failed", e.diagnostics ?? e.name);
    throw e;
  }
}
