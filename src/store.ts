import { SpendBlocked } from "@absolutejs/billing/spend";
import type { GatewayOptions } from "./core";
import { recordAIGatewayFailure, recordAIGatewaySuccess } from "./healthLog";

type Client = GatewayOptions["client"];
type Sql = Parameters<Parameters<Client["transaction"]>[0]>[0];

const WATCHED = Symbol.for("@absolutejs/ai-gateway/watched/store");

/* Every query is recorded for `ai_gateway_store`. A transaction counts as
 * the store failing only when the database refused it: the gateway's own
 * refusals inside one (`SpendBlocked`) are policy, not the store. */
const watchSql = <S extends Sql>(sql: S): S =>
  Object.assign(Object.create(sql) as S, {
    query: async (...args: Parameters<S["query"]>) => {
      try {
        const result = await Reflect.apply(sql.query, sql, args);
        recordAIGatewaySuccess("store", "query");
        return result;
      } catch (error) {
        if (!(error instanceof SpendBlocked))
          recordAIGatewayFailure("store", "query", error);
        throw error;
      }
    },
  });

export const watchGatewayClient = (client: Client): Client => {
  if (Reflect.get(client, WATCHED) === true) return client;
  return Object.assign(watchSql(client), {
    [WATCHED]: true,
    transaction: async <T>(run: (sql: Sql) => Promise<T>) => {
      try {
        const result = await client.transaction((sql) => run(watchSql(sql)));
        recordAIGatewaySuccess("store", "transaction");
        return result;
      } catch (error) {
        if (!(error instanceof SpendBlocked))
          recordAIGatewayFailure("store", "transaction", error);
        throw error;
      }
    },
  });
};

/** The same options, with the store's answers recorded. */
export const watched = <Options extends { client: Client }>(
  options: Options,
): Options => ({ ...options, client: watchGatewayClient(options.client) });
