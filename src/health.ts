/**
 * `@absolutejs/ai-gateway/health` — health checks of the AI gateway, for
 * `@absolutejs/health`. They are described, so a status page can import
 * them, and they are for the team.
 *
 *   const checker = createHealthChecker({ checks: createAIGatewayHealthChecks() });
 *
 * Nothing to wire: every gateway records its providers' answers and its
 * store's. A failed call blocks spend for review, which is right for money
 * but says nothing about why; these checks say why. Messages name providers,
 * store operations and outcome kinds only: never a prompt, key or response.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  aiGatewayCounts,
  aiGatewayHealthEvents,
  type AIGatewayFailureKind,
  type AIGatewayHealthEvent,
  type AIGatewayHealthSeries,
} from "./healthLog.js";

export {
  clearAIGatewayHealthLog,
  recordAIGatewayFailure,
  recordAIGatewayProblem,
  recordAIGatewaySuccess,
  AI_GATEWAY_FAILURE,
  aiGatewayFailure,
  aiGatewayFailureKind,
  type AIGatewayFailureKind,
  type AIGatewayHealthEvent,
  type AIGatewayHealthSeries,
} from "./healthLog.js";

export type AIGatewayHealthCheckName =
  "ai_gateway_providers" | "ai_gateway_store";

export type AIGatewayHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly AIGatewayHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<AIGatewayHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/ai-gateway";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* A refused key, a used-up quota or a missing table stops everything
 * until someone fixes it. */
const LASTING: readonly AIGatewayHealthEvent["kind"][] = [
  "configuration",
  "credentials",
  "permission",
  "quota",
  "schema",
];
const REASONS: Partial<Record<AIGatewayFailureKind, string>> = {
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  protocol: ": it answers in a way the app doesn't expect",
  readonly: ": it only accepts reads",
  schema: ": its tables are missing or out of date",
  rejected: ": it refuses the request",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly AIGatewayHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (
  events: readonly AIGatewayHealthEvent[],
  words: Partial<Record<AIGatewayFailureKind, string>> = REASONS,
) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (words[first.kind] ?? REASONS[first.kind] ?? "")
    : "";
};

/* A provider's refusals in its own terms. */
const PROVIDER_REASONS: Partial<Record<AIGatewayFailureKind, string>> = {
  configuration: ": the model the gateway asks for isn't there",
  credentials: ": it refuses the API key",
  permission: ": the API key can't use this model or project",
  protocol: ": its answers don't match what the gateway accepts",
  quota: ": the account is out of quota or credit",
};

/* The store's refusals in the database's terms. */
const STORE_REASONS: Partial<Record<AIGatewayFailureKind, string>> = {
  credentials: ": the database refuses the app's login",
  permission: ": the app's role can't use the billing_spend tables",
  schema: ": the billing_spend tables aren't there (run gatewaySchemaSql)",
};

export const createAIGatewayHealthChecks = (
  options: AIGatewayHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: AIGatewayHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: AIGatewayHealthSeries,
    words: { failed: string; working: string },
    settings: {
      keys?: (key: string) => boolean;
      quiet?: AIGatewayFailureKind;
      reasons?: Partial<Record<AIGatewayFailureKind, string>>;
      share?: number;
    } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = aiGatewayHealthEvents(series).filter(
      (event) => event.at >= since && (settings.keys?.(event.key) ?? true),
    );
    const byPart = new Map<string, AIGatewayHealthEvent[]>();
    for (const event of events)
      byPart.set(event.key, [...(byPart.get(event.key) ?? []), event]);
    const parts = [...byPart].map(([key, own]) => {
      const counts = aiGatewayCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1), settings.reasons)}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row, settings.reasons)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures, settings.reasons)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "ai_gateway_providers",
    {
      summary:
        "An AI provider (OpenAI, Voyage, Replicate) fails, times out, rate limits the gateway or refuses its key. Each failed call blocks its spend for review, so work stops while billing stays safe. Each provider is judged by itself; a refused key, a key without access, a missing model or a used-up quota fails at once.",
      title: "AI providers",
    },
    () =>
      judge(
        "provider",
        {
          failed: "An AI provider failed",
          working: "AI providers answer",
        },
        { quiet: "rejected", reasons: PROVIDER_REASONS },
      ),
  );

  add(
    "ai_gateway_store",
    {
      summary:
        "The PostgreSQL store that holds spend receipts fails or refuses the app. Without it the gateway can't record a call before making it, so it makes none. A refused login, a missing table or a role without access fails at once.",
      title: "AI spend receipts",
    },
    () =>
      judge(
        "store",
        {
          failed: "The AI spend store failed",
          working: "The AI spend store answers",
        },
        { reasons: STORE_REASONS },
      ),
  );

  return checks;
};
