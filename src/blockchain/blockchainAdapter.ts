import { User } from "../types";
import { SigningAccount } from "../wallets";

export type ChainTransfer = {
  from: string;
  to: string;
  value: bigint;
  transactionHash: string;
  blockNumber: number;
  blockHash: string;
  index: number;
};

export type ChainSubmission = {
  txHash: string;
  nonce: number;
};

export type ChainReceipt = {
  status: "confirmed" | "reverted";
};

export interface BlockchainAdapter {
  readonly chainId: number;
  isAddress(address: string): boolean;
  normalizeAddress(address: string): string;
  deriveDepositAddress(index: number): string;
  treasuryAccount(): SigningAccount;
  depositAccount(user: User): SigningAccount;
  currentBlockNumber(): Promise<number>;
  blockHash(blockNumber: number): Promise<string>;
  tokenBalance(address: string): Promise<bigint>;
  nativeBalance(address: string): Promise<bigint>;
  nextNonce(address: string): Promise<number>;
  transfersTo(addresses: string[], fromBlock: number, toBlock: number): Promise<ChainTransfer[]>;
  transferFromTreasury(toAddress: string, amount: bigint, nonce?: number): Promise<ChainSubmission>;
  transferFromDeposit(user: User, toAddress: string, amount: bigint, nonce?: number): Promise<ChainSubmission>;
  waitForSuccess(txHash: string, confirmations?: number, timeoutMs?: number): Promise<void>;
  transactionReceipt(txHash: string): Promise<ChainReceipt | null>;
}
