import { Balance, ContractDeployment, Job, Payout, Sweep, User } from "../types";

export interface MoneyMovementRepository {
  close(): Promise<void>;
  findUser(userId: string): Promise<User | null>;
  listUsers(): Promise<User[]>;
  createUser(id: string, depositAddress: string, derivationIndex: number): Promise<User>;
  nextDerivationIndex(): Promise<number>;
  getBalance(userId: string): Promise<Balance>;
  totalUserBalances(): Promise<{ available: bigint; pending: bigint }>;
  getLastDepositBlock(): Promise<number>;
  createDepositIfNew(params: {
    ledgerId: string;
    userId: string;
    amount: bigint;
    txHash: string;
    logIndex: number;
    blockNumber: number;
    blockHash: string;
    syncedToBlock: number;
  }): Promise<boolean>;
  updateDepositCursor(syncedToBlock: number): Promise<void>;
  rollbackDepositObservation(ledgerId: string, reason: string): Promise<boolean>;
  confirmedDepositObservations(fromBlock: number): Promise<Array<{
    ledgerId: string;
    blockNumber: number;
    blockHash: string;
  }>>;
  createPayoutHold(params: {
    id: string;
    userId: string;
    toAddress: string;
    amount: bigint;
  }): Promise<Payout>;
  markPayoutBroadcast(id: string, txHash: string, nonce: number): Promise<Payout>;
  markPayoutStuck(id: string, reason: string): Promise<Payout>;
  markPayoutConfirmed(id: string, txHash: string): Promise<Payout>;
  markPayoutFailed(id: string, reason: string): Promise<Payout>;
  findPayout(id: string): Promise<Payout | null>;
  unsettledPayouts(): Promise<Payout[]>;
  sumInFlightPayouts(): Promise<bigint>;
  createSweep(params: {
    id: string;
    userId: string;
    fromAddress: string;
    toAddress: string;
    amount: bigint;
    status: Sweep["status"];
    failureReason?: string;
  }): Promise<Sweep>;
  markSweepBroadcast(id: string, txHash: string, nonce: number): Promise<Sweep>;
  markSweepStuck(id: string, reason: string): Promise<Sweep>;
  markSweepConfirmed(id: string, txHash: string): Promise<Sweep>;
  markSweepFailed(id: string, reason: string): Promise<Sweep>;
  unsettledSweeps(): Promise<Sweep[]>;
  reset(): Promise<void>;
  createContractDeployment(params: {
    id: string;
    name: string;
    address: string;
    chainId: number;
    txHash: string;
    deployerAddress: string;
    blockNumber: string;
    status: ContractDeployment["status"];
  }): Promise<ContractDeployment>;
  listContractDeployments(): Promise<ContractDeployment[]>;
  latestContractDeployment(name: string, chainId: number): Promise<ContractDeployment | null>;
  enqueueJob(params: {
    id: string;
    type: string;
    payload: unknown;
    runAt?: Date;
    maxAttempts?: number;
  }): Promise<Job>;
  listJobs(limit?: number): Promise<Job[]>;
  findJob(id: string): Promise<Job | null>;
  claimNextJob(): Promise<Job | null>;
  markJobSucceeded(id: string, result: unknown): Promise<Job>;
  markJobFailed(id: string, error: string): Promise<Job>;
}
