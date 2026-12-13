import {
  Connection,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";

export const TOKEN_PROGRAM_ID = new PublicKey(
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"
);
export const MEMO_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);
export const SOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const JUPITER_LITE_API = "https://lite-api.jup.ag/swap/v1";

export interface JupiterExitQuote {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  outUsdcUi: number;
  priceImpactPct: number;
  routeLabels: string[];
  rawQuote: Record<string, any>;
}

export interface WalletTokenHolding {
  mint: string;
  uiAmount: number;
  decimals: number;
}

export interface WalletSnapshot {
  address: string;
  cluster: string;
  solBalance: number;
  holdings: WalletTokenHolding[];
  fetchedAt: string;
}

export class SolanaService {
  private readonly connection: Connection;
  private readonly cluster: string;

  constructor(
    rpcUrl = process.env.SOLANA_RPC_URL ?? "https://api.mainnet-beta.solana.com",
    cluster = process.env.SOLANA_CLUSTER ?? "mainnet-beta"
  ) {
    this.connection = new Connection(rpcUrl, "confirmed");
    this.cluster = cluster;
  }

  public getCluster(): string {
    return this.cluster;
  }

  /**
   * Read live SOL + SPL token balances for any valid Solana address.
   */
  public async getWalletSnapshot(address: string): Promise<WalletSnapshot> {
    const pubkey = new PublicKey(address);
    const [lamports, tokenAccounts] = await Promise.all([
      this.connection.getBalance(pubkey),
      this.connection.getParsedTokenAccountsByOwner(pubkey, {
        programId: TOKEN_PROGRAM_ID,
      }),
    ]);

    const solBalance = Number((lamports / 1e9).toFixed(6));
    const holdings: WalletTokenHolding[] = [
      { mint: SOL_MINT, uiAmount: solBalance, decimals: 9 },
    ];

    for (const acc of tokenAccounts.value) {
      const info = acc.account.data.parsed?.info;
      const mint = info?.mint as string | undefined;
      const tokenAmount = info?.tokenAmount;
      const uiAmount = Number(tokenAmount?.uiAmount ?? 0);
      const decimals = Number(tokenAmount?.decimals ?? 0);
      if (mint && uiAmount > 0) {
        holdings.push({ mint, uiAmount, decimals });
      }
    }

    return {
      address: pubkey.toBase58(),
      cluster: this.cluster,
      solBalance,
      holdings,
      fetchedAt: new Date().toISOString(),
    };
  }

  /**
   * Build an unsigned base64-serialized Solana Action (Blink) transaction containing
   * a grounded on-chain Memo attestation + optional protective SOL reserve transfer.
   */
  public async buildProtectiveActionTx(opts: {
    account: string;
    memoText: string;
    vaultAddress?: string;
    protectLamports?: number;
  }): Promise<{ transactionBase64: string; blockhash: string }> {
    const payer = new PublicKey(opts.account);
    const { blockhash, lastValidBlockHeight } =
      await this.connection.getLatestBlockhash("confirmed");

    const tx = new Transaction({
      feePayer: payer,
      blockhash,
      lastValidBlockHeight,
    });

    tx.add(
      new TransactionInstruction({
        keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
        programId: MEMO_PROGRAM_ID,
        data: Buffer.from(opts.memoText.slice(0, 280), "utf8"),
      })
    );

    if (opts.vaultAddress && opts.protectLamports && opts.protectLamports > 0) {
      tx.add(
        SystemProgram.transfer({
          fromPubkey: payer,
          toPubkey: new PublicKey(opts.vaultAddress),
          lamports: opts.protectLamports,
        })
      );
    }

    const serialized = tx.serialize({
      requireAllSignatures: false,
      verifySignatures: false,
    });

    return {
      transactionBase64: serialized.toString("base64"),
      blockhash,
    };
  }

  /**
   * Fetch a live Jupiter Swap-to-USDC protective exit quote for any SPL mint.
   */
  public async getJupiterExitQuote(opts: {
    inputMint: string;
    amountAtomic: string;
    slippageBps?: number;
  }): Promise<JupiterExitQuote> {
    const slippageBps = opts.slippageBps ?? 100;
    const url = `${JUPITER_LITE_API}/quote?inputMint=${encodeURIComponent(
      opts.inputMint
    )}&outputMint=${USDC_MINT}&amount=${encodeURIComponent(
      opts.amountAtomic
    )}&slippageBps=${slippageBps}`;
    const res = await fetch(url, { headers: { Accept: "application/json" } });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      throw new Error(`Jupiter quote HTTP ${res.status}: ${txt.slice(0, 140)}`);
    }
    const raw = (await res.json()) as Record<string, any>;
    const routeLabels: string[] = Array.isArray(raw.routePlan)
      ? raw.routePlan
          .map((step: any) => step?.swapInfo?.label)
          .filter((x: unknown): x is string => typeof x === "string")
      : [];
    const outAmount = String(raw.outAmount ?? "0");
    return {
      inputMint: opts.inputMint,
      outputMint: USDC_MINT,
      inAmount: String(raw.inAmount ?? opts.amountAtomic),
      outAmount,
      outUsdcUi: Number((Number(outAmount) / 1e6).toFixed(4)),
      priceImpactPct: Number((Number(raw.priceImpactPct ?? 0) * 100).toFixed(4)),
      routeLabels,
      rawQuote: raw,
    };
  }

  /**
   * Build a signable Solana Action (Blink) transaction:
   * uses a live Jupiter Swap-to-USDC transaction when a route exists,
   * or falls back to an on-chain Memo risk-attestation transaction.
   */
  public async buildJupiterSwapActionTx(opts: {
    account: string;
    inputMint: string;
    amountAtomic: string;
    fallbackMemoText: string;
    slippageBps?: number;
  }): Promise<{
    transactionBase64: string;
    mode: "jupiter_swap" | "memo_proof";
    outUsdcUi?: number;
    priceImpactPct?: number;
    routeLabels?: string[];
  }> {
    if (opts.inputMint === USDC_MINT) {
      const memo = await this.buildProtectiveActionTx({
        account: opts.account,
        memoText: opts.fallbackMemoText,
      });
      return { transactionBase64: memo.transactionBase64, mode: "memo_proof" };
    }

    try {
      const quote = await this.getJupiterExitQuote({
        inputMint: opts.inputMint,
        amountAtomic: opts.amountAtomic,
        slippageBps: opts.slippageBps,
      });
      const swapRes = await fetch(`${JUPITER_LITE_API}/swap`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          quoteResponse: quote.rawQuote,
          userPublicKey: new PublicKey(opts.account).toBase58(),
          wrapAndUnwrapSol: true,
          dynamicComputeUnitLimit: true,
        }),
      });
      if (swapRes.ok) {
        const swapJson = (await swapRes.json()) as { swapTransaction?: string };
        if (swapJson.swapTransaction) {
          return {
            transactionBase64: swapJson.swapTransaction,
            mode: "jupiter_swap",
            outUsdcUi: quote.outUsdcUi,
            priceImpactPct: quote.priceImpactPct,
            routeLabels: quote.routeLabels,
          };
        }
      }
    } catch {
      // Fall back to deterministic on-chain Memo proof if Jupiter route is unavailable
    }

    const memo = await this.buildProtectiveActionTx({
      account: opts.account,
      memoText: opts.fallbackMemoText,
    });
    return { transactionBase64: memo.transactionBase64, mode: "memo_proof" };
  }
}
