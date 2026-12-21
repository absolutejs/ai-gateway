import { buildGateway, type GatewayOptions } from "./core";
import { send } from "./transport";
export { gatewaySchemaSql, model } from "./core";
export type { GatewayOptions, RunGrant, Price, TextRequest } from "./core";
export const createAIGateway = (options: GatewayOptions) =>
  buildGateway(options, send);
