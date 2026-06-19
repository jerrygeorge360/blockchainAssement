export type TransactionStatus = "pending" | "broadcast" | "stuck" | "confirmed" | "failed" | "skipped";

const transitions: Record<TransactionStatus, TransactionStatus[]> = {
  pending: ["broadcast", "confirmed", "failed", "skipped"],
  broadcast: ["stuck", "confirmed", "failed"],
  stuck: ["confirmed", "failed"],
  confirmed: [],
  failed: [],
  skipped: []
};

export class TransactionStateMachine {
  assertTransition(from: TransactionStatus, to: TransactionStatus): void {
    if (!transitions[from]?.includes(to)) {
      throw new Error(`INVALID_TRANSACTION_TRANSITION:${from}->${to}`);
    }
  }
}
