import { describe, it, expect } from "vitest";
import { Keypair, Transaction } from "@solana/web3.js";
import {
  CoinGeckoClient,
  computeOhlcvRiskStats,
  type TokenPoolMetrics,
} from "../src/coingecko.js";
import { evaluateTokenRisk, DEFAULT_RISK_POLICY } from "../src/agent.js";
import { SolanaService } from "../src/solana.js";

describe("GeckoGuard — CoinGecko Grounding & Solana Policy Engine", () => {
  it("computes 24h volatility and drawdown from chronological OHLCV closes", () => {
    const closes = [1.0, 1.1, 1.2, 0.9, 0.96];
    const stats = computeOhlcvRiskStats(closes);
    expect(stats.drawdownFromHighPct).toBe(20); // (1.2 - 0.96) / 1.2 = 20%
    expect(stats.volatilityPct).toBeGreaterThan(0);
  });

  it("parses CoinGecko simple price, onchain pool, info, and OHLCV with citations", async () => {
    const mint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("/simple/token_price/")) {
        return new Response(
          JSON.stringify({
            [mint]: { usd: 1.05, usd_24h_change: -3.2, usd_24h_vol: 42000000 },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/pools?page=1")) {
        return new Response(
          JSON.stringify({
            data: [
              {
                attributes: {
                  address: "POOL_JUP_USDC_123",
                  reserve_in_usd: "2500000",
                },
                relationships: { dex: { data: { id: "orca" } } },
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes("/info")) {
        return new Response(
          JSON.stringify({
            data: { attributes: { symbol: "JUP", name: "Jupiter", gt_score: 88.5 } },
          }),
          { status: 200 }
        );
      }
      if (url.includes("/ohlcv/hour")) {
        return new Response(
          JSON.stringify({
            data: {
              attributes: {
                ohlcv_list: [
                  [1700003600, 1.04, 1.06, 1.03, 1.05, 1000],
                  [1700000000, 1.02, 1.05, 1.01, 1.04, 900],
                ],
              },
            },
          }),
          { status: 200 }
        );
      }
      return new Response("Not found", { status: 404 });
    };

    const cg = new CoinGeckoClient({ proApiKey: "test-key", fetchImpl: mockFetch });
    expect(cg.getTier()).toBe("pro");

    const metrics = await cg.getSolanaTokenMetrics(mint);
    expect(metrics.symbol).toBe("JUP");
    expect(metrics.topPoolAddress).toBe("POOL_JUP_USDC_123");
    expect(metrics.topPoolLiquidityUsd).toBe(2_500_000);
    expect(metrics.gtScore).toBe(88.5);
    expect(metrics.citations.length).toBe(4);
  });

  it("evaluates SAFE vs TRIGGER_PROTECT deterministically from grounded metrics", () => {
    const safeToken: TokenPoolMetrics = {
      mint: "So11111111111111111111111111111111111111112",
      symbol: "SOL",
      name: "Wrapped SOL",
      priceUsd: 185,
      priceChange24hPct: 2.1,
      volume24hUsd: 900_000_000,
      topPoolAddress: "POOL_SOL",
      topPoolDex: "raydium",
      topPoolLiquidityUsd: 15_000_000,
      topPoolReserveUsd: 15_000_000,
      gtScore: 95,
      hourlyOhlcvCloses: [182, 184, 185],
      computed24hVolatilityPct: 0.9,
      computedDrawdownFromHighPct: 0,
      citations: [],
    };
    const safeRes = evaluateTokenRisk(safeToken, DEFAULT_RISK_POLICY);
    expect(safeRes.verdict).toBe("SAFE");
    expect(safeRes.recommendedAction).toBe("HOLD");

    const riskyToken: TokenPoolMetrics = {
      ...safeToken,
      symbol: "RUG",
      topPoolLiquidityUsd: 12_000,
      computedDrawdownFromHighPct: 28,
      gtScore: 22,
    };
    const riskyRes = evaluateTokenRisk(riskyToken, DEFAULT_RISK_POLICY);
    expect(riskyRes.verdict).toBe("TRIGGER_PROTECT");
    expect(riskyRes.recommendedAction).toBe("PROTECT_VIA_BLINK");
    expect(riskyRes.violations.length).toBe(3);

    const unindexedToken: TokenPoolMetrics = {
      ...safeToken,
      symbol: "GHOST",
      priceUsd: 0,
      topPoolAddress: null,
      topPoolDex: null,
      topPoolLiquidityUsd: 0,
      gtScore: null,
    };
    const unindexedRes = evaluateTokenRisk(unindexedToken, DEFAULT_RISK_POLICY);
    expect(unindexedRes.verdict).toBe("TRIGGER_PROTECT");
    expect(unindexedRes.violations.some((v) => v.rule === "NO_INDEXED_DEX_POOL")).toBe(true);
  });

  it("builds a valid serializable Solana Action (Blink) Memo transaction", async () => {
    const sol = new SolanaService("https://api.mainnet-beta.solana.com", "mainnet-beta");
    // Stub getLatestBlockhash so unit tests remain 100% offline
    (sol as any).connection.getLatestBlockhash = async () => ({
      blockhash: Keypair.generate().publicKey.toBase58(),
      lastValidBlockHeight: 123456,
    });

    const payer = Keypair.generate().publicKey.toBase58();
    const res = await sol.buildProtectiveActionTx({
      account: payer,
      memoText: "GeckoGuard|JUP|SAFE|$1.05",
    });

    const parsed = Transaction.from(Buffer.from(res.transactionBase64, "base64"));
    expect(parsed.instructions.length).toBe(1);
    expect(parsed.feePayer?.toBase58()).toBe(payer);
  });
});
