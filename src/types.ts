export type User = {
  id: string;
  depositAddress: string;
  derivationIndex: number;
  createdAt: string;
};

export type Balance = {
  userId: string;
  available: string;
  pending: string;
  updatedAt: string;
};

export type LedgerEntry = {
  id: string;
  userId: string;
  type: "deposit" | "deposit_reorg_rollback" | "payout_hold" | "payout_release" | "sweep";
  amount: string;
  txHash?: string;
  status: "pending" | "confirmed" | "failed";
  createdAt: string;
};

export type Payout = {
  id: string;
  userId: string;
  toAddress: string;
  amount: string;
  status: "pending" | "broadcast" | "stuck" | "confirmed" | "failed";
  txHash?: string;
  nonce?: string;
  broadcastAt?: string;
  failureReason?: string;
  createdAt: string;
  updatedAt: string;
};

export type Sweep = {
  id: string;
  userId: string;
  fromAddress: string;
  toAddress: string;
  amount: string;
  status: "pending" | "broadcast" | "stuck" | "confirmed" | "failed" | "skipped";
  txHash?: string;
  nonce?: string;
  broadcastAt?: string;
  failureReason?: string;
  createdAt: string;
  updatedAt: string;
};

export type ContractDeployment = {
  id: string;
  name: string;
  address: string;
  chainId: number;
  txHash: string;
  deployerAddress: string;
  blockNumber: string;
  status: "confirmed" | "failed";
  createdAt: string;
};

export type Job = {
  id: string;
  type: string;
  payload: string;
  status: "queued" | "running" | "succeeded" | "failed";
  attempts: number;
  maxAttempts: number;
  lastError?: string;
  result?: string;
  runAt: string;
  lockedAt?: string;
  createdAt: string;
  updatedAt: string;
};
