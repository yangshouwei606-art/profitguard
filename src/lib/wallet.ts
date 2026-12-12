import { pick } from './i18n.ts';
// Read-only Solana wallet connect (Phantom via window.solana).
// ProfitGuard NEVER requests a signature or a transaction. It only reads
// the public key, SOL balance and token accounts over public RPC.

export interface WalletState {
  address: string;
  solBalance: number | null;
  tokenAccounts: { mint: string; amount: number }[];
}

interface SolanaProvider {
  isPhantom?: boolean;
  publicKey?: { toString(): string };
  connect: (opts?: { onlyIfTrusted?: boolean }) => Promise<{ publicKey: { toString(): string } }>;
  disconnect?: () => Promise<void>;
}

function provider(): SolanaProvider | null {
  const w = window as unknown as { solana?: SolanaProvider };
  return w.solana ?? null;
}

export function hasWallet(): boolean {
  return provider() !== null;
}

async function rpc(method: string, params: unknown[]): Promise<any> {
  const res = await fetch('https://api.mainnet-beta.solana.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`Solana RPC HTTP ${res.status}`);
  const json = await res.json();
  if (json.error) throw new Error(json.error.message || 'Solana RPC error');
  return json.result;
}

export async function connectWalletReadOnly(): Promise<WalletState> {
  const p = provider();
  if (!p) throw new Error(pick('No Solana wallet found. Install Phantom, or keep using paper trading.', '未找到 Solana 钱包。请安装 Phantom，或继续使用模拟盘。'));
  const { publicKey } = await p.connect();
  const address = publicKey.toString();

  let solBalance: number | null = null;
  let tokenAccounts: WalletState['tokenAccounts'] = [];
  try {
    const bal = await rpc('getBalance', [address]);
    solBalance = (bal?.value ?? 0) / 1e9;
  } catch {
    /* balance is best-effort */
  }
  try {
    const res = await rpc('getTokenAccountsByOwner', [
      address,
      { programId: 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA' },
      { encoding: 'jsonParsed' },
    ]);
    tokenAccounts = (res?.value ?? [])
      .map((v: any) => ({
        mint: v.account.data.parsed.info.mint as string,
        amount: Number(v.account.data.parsed.info.tokenAmount.uiAmount ?? 0),
      }))
      .filter((t: { amount: number }) => t.amount > 0)
      .sort((a: { amount: number }, b: { amount: number }) => b.amount - a.amount)
      .slice(0, 12);
  } catch {
    /* token list is best-effort */
  }
  return { address, solBalance, tokenAccounts };
}

export function shortAddress(addr: string): string {
  return addr.length > 10 ? `${addr.slice(0, 4)}…${addr.slice(-4)}` : addr;
}
