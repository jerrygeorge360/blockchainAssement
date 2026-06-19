import {
  Address,
  Chain,
  PublicClient,
  WalletClient,
  decodeEventLog,
  getAddress,
  isAddress,
  parseAbi,
  parseAbiItem
} from "viem";
import { SigningAccount } from "../wallets";
import { ChainReceipt, ChainSubmission } from "../blockchain/blockchainAdapter";

export const erc20Abi = parseAbi([
  "event Transfer(address indexed from, address indexed to, uint256 value)",
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function totalSupply() view returns (uint256)",
  "function balanceOf(address account) view returns (uint256)",
  "function mint(address to, uint256 value)",
  "function transfer(address to, uint256 value) returns (bool)"
]);

const transferEvent = parseAbiItem("event Transfer(address indexed from, address indexed to, uint256 value)");

export type TransferLog = {
  from: Address;
  to: Address;
  value: bigint;
  transactionHash: string;
  blockNumber: number;
  blockHash: string;
  index: number;
};

export class TokenClient {
  constructor(
    readonly publicClient: PublicClient,
    readonly walletClient: WalletClient,
    readonly chain: Chain,
    readonly tokenAddress: Address,
    // Max block span per eth_getLogs call. 0 = single unbounded call (local chains).
    // On public RPCs set this to the provider's limit (Alchemy free tier = 10).
    readonly maxLogRange = 0
  ) {}

  isAddress(address: string): boolean {
    return isAddress(address);
  }

  normalizeAddress(address: string): Address {
    return getAddress(address);
  }

  async currentBlockNumber(): Promise<number> {
    return Number(await this.publicClient.getBlockNumber());
  }

  nativeBalance(address: string): Promise<bigint> {
    return this.publicClient.getBalance({
      address: getAddress(address)
    });
  }

  nextNonce(address: string): Promise<number> {
    return this.publicClient.getTransactionCount({
      address: getAddress(address),
      blockTag: "pending"
    });
  }

  async balanceOf(address: string): Promise<bigint> {
    return this.publicClient.readContract({
      address: this.tokenAddress,
      abi: erc20Abi,
      functionName: "balanceOf",
      args: [getAddress(address)]
    });
  }

  async transfer(account: SigningAccount, to: string, amount: bigint, requestedNonce?: number): Promise<ChainSubmission> {
    const nonce = requestedNonce ?? await this.nextNonce(account.address);
    const txHash = await this.walletClient.writeContract({
      account,
      chain: this.chain,
      address: this.tokenAddress,
      abi: erc20Abi,
      functionName: "transfer",
      args: [getAddress(to), amount],
      nonce
    });
    return { txHash, nonce };
  }

  async waitForSuccess(txHash: string, confirmations = 1, timeoutMs?: number): Promise<void> {
    const receipt = await this.publicClient.waitForTransactionReceipt({
      hash: txHash as `0x${string}`,
      confirmations,
      timeout: timeoutMs
    });
    if (receipt.status !== "success") {
      throw new Error("CHAIN_TX_REVERTED");
    }
  }

  async transactionReceipt(txHash: string): Promise<ChainReceipt | null> {
    try {
      const receipt = await this.publicClient.getTransactionReceipt({
        hash: txHash as `0x${string}`
      });
      return { status: receipt.status === "success" ? "confirmed" : "reverted" };
    } catch (error) {
      if (error instanceof Error && error.name === "TransactionReceiptNotFoundError") {
        return null;
      }
      throw error;
    }
  }

  async getTransfersTo(addresses: string[], fromBlock: number, toBlock: number): Promise<TransferLog[]> {
    if (addresses.length === 0 || fromBlock > toBlock) {
      return [];
    }

    const normalized = new Set(addresses.map((address) => getAddress(address).toLowerCase()));
    // Walk the range in bounded windows so a single eth_getLogs never exceeds the RPC
    // provider's block-range limit (e.g. Alchemy free tier caps it at 10 blocks).
    const step = this.maxLogRange > 0 ? this.maxLogRange : toBlock - fromBlock + 1;
    const results: TransferLog[] = [];

    for (let start = fromBlock; start <= toBlock; start += step) {
      const end = Math.min(start + step - 1, toBlock);
      const logs = await this.publicClient.getLogs({
        address: this.tokenAddress,
        event: transferEvent,
        fromBlock: BigInt(start),
        toBlock: BigInt(end)
      });

      for (const log of logs) {
        const decoded = decodeEventLog({
          abi: erc20Abi,
          data: log.data,
          topics: log.topics
        });

        if (decoded.eventName !== "Transfer") {
          continue;
        }

        const to = getAddress(decoded.args.to);
        if (!normalized.has(to.toLowerCase())) {
          continue;
        }

        results.push({
          from: getAddress(decoded.args.from),
          to,
          value: decoded.args.value,
          transactionHash: log.transactionHash,
          blockNumber: Number(log.blockNumber),
          blockHash: log.blockHash,
          index: log.logIndex
        });
      }
    }

    return results;
  }
}
