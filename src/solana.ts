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
}
