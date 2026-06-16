export type SweepDecision =
  | { action: "skip"; status: "skipped"; reason: "BELOW_SWEEP_THRESHOLD" }
  | { action: "fail"; status: "failed"; reason: "INSUFFICIENT_GAS" }
  | { action: "sweep"; status: "pending" };

export interface SweepStrategy {
  decide(input: {
    tokenBalance: bigint;
    nativeBalance: bigint;
    minTokenUnits: bigint;
    gasReserveWei: bigint;
  }): SweepDecision;
}

export class ThresholdSweepStrategy implements SweepStrategy {
  decide(input: {
    tokenBalance: bigint;
    nativeBalance: bigint;
    minTokenUnits: bigint;
    gasReserveWei: bigint;
  }): SweepDecision {
    if (input.tokenBalance < input.minTokenUnits) {
      return { action: "skip", status: "skipped", reason: "BELOW_SWEEP_THRESHOLD" };
    }
    if (input.nativeBalance < input.gasReserveWei) {
      return { action: "fail", status: "failed", reason: "INSUFFICIENT_GAS" };
    }
    return { action: "sweep", status: "pending" };
  }
}
