# GeckoGuard 🦎🛡️

**Autonomous Solana Portfolio & Liquidity Risk-Guard AI Agent powered by live CoinGecko Onchain & Market Data.**

- **Live Hosted App & Blink Endpoint:** https://geckoguard.onrender.com
- **Solana Actions Spec:** https://geckoguard.onrender.com/actions.json

Built for the **CoinGecko × Superteam Solana Hackathon** (*AI Agents with CoinGecko Data* track, Dec 2026).

---

## How CoinGecko API Is Used

GeckoGuard never invents market numbers. Every risk decision in [`src/agent.ts`](src/agent.ts) is strictly grounded in live responses from [`src/coingecko.ts`](src/coingecko.ts) and attaches exact `DataCitation` records (endpoint, API tier, pool address, UTC timestamp):

- **Market Prices & 24h Volume:** `GET /simple/token_price/solana`
- **Onchain Solana DEX Pool Liquidity:** `GET /onchain/networks/solana/tokens/{mint}/pools`
- **Autonomous Long-Tail Trending Pool Radar:** `GET /onchain/networks/solana/trending_pools` (45s background loop + live SSE `/api/stream`)
- **Token Security & GT Score:** `GET /onchain/networks/solana/tokens/{mint}/info`
- **24h Hourly OHLCV Candles:** `GET /onchain/networks/solana/pools/{pool}/ohlcv/hour?limit=24` (used to compute realized hourly volatility and drawdown-from-high)

Data [Powered by CoinGecko API](https://www.coingecko.com/en/api).

---

## How Solana Is Used

1. **Live RPC Wallet & SPL Token Scanner (`src/solana.ts`):** Queries `getBalance` and `getParsedTokenAccountsByOwner` on Solana (`mainnet-beta` or `devnet`) to scan every held SPL mint in real time.
2. **Solana Actions / Blinks + Jupiter Swap-to-USDC (`GET /actions.json`, `GET/POST /api/actions/protect`):** Implements the Solana Actions spec (`X-Action-Version: 2.1.3`), generating either a live **Jupiter Swap-to-USDC** protective exit transaction (`lite-api.jup.ag/swap/v1`) or an on-chain `MemoSq4g...` risk-attestation transaction.

---

## Quickstart

```bash
git clone https://github.com/sparkysolutions10-pixel/geckoguard.git
cd geckoguard
npm install
cp .env.example .env   # Add your COINGECKO_PRO_API_KEY (or COINGECKO_DEMO_API_KEY)
```

### Run Unit Tests & Typecheck

```bash
npm run typecheck
npm test
npm run build
```

### Start Dashboard + Solana Action Server

```bash
npm run dev
# Open http://localhost:3080
```

### Run CLI Agent

```bash
# Evaluate a single Solana SPL token
npm run agent -- JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN --token

# Scan a live Solana wallet's holdings
npm run agent -- <SOLANA_WALLET_PUBKEY>
```

---

## Screenshots

### 1. Live Token Risk Assessment (`JUP` — `SAFE (HOLD)`)
![GeckoGuard JUP Assessment](docs/screenshots/jup-safe-assessment.png)

### 2. Solana Action (Blink) Protective Exit Transaction (`BONK`)
![GeckoGuard BONK Solana Blink](docs/screenshots/bonk-solana-blink.png)

### 3. Autonomous Long-Tail Pool Radar + Jupiter Exit-to-USDC Blink
![GeckoGuard Autonomous Radar and Jupiter Blink](docs/screenshots/autonomous-radar-jupiter-blink.png)

---

## One-Click Cloud Deploy (Render)

Deploy your own live instance in 2 clicks using [`render.yaml`](render.yaml):

- [Deploy GeckoGuard to Render](https://render.com/deploy?repo=https://github.com/sparkysolutions10-pixel/geckoguard)

---

## License

MIT
