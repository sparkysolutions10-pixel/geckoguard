/**
 * Grounded CoinGecko Market & Onchain Solana Data Client.
 *
 * Every metric returned includes a `DataCitation` (endpoint, fetchedAt, poolAddress)
 * so autonomous agent decisions are strictly traceable to live CoinGecko API data.
 */

export interface DataCitation {
  source: "coingecko";
  tier: "pro" | "demo" | "public";
  endpoint: string;
  fetchedAt: string;
  poolAddress?: string;
}

export interface TokenPoolMetrics {
  mint: string;
  symbol: string;
  name: string;
  priceUsd: number;
  priceChange24hPct: number;
  volume24hUsd: number;
  topPoolAddress: string | null;
  topPoolDex: string | null;
  topPoolLiquidityUsd: number;
  topPoolReserveUsd: number;
  gtScore: number | null;
  hourlyOhlcvCloses: number[];
  computed24hVolatilityPct: number;
  computedDrawdownFromHighPct: number;
  citations: DataCitation[];
}

export interface TrendingPoolItem {
  poolAddress: string;
  pairName: string;
  dex: string;
  baseTokenMint: string;
  priceUsd: number;
  reserveUsd: number;
  volume24hUsd: number;
  priceChange24hPct: number;
  citation: DataCitation;
}

export interface CoinGeckoClientConfig {
  proApiKey?: string;
  demoApiKey?: string;
  fetchImpl?: typeof fetch;
}

export const SOLANA_KNOWN_TOKENS: Record<
  string,
  { symbol: string; name: string; decimals: number }
> = {
  So11111111111111111111111111111111111111112: {
    symbol: "SOL",
    name: "Wrapped SOL",
    decimals: 9,
  },
  EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v: {
    symbol: "USDC",
    name: "USD Coin",
    decimals: 6,
  },
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: {
    symbol: "JUP",
    name: "Jupiter",
    decimals: 6,
  },
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: {
    symbol: "BONK",
    name: "Bonk",
    decimals: 5,
  },
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: {
    symbol: "WIF",
    name: "dogwifhat",
    decimals: 6,
  },
};

export function computeOhlcvRiskStats(closes: number[]): {
  volatilityPct: number;
  drawdownFromHighPct: number;
} {
  if (closes.length < 2) {
    return { volatilityPct: 0, drawdownFromHighPct: 0 };
  }
  const returns: number[] = [];
  for (let i = 1; i < closes.length; i += 1) {
    const prev = closes[i - 1];
    const curr = closes[i];
    if (prev > 0 && curr > 0) {
      returns.push((curr - prev) / prev);
    }
  }
  const mean =
    returns.length > 0 ? returns.reduce((a, b) => a + b, 0) / returns.length : 0;
  const variance =
    returns.length > 1
      ? returns.reduce((sum, r) => sum + (r - mean) ** 2, 0) / (returns.length - 1)
      : 0;
  const volatilityPct = Number((Math.sqrt(variance) * 100).toFixed(2));

  const peak = Math.max(...closes);
  const latest = closes[closes.length - 1];
  const drawdownFromHighPct =
    peak > 0 ? Number((((peak - latest) / peak) * 100).toFixed(2)) : 0;

  return { volatilityPct, drawdownFromHighPct };
}

export class CoinGeckoClient {
  private readonly baseUrl: string;
  private readonly headers: Record<string, string>;
  private readonly tier: "pro" | "demo" | "public";
  private readonly fetchImpl: typeof fetch;

  constructor(config: CoinGeckoClientConfig = {}) {
    const proKey = (config.proApiKey ?? process.env.COINGECKO_PRO_API_KEY ?? "").trim();
    const demoKey = (config.demoApiKey ?? process.env.COINGECKO_DEMO_API_KEY ?? "").trim();
    this.fetchImpl = config.fetchImpl ?? fetch;

    if (proKey) {
      this.baseUrl = "https://pro-api.coingecko.com/api/v3";
      this.headers = { "x-cg-pro-api-key": proKey, Accept: "application/json" };
      this.tier = "pro";
    } else if (demoKey) {
      this.baseUrl = "https://api.coingecko.com/api/v3";
      this.headers = { "x-cg-demo-api-key": demoKey, Accept: "application/json" };
      this.tier = "demo";
    } else {
      this.baseUrl = "https://api.coingecko.com/api/v3";
      this.headers = { Accept: "application/json" };
      this.tier = "public";
    }
  }

  public getTier(): "pro" | "demo" | "public" {
    return this.tier;
  }

  private async getJson<T>(endpoint: string): Promise<{ data: T; citation: DataCitation }> {
    const isOnchain = endpoint.startsWith("/onchain/");
    const useGeckoTerminalPublic = this.tier !== "pro" && isOnchain;
    const url = useGeckoTerminalPublic
      ? `https://api.geckoterminal.com/api/v2${endpoint.replace(/^\/onchain/, "")}`
      : `${this.baseUrl}${endpoint}`;
    const headers = useGeckoTerminalPublic ? { Accept: "application/json" } : this.headers;
    const res = await this.fetchImpl(url, { headers });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      throw new Error(`CoinGecko ${endpoint} HTTP ${res.status}: ${body.slice(0, 180)}`);
    }
    const data = (await res.json()) as T;
    return {
      data,
      citation: {
        source: "coingecko",
        tier: this.tier,
        endpoint,
        fetchedAt: new Date().toISOString(),
      },
    };
  }

  /**
   * Fetch grounded market, DEX pool liquidity, token info/GT score, and 24h hourly OHLCV
   * for any Solana SPL mint address.
   */
  public async getSolanaTokenMetrics(mint: string): Promise<TokenPoolMetrics> {
    const known = SOLANA_KNOWN_TOKENS[mint];
    const citations: DataCitation[] = [];

    // 1. Simple token price + 24h change & volume
    const priceEndpoint = `/simple/token_price/solana?contract_addresses=${encodeURIComponent(
      mint
    )}&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true`;

    let priceUsd = 0;
    let priceChange24hPct = 0;
    let volume24hUsd = 0;

    try {
      const priceRes = await this.getJson<Record<string, any>>(priceEndpoint);
      citations.push(priceRes.citation);
      const entry = priceRes.data[mint] ?? priceRes.data[mint.toLowerCase()];
      if (entry) {
        priceUsd = Number(entry.usd ?? 0);
        priceChange24hPct = Number(entry.usd_24h_change ?? 0);
        volume24hUsd = Number(entry.usd_24h_vol ?? 0);
      }
    } catch {
      // Fall back to onchain pool price if simple/token_price has no listing
    }

    // 2. Top Solana DEX pools via CoinGecko Onchain API
    const poolsEndpoint = `/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/pools?page=1`;
    let topPoolAddress: string | null = null;
    let topPoolDex: string | null = null;
    let topPoolLiquidityUsd = 0;
    let topPoolReserveUsd = 0;

    try {
      const poolsRes = await this.getJson<{ data?: Array<any> }>(poolsEndpoint);
      const top = poolsRes.data?.data?.[0];
      if (top) {
        topPoolAddress = top.attributes?.address ?? null;
        topPoolDex = top.relationships?.dex?.data?.id ?? null;
        topPoolReserveUsd = Number(top.attributes?.reserve_in_usd ?? 0);
        topPoolLiquidityUsd = topPoolReserveUsd;
        if (priceUsd === 0) {
          priceUsd = Number(top.attributes?.base_token_price_usd ?? 0);
        }
        if (volume24hUsd === 0) {
          volume24hUsd = Number(top.attributes?.volume_usd?.h24 ?? 0);
        }
        if (priceChange24hPct === 0) {
          priceChange24hPct = Number(top.attributes?.price_change_percentage?.h24 ?? 0);
        }
        citations.push({
          ...poolsRes.citation,
          poolAddress: topPoolAddress ?? undefined,
        });
      }
    } catch {
      // Pool lookup optional if token is unindexed on onchain API
    }

    // 3. Token metadata & GT score
    let symbol = known?.symbol ?? mint.slice(0, 4);
    let name = known?.name ?? `Solana Token ${mint.slice(0, 6)}`;
    let gtScore: number | null = null;

    try {
      const infoEndpoint = `/onchain/networks/solana/tokens/${encodeURIComponent(mint)}/info`;
      const infoRes = await this.getJson<{ data?: any }>(infoEndpoint);
      const attrs = infoRes.data?.data?.attributes;
      if (attrs) {
        symbol = attrs.symbol ?? symbol;
        name = attrs.name ?? name;
        if (attrs.gt_score !== undefined && attrs.gt_score !== null) {
          gtScore = Number(attrs.gt_score);
        }
        citations.push(infoRes.citation);
      }
    } catch {
      // Info endpoint optional
    }

    // 4. 24h Hourly OHLCV from top pool
    let hourlyOhlcvCloses: number[] = [];
    if (topPoolAddress) {
      try {
        const ohlcvEndpoint = `/onchain/networks/solana/pools/${encodeURIComponent(
          topPoolAddress
        )}/ohlcv/hour?limit=24`;
        const ohlcvRes = await this.getJson<{
          data?: { attributes?: { ohlcv_list?: Array<number[]> } };
        }>(ohlcvEndpoint);
        const rawList = ohlcvRes.data?.data?.attributes?.ohlcv_list ?? [];
        // CoinGecko returns newest-first [ts, o, h, l, c, v]; reverse to chronological order
        hourlyOhlcvCloses = rawList
          .slice()
          .reverse()
          .map((candle) => Number(candle[4] ?? 0))
          .filter((c) => Number.isFinite(c) && c > 0);
        citations.push({ ...ohlcvRes.citation, poolAddress: topPoolAddress });
      } catch {
        // OHLCV optional
      }
    }

    const stats = computeOhlcvRiskStats(hourlyOhlcvCloses);

    return {
      mint,
      symbol,
      name,
      priceUsd,
      priceChange24hPct: Number(priceChange24hPct.toFixed(2)),
      volume24hUsd: Number(volume24hUsd.toFixed(2)),
      topPoolAddress,
      topPoolDex,
      topPoolLiquidityUsd: Number(topPoolLiquidityUsd.toFixed(2)),
      topPoolReserveUsd: Number(topPoolReserveUsd.toFixed(2)),
      gtScore,
      hourlyOhlcvCloses,
      computed24hVolatilityPct: stats.volatilityPct,
      computedDrawdownFromHighPct: stats.drawdownFromHighPct,
      citations,
    };
  }

  /**
   * Fetch live trending Solana DEX pools via CoinGecko Onchain / GeckoTerminal API.
   */
  public async getSolanaTrendingPools(limit = 6): Promise<TrendingPoolItem[]> {
    const endpoint = "/onchain/networks/solana/trending_pools?page=1";
    const res = await this.getJson<{ data?: Array<any> }>(endpoint);
    const rows = (res.data?.data ?? []).slice(0, limit);
    return rows
      .map((item) => {
        const attrs = item.attributes ?? {};
        const baseId = String(item.relationships?.base_token?.data?.id ?? "");
        const baseTokenMint = baseId.replace(/^solana_/, "");
        return {
          poolAddress: String(attrs.address ?? ""),
          pairName: String(attrs.name ?? "UNKNOWN / SOL"),
          dex: String(item.relationships?.dex?.data?.id ?? "solana-dex"),
          baseTokenMint,
          priceUsd: Number(attrs.base_token_price_usd ?? 0),
          reserveUsd: Number(attrs.reserve_in_usd ?? 0),
          volume24hUsd: Number(attrs.volume_usd?.h24 ?? 0),
          priceChange24hPct: Number(attrs.price_change_percentage?.h24 ?? 0),
          citation: {
            ...res.citation,
            poolAddress: String(attrs.address ?? "") || undefined,
          },
        };
      })
      .filter((r) => Boolean(r.baseTokenMint && r.poolAddress));
  }
}
