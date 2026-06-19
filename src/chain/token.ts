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
    readonly tokenAddress: Address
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
    const logs = await this.publicClient.getLogs({
      address: this.tokenAddress,
      event: transferEvent,
      fromBlock: BigInt(fromBlock),
      toBlock: BigInt(toBlock)
    });

    return logs.flatMap((log) => {
      const decoded = decodeEventLog({
        abi: erc20Abi,
        data: log.data,
        topics: log.topics
      });

      if (decoded.eventName !== "Transfer") {
        return [];
      }

      const to = getAddress(decoded.args.to);
      if (!normalized.has(to.toLowerCase())) {
        return [];
      }

      return [{
        from: getAddress(decoded.args.from),
        to,
        value: decoded.args.value,
        transactionHash: log.transactionHash,
        blockNumber: Number(log.blockNumber),
        blockHash: log.blockHash,
        index: log.logIndex
      }];
    });
  }
}
