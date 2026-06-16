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
  transfersTo(addresses: string[], fromBlock: number, toBlock: number): Promise<ChainTransfer[]>;
  transferFromTreasury(toAddress: string, amount: bigint): Promise<string>;
  transferFromDeposit(user: User, toAddress: string, amount: bigint): Promise<string>;
  waitForSuccess(txHash: string, confirmations?: number): Promise<void>;
}
