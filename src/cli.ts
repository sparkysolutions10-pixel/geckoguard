import { loadDotEnv } from "./env.js";
import { CoinGeckoClient } from "./coingecko.js";
import { SolanaService } from "./solana.js";
import { DEFAULT_RISK_POLICY, evaluateTokenRisk } from "./agent.js";

loadDotEnv();

async function main() {
  const arg = process.argv[2]?.trim();
  const mode = process.argv[3]?.trim();

  const coingecko = new CoinGeckoClient();
  const solana = new SolanaService();

  console.log("==================================================");
  console.log("🦎 GeckoGuard — Grounded Solana Risk-Guard Agent");
  console.log(`CoinGecko Tier: ${coingecko.getTier()} | Solana: ${solana.getCluster()}`);
  console.log("==================================================");

  if (!arg || mode === "--token") {
    const mint = arg || "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
    const metrics = await coingecko.getSolanaTokenMetrics(mint);
    const assessment = evaluateTokenRisk(metrics, DEFAULT_RISK_POLICY);
    console.log(JSON.stringify(assessment, null, 2));
    return;
  }

  // Treat argument as Solana wallet address if length 32..44 and not --token
  const snapshot = await solana.getWalletSnapshot(arg);
  console.log(`Wallet: ${snapshot.address} | SOL: ${snapshot.solBalance} | Tokens: ${snapshot.holdings.length}`);

  for (const h of snapshot.holdings.slice(0, 6)) {
    const metrics = await coingecko.getSolanaTokenMetrics(h.mint);
    const assessment = evaluateTokenRisk(metrics, DEFAULT_RISK_POLICY);
    console.log(
      `\n[${assessment.verdict}] ${assessment.symbol} (bal=${h.uiAmount}) -> ${assessment.summary}`
    );
    console.log(`  Citations: ${assessment.citations.map((c) => c.endpoint).join(" | ")}`);
  }
}

main().catch((err) => {
  console.error("GeckoGuard CLI error:", err?.message ?? err);
  process.exit(1);
});
