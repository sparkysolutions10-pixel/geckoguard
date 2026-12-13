import type { DataCitation, TokenPoolMetrics } from "./coingecko.js";

export interface RiskPolicy {
  minPoolLiquidityUsd: number;
  maxDrawdownPct: number;
  maxVolatilityPct: number;
  minGtScore: number;
  maxTradeSol: number;
}

export const DEFAULT_RISK_POLICY: RiskPolicy = {
  minPoolLiquidityUsd: 100_000,
  maxDrawdownPct: 12,
  maxVolatilityPct: 6,
  minGtScore: 50,
  maxTradeSol: 0.5,
};

export type GuardVerdict = "SAFE" | "WARN" | "TRIGGER_PROTECT";

export interface PolicyViolation {
  rule: string;
  observed: string;
  threshold: string;
  severity: "WARN" | "CRITICAL";
}

export interface AgentRiskAssessment {
  mint: string;
  symbol: string;
  name: string;
  verdict: GuardVerdict;
  recommendedAction: "HOLD" | "MONITOR" | "PROTECT_VIA_BLINK";
  summary: string;
  violations: PolicyViolation[];
  metrics: {
    priceUsd: number;
    priceChange24hPct: number;
    volume24hUsd: number;
    topPoolAddress: string | null;
    topPoolDex: string | null;
    topPoolLiquidityUsd: number;
    gtScore: number | null;
    volatility24hPct: number;
    drawdownFromHighPct: number;
  };
  citations: DataCitation[];
  evaluatedAt: string;
}

/**
 * Evaluate a Solana token deterministically against `RiskPolicy` using ONLY
 * grounded CoinGecko API metrics and citations.
 */
export function evaluateTokenRisk(
  metrics: TokenPoolMetrics,
  policy: RiskPolicy = DEFAULT_RISK_POLICY
): AgentRiskAssessment {
  const violations: PolicyViolation[] = [];

  if (metrics.topPoolAddress === null) {
    violations.push({
      rule: "NO_INDEXED_DEX_POOL",
      observed: "No indexed Solana DEX pool found",
      threshold: `>= $${policy.minPoolLiquidityUsd.toLocaleString("en-US")}`,
      severity: metrics.priceUsd === 0 ? "CRITICAL" : "WARN",
    });
  } else if (metrics.topPoolLiquidityUsd < policy.minPoolLiquidityUsd) {
    violations.push({
      rule: "MIN_POOL_LIQUIDITY_USD",
      observed: `$${metrics.topPoolLiquidityUsd.toLocaleString("en-US")}`,
      threshold: `$${policy.minPoolLiquidityUsd.toLocaleString("en-US")}`,
      severity: "CRITICAL",
    });
  }

  if (metrics.computedDrawdownFromHighPct > policy.maxDrawdownPct) {
    violations.push({
      rule: "MAX_24H_DRAWDOWN_PCT",
      observed: `${metrics.computedDrawdownFromHighPct}%`,
      threshold: `${policy.maxDrawdownPct}%`,
      severity: "CRITICAL",
    });
  }

  if (metrics.computed24hVolatilityPct > policy.maxVolatilityPct) {
    violations.push({
      rule: "MAX_24H_VOLATILITY_PCT",
      observed: `${metrics.computed24hVolatilityPct}%`,
      threshold: `${policy.maxVolatilityPct}%`,
      severity: "WARN",
    });
  }

  if (metrics.gtScore !== null && metrics.gtScore < policy.minGtScore) {
    violations.push({
      rule: "MIN_COINGECKO_GT_SCORE",
      observed: `${metrics.gtScore}`,
      threshold: `${policy.minGtScore}`,
      severity: "WARN",
    });
  }

  const hasCritical = violations.some((v) => v.severity === "CRITICAL");
  const verdict: GuardVerdict = hasCritical
    ? "TRIGGER_PROTECT"
    : violations.length > 0
      ? "WARN"
      : "SAFE";

  const recommendedAction =
    verdict === "TRIGGER_PROTECT"
      ? "PROTECT_VIA_BLINK"
      : verdict === "WARN"
        ? "MONITOR"
        : "HOLD";

  const poolLabel = metrics.topPoolAddress
    ? `pool ${metrics.topPoolAddress.slice(0, 6)}... (${metrics.topPoolDex ?? "dex"})`
    : "no indexed DEX pool";

  const summary =
    verdict === "SAFE"
      ? `${metrics.symbol} ($${metrics.priceUsd}) passes all risk rules on ${poolLabel} with $${metrics.topPoolLiquidityUsd.toLocaleString("en-US")} liquidity, ${metrics.computedDrawdownFromHighPct}% 24h drawdown, and ${metrics.computed24hVolatilityPct}% hourly volatility.`
      : `${metrics.symbol} ($${metrics.priceUsd}) flagged ${verdict} due to ${violations
          .map((v) => `${v.rule} (${v.observed} vs ${v.threshold})`)
          .join(", ")}.`;

  return {
    mint: metrics.mint,
    symbol: metrics.symbol,
    name: metrics.name,
    verdict,
    recommendedAction,
    summary,
    violations,
    metrics: {
      priceUsd: metrics.priceUsd,
      priceChange24hPct: metrics.priceChange24hPct,
      volume24hUsd: metrics.volume24hUsd,
      topPoolAddress: metrics.topPoolAddress,
      topPoolDex: metrics.topPoolDex,
      topPoolLiquidityUsd: metrics.topPoolLiquidityUsd,
      gtScore: metrics.gtScore,
      volatility24hPct: metrics.computed24hVolatilityPct,
      drawdownFromHighPct: metrics.computedDrawdownFromHighPct,
    },
    citations: metrics.citations,
    evaluatedAt: new Date().toISOString(),
  };
}
