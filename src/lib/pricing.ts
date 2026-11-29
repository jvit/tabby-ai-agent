/**
 * Token usage accounting and formatting helpers.
 *
 * Cost is always taken verbatim from the endpoint response (the non-standard
 * `usage.cost` extension exposed by OpenRouter / RouterAI and compatible
 * gateways). No local price table is used: when the endpoint does not report a
 * cost we simply show tokens and mark the cost as unavailable.
 */

/** Usage reported for a single completion request. */
export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens?: number;
  /** Server-reported monetary cost, when the endpoint exposes it. */
  cost?: number;
  /** Server-reported currency symbol or code, when the endpoint exposes it. */
  currency?: string;
}

/** Accumulated usage across every request of a chat session. */
export interface SessionUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedTokens: number;
  /** Sum of server-reported costs across the session. */
  totalCost: number;
  /** True once at least one request returned a monetary cost. */
  hasCost: boolean;
  /** Currency symbol/code reported by the endpoint; empty when unknown. */
  currency: string;
}

export function emptySessionUsage(): SessionUsage {
  return {
    promptTokens: 0,
    completionTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    totalCost: 0,
    hasCost: false,
    currency: "",
  };
}

/** Returns a new session-usage object with a single request folded in. */
export function addUsage(
  session: SessionUsage,
  usage: TokenUsage,
): SessionUsage {
  const hasCost = session.hasCost || typeof usage.cost === "number";
  return {
    promptTokens: session.promptTokens + usage.promptTokens,
    completionTokens: session.completionTokens + usage.completionTokens,
    totalTokens: session.totalTokens + usage.totalTokens,
    cachedTokens: session.cachedTokens + (usage.cachedTokens ?? 0),
    totalCost: session.totalCost + (usage.cost ?? 0),
    hasCost,
    currency: usage.currency ?? session.currency,
  };
}

/** Formats a token count compactly (e.g. 950, 12.3k, 1.5M). */
export function formatTokens(count: number): string {
  if (!Number.isFinite(count) || count <= 0) {
    return "0";
  }
  if (count < 1000) {
    return String(Math.round(count));
  }
  if (count < 1_000_000) {
    return `${(count / 1000).toFixed(count < 10_000 ? 1 : 0)}k`;
  }
  return `${(count / 1_000_000).toFixed(1)}M`;
}

/** Formats a monetary amount: endpoint currency when known, else word "cost". */
export function formatCost(amount: number, currency = ""): string {
  if (!Number.isFinite(amount)) {
    return "—";
  }
  // Keep small gateway costs readable while trimming noise on larger sums.
  const digits = amount > 0 && amount < 0.01 ? 6 : 4;
  const fixed = amount.toFixed(digits).replace(/0+$/, "").replace(/\.$/, "");
  const value = fixed === "" ? "0" : fixed;
  const label = currency.trim();
  if (!label) {
    // No currency reported: word "cost" goes after the amount.
    return `${value} cost`;
  }
  // Letter codes and words read better with a space; symbol glyphs attach.
  const separator = /^[A-Za-z]/.test(label) ? " " : "";
  return `${label}${separator}${value}`;
}

/** Compact one-line summary, e.g. "12.3k tokens · cost 0.0061". */
export function summarizeUsage(usage: SessionUsage): string {
  const tokens = `${formatTokens(usage.totalTokens)} tokens`;
  if (!usage.hasCost) {
    return tokens;
  }
  return `${tokens} · ${formatCost(usage.totalCost, usage.currency)}`;
}
