import { watched } from "./store";
import { buildGateway, type GatewayOptions } from "./core";
import { send } from "./transport";
export { gatewaySchemaSql, model } from "./core";
export type { GatewayOptions, RunGrant, Price, TextRequest } from "./core";
export const createAIGateway = (options: GatewayOptions) =>
  buildGateway(watched(options), send);
import { buildEmbeddingGateway, type EmbeddingOptions } from "./embedding";
export type {
  EmbeddingGrant,
  EmbeddingOptions,
  EmbeddingPrice,
} from "./embedding";
export const createEmbeddingGateway = (options: EmbeddingOptions) =>
  buildEmbeddingGateway(watched(options), send);

import { buildRerankGateway, type RerankOptions } from "./rerank";
export type {
  RerankOptions,
  RerankGrant,
  RerankPrice,
  RerankRequest,
  RerankCandidate,
} from "./rerank";
export const createRerankGateway = (options: RerankOptions) =>
  buildRerankGateway(watched(options), send);
import { buildOCRGateway, type OCROptions } from "./ocr";
export { ocrBudgetScope } from "./ocr";
export type { OCRInput, OCROptions } from "./ocr";
export type { OCRPrice } from "./core";
export const createOCRGateway = (options: OCROptions) =>
  buildOCRGateway(watched(options), send);
import {
  buildTranscriptionGateway,
  type TranscriptionOptions,
} from "./transcription";
export type {
  TranscriptionOptions,
  TranscriptionGrant,
  TranscriptionPrice,
  TranscriptionInput,
} from "./transcription";
export { transcriptionBudgetScope } from "./transcription";
export const createTranscriptionGateway = (options: TranscriptionOptions) =>
  buildTranscriptionGateway(watched(options), send);
export {
  createMediaGateway,
  mediaBudgetScope,
  mediaInputKey,
  type MediaGrant,
  type MediaOptions,
} from "./media";
import { buildReplicateMediaGateway, type ReplicateOptions } from "./replicate";
import { replicateTransport } from "./replicateTransport";
export type { MediaBlobStore } from "./mediaStorage";
export type {
  ReplicateOptions,
  ReplicateTerms,
  MediaApproval,
  MediaWorkerOptions,
} from "./replicate";
export const createReplicateMediaGateway = (options: ReplicateOptions) =>
  buildReplicateMediaGateway(watched(options), replicateTransport);
