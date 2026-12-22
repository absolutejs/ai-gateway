#!/usr/bin/env bash
# Run against the packed gateway and an installed RAG. No real credentials.
set -eu
root=$(mktemp -d /tmp/embedding-consumer.XXXXXXXX)
trap 'rm -rf "$root"' EXIT
bun pm pack --ignore-scripts --quiet --filename "$root/gateway.tgz"
cp scripts/rag-consumer.mjs "$root/consumer.test.mjs"
cd "$root"
echo '{"private":true}' > package.json
bun add --ignore-scripts ./gateway.tgz "${RAG_SPEC:-@absolutejs/rag@0.36.0}" "${VOICE_SPEC:-@absolutejs/voice-openai-whisper@0.2.0}" @absolutejs/voice@0.1.0 @absolutejs/documents@0.3.0 @absolutejs/ai@0.13.0 @absolutejs/billing@0.27.0 @absolutejs/sync@4.0.0 elysia@2.0.0-rc.1 @electric-sql/pglite@0.3.16 pdf-lib@1.17.1
bun test consumer.test.mjs
