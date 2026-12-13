import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PublicKey } from "@solana/web3.js";
import { loadDotEnv } from "./env.js";
import { CoinGeckoClient, SOLANA_KNOWN_TOKENS } from "./coingecko.js";
import { SolanaService } from "./solana.js";
import {
  DEFAULT_RISK_POLICY,
  evaluateTokenRisk,
  type RiskPolicy,
} from "./agent.js";

loadDotEnv();

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");

const PORT = Number(process.env.PORT ?? 3080);
const coingecko = new CoinGeckoClient();
const solana = new SolanaService();

interface AutonomousScanItem {
  id: string;
  scannedAt: string;
  mint: string;
  symbol: string;
  pairName: string;
  dex: string;
  verdict: string;
  recommendedAction: string;
  priceUsd: number;
  liquidityUsd: number;
  drawdownPct: number;
  volatilityPct: number;
  summary: string;
  citationsCount: number;
}

let lastScanAt: string | null = null;
let activeScanPromise: Promise<void> | null = null;
let latestTrendingScans: AutonomousScanItem[] = [];
const autonomousFeed: AutonomousScanItem[] = [];
const sseClients = new Set<http.ServerResponse>();

function broadcastSse(event: string, payload: unknown): void {
  const frame = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
  for (const client of sseClients) {
    try {
      client.write(frame);
    } catch {
      sseClients.delete(client);
    }
  }
}

async function runAutonomousScanCycle(): Promise<void> {
  if (activeScanPromise) return activeScanPromise;
  activeScanPromise = (async () => {
    try {
      const trending = await coingecko.getSolanaTrendingPools(4);
      const items: AutonomousScanItem[] = [];
      for (const pool of trending) {
        try {
          const metrics = await coingecko.getSolanaTokenMetrics(pool.baseTokenMint);
          const assessment = evaluateTokenRisk(metrics);
          const item: AutonomousScanItem = {
            id: `${pool.baseTokenMint}-${Date.now()}`,
            scannedAt: new Date().toISOString(),
            mint: pool.baseTokenMint,
            symbol: assessment.symbol,
            pairName: pool.pairName,
            dex: pool.dex,
            verdict: assessment.verdict,
            recommendedAction: assessment.recommendedAction,
            priceUsd: assessment.metrics.priceUsd,
            liquidityUsd: assessment.metrics.topPoolLiquidityUsd,
            drawdownPct: assessment.metrics.drawdownFromHighPct,
            volatilityPct: assessment.metrics.volatility24hPct,
            summary: assessment.summary,
            citationsCount: assessment.citations.length,
          };
          items.push(item);
          autonomousFeed.unshift(item);
        } catch {
          // Skip single pool if transient API error occurs
        }
      }
      if (autonomousFeed.length > 20) {
        autonomousFeed.length = 20;
      }
      latestTrendingScans = items;
      lastScanAt = new Date().toISOString();
      broadcastSse("scan", { lastScanAt, items, feed: autonomousFeed });
    } catch {
      // Keep server resilient if upstream trending endpoint temporarily throttles
    } finally {
      activeScanPromise = null;
    }
  })();
  return activeScanPromise;
}

const ACTION_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Accept-Encoding",
  "X-Action-Version": "2.1.3",
  "X-Blockchain-Ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};

function sendJson(
  res: http.ServerResponse,
  status: number,
  body: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...ACTION_HEADERS,
    ...extraHeaders,
  });
  res.end(JSON.stringify(body, null, 2));
}

function parsePolicy(params: URLSearchParams): RiskPolicy {
  const num = (key: string, fallback: number) => {
    const raw = params.get(key);
    if (!raw) return fallback;
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
  };
  return {
    minPoolLiquidityUsd: num("minLiquidity", DEFAULT_RISK_POLICY.minPoolLiquidityUsd),
    maxDrawdownPct: num("maxDrawdown", DEFAULT_RISK_POLICY.maxDrawdownPct),
    maxVolatilityPct: num("maxVolatility", DEFAULT_RISK_POLICY.maxVolatilityPct),
    minGtScore: num("minGtScore", DEFAULT_RISK_POLICY.minGtScore),
    maxTradeSol: num("maxTradeSol", DEFAULT_RISK_POLICY.maxTradeSol),
  };
}

function isValidSolanaPubkey(value: string): boolean {
  try {
    new PublicKey(value);
    return true;
  } catch {
    return false;
  }
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  return raw ? (JSON.parse(raw) as Record<string, any>) : {};
}

const server = http.createServer(async (req, res) => {
  const method = req.method ?? "GET";
  const reqUrl = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);

  if (method === "OPTIONS") {
    res.writeHead(204, ACTION_HEADERS);
    res.end();
    return;
  }

  try {
    if (method === "GET" && reqUrl.pathname === "/") {
      const htmlPath = path.join(PUBLIC_DIR, "index.html");
      const html = fs.readFileSync(htmlPath, "utf8");
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(html);
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/health") {
      sendJson(res, 200, {
        ok: true,
        service: "geckoguard",
        coingeckoTier: coingecko.getTier(),
        solanaCluster: solana.getCluster(),
        defaultPolicy: DEFAULT_RISK_POLICY,
        knownTokens: SOLANA_KNOWN_TOKENS,
      });
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/evaluate") {
      const mint =
        reqUrl.searchParams.get("mint")?.trim() ||
        "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
      if (!isValidSolanaPubkey(mint)) {
        sendJson(res, 400, { error: "Invalid Solana mint address" });
        return;
      }
      const policy = parsePolicy(reqUrl.searchParams);
      const metrics = await coingecko.getSolanaTokenMetrics(mint);
      const assessment = evaluateTokenRisk(metrics, policy);
      sendJson(res, 200, { assessment, policy });
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/trending") {
      if (latestTrendingScans.length === 0) {
        await runAutonomousScanCycle();
      }
      sendJson(res, 200, {
        lastScanAt,
        items: latestTrendingScans,
        feed: autonomousFeed,
      });
      return;
    }

    if (method === "POST" && reqUrl.pathname === "/api/scan-now") {
      await runAutonomousScanCycle();
      sendJson(res, 200, {
        lastScanAt,
        items: latestTrendingScans,
        feed: autonomousFeed,
      });
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/stream") {
      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "Access-Control-Allow-Origin": "*",
      });
      res.write(
        `event: scan\ndata: ${JSON.stringify({
          lastScanAt,
          items: latestTrendingScans,
          feed: autonomousFeed,
        })}\n\n`
      );
      sseClients.add(res);
      req.on("close", () => {
        sseClients.delete(res);
      });
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/quote") {
      const mint = reqUrl.searchParams.get("mint")?.trim() || "";
      const amountAtomic = reqUrl.searchParams.get("amountAtomic")?.trim() || "1000000";
      if (!isValidSolanaPubkey(mint)) {
        sendJson(res, 400, { error: "Invalid Solana mint address" });
        return;
      }
      const quote = await solana.getJupiterExitQuote({
        inputMint: mint,
        amountAtomic,
      });
      sendJson(res, 200, { quote });
      return;
    }

    if (method === "GET" && reqUrl.pathname === "/api/wallet") {
      const address = reqUrl.searchParams.get("address")?.trim();
      if (!address) {
        sendJson(res, 400, { error: "Missing required ?address=<SOLANA_PUBKEY>" });
        return;
      }
      if (!isValidSolanaPubkey(address)) {
        sendJson(res, 400, { error: "Invalid Solana wallet address" });
        return;
      }
      const policy = parsePolicy(reqUrl.searchParams);
      const snapshot = await solana.getWalletSnapshot(address);
      const topHoldings = snapshot.holdings.slice(0, 6);
      const assessments = await Promise.all(
        topHoldings.map(async (h) => {
          const metrics = await coingecko.getSolanaTokenMetrics(h.mint);
          return {
            holding: h,
            assessment: evaluateTokenRisk(metrics, policy),
          };
        })
      );
      sendJson(res, 200, { snapshot, policy, assessments });
      return;
    }

    // Solana Actions / Blinks spec: /actions.json
    if (method === "GET" && reqUrl.pathname === "/actions.json") {
      sendJson(res, 200, {
        rules: [
          { pathPattern: "/api/actions/**", apiPath: "/api/actions/**" },
        ],
      });
      return;
    }

    // Solana Action GET metadata
    if (method === "GET" && reqUrl.pathname === "/api/actions/protect") {
      const mint =
        reqUrl.searchParams.get("mint")?.trim() ||
        "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
      const metrics = await coingecko.getSolanaTokenMetrics(mint);
      const assessment = evaluateTokenRisk(metrics);

      sendJson(res, 200, {
        type: "action",
        icon: "https://static.coingecko.com/s/coingecko-logo-8903d34ce19ca4be1c81f0db30e924154750d208683fad7ae6f2ce06c76d0a56.png",
        title: `GeckoGuard: ${assessment.symbol} (${assessment.verdict})`,
        description: `${assessment.summary} Source: CoinGecko ${metrics.topPoolAddress ?? mint}.`,
        label:
          assessment.verdict === "SAFE"
            ? `Anchor ${assessment.symbol} Safe Proof`
            : `Anchor ${assessment.symbol} Protect Alert`,
        links: {
          actions: [
            {
              label:
                assessment.verdict === "SAFE"
                  ? `Sign Grounded Audit Memo (${assessment.symbol})`
                  : `Sign Protective Guard Memo (${assessment.symbol})`,
              href: `/api/actions/protect?mint=${encodeURIComponent(mint)}`,
            },
          ],
        },
      });
      return;
    }

    // Solana Action POST -> returns signable serialized Solana Transaction
    if (method === "POST" && reqUrl.pathname === "/api/actions/protect") {
      const body = await readJsonBody(req);
      const account = String(body.account ?? "").trim();
      if (!account || !isValidSolanaPubkey(account)) {
        sendJson(res, 400, { error: "Missing or invalid Solana `account` in Action POST body" });
        return;
      }
      const mint =
        reqUrl.searchParams.get("mint")?.trim() ||
        "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
      if (!isValidSolanaPubkey(mint)) {
        sendJson(res, 400, { error: "Invalid Solana mint address" });
        return;
      }
      const mode = reqUrl.searchParams.get("mode")?.trim() || "swap";
      const amountAtomic = reqUrl.searchParams.get("amountAtomic")?.trim() || "1000000";
      const metrics = await coingecko.getSolanaTokenMetrics(mint);
      const assessment = evaluateTokenRisk(metrics);
      const memoText = `GeckoGuard|${assessment.symbol}|${assessment.verdict}|$${assessment.metrics.priceUsd}|liq=$${assessment.metrics.topPoolLiquidityUsd}|dd=${assessment.metrics.drawdownFromHighPct}%|cg=${assessment.evaluatedAt}`;

      if (mode === "swap") {
        const swapRes = await solana.buildJupiterSwapActionTx({
          account,
          inputMint: mint,
          amountAtomic,
          fallbackMemoText: memoText,
        });
        sendJson(res, 200, {
          type: "transaction",
          transaction: swapRes.transactionBase64,
          mode: swapRes.mode,
          outUsdcUi: swapRes.outUsdcUi ?? null,
          priceImpactPct: swapRes.priceImpactPct ?? null,
          routeLabels: swapRes.routeLabels ?? [],
          message:
            swapRes.mode === "jupiter_swap"
              ? `Jupiter Exit-to-USDC (${swapRes.outUsdcUi} USDC via ${
                  swapRes.routeLabels?.join(" -> ") || "Jupiter"
                }) • Grounded by CoinGecko (${assessment.citations.length} citations)`
              : `Grounded by CoinGecko (${assessment.citations.length} citations): ${assessment.summary}`,
        });
        return;
      }

      const { transactionBase64 } = await solana.buildProtectiveActionTx({
        account,
        memoText,
      });

      sendJson(res, 200, {
        type: "transaction",
        transaction: transactionBase64,
        mode: "memo_proof",
        message: `Grounded by CoinGecko (${assessment.citations.length} citations): ${assessment.summary}`,
      });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (err: any) {
    sendJson(res, 500, { error: err?.message ?? "Internal server error" });
  }
});

server.listen(PORT, () => {
  console.log(
    `🦎 GeckoGuard running at http://localhost:${PORT} (CoinGecko tier: ${coingecko.getTier()}, Solana: ${solana.getCluster()})`
  );
  void runAutonomousScanCycle();
  setInterval(() => {
    void runAutonomousScanCycle();
  }, 45_000).unref();
});
