import { buildGateway, type GatewayOptions } from "./core";
import { send } from "./transport";
export { gatewaySchemaSql, model } from "./core";
export type { GatewayOptions, RunGrant, Price, TextRequest } from "./core";
export const createAIGateway = (options: GatewayOptions) =>
  buildGateway(options, send);
import { buildEmbeddingGateway, type EmbeddingOptions } from "./embedding";
export type {
  EmbeddingGrant,
  EmbeddingOptions,
  EmbeddingPrice,
} from "./embedding";
export const createEmbeddingGateway = (options: EmbeddingOptions) =>
  buildEmbeddingGateway(options, send);

import { buildRerankGateway, type RerankOptions } from "./rerank";
export type {
  RerankOptions,
  RerankGrant,
  RerankPrice,
  RerankRequest,
  RerankCandidate,
} from "./rerank";
export const createRerankGateway = (options: RerankOptions) =>
  buildRerankGateway(options, send);
import { buildOCRGateway, type OCROptions } from "./ocr";
export { ocrBudgetScope } from "./ocr";
export type { OCRInput, OCROptions } from "./ocr";
export type { OCRPrice } from "./core";
export const createOCRGateway = (options: OCROptions) =>
  buildOCRGateway(options, send);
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
  buildTranscriptionGateway(options, send);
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
  buildReplicateMediaGateway(options, replicateTransport);
