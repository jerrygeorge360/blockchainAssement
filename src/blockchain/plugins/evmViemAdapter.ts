import { Chain, PublicClient } from "viem";
import { AppConfig } from "../../config";
import { TokenClient } from "../../chain/token";
import { User } from "../../types";
import { SigningAccount, deriveDepositAccount, treasuryAccount } from "../../wallets";
import { BlockchainAdapter, ChainReceipt, ChainSubmission, ChainTransfer } from "../blockchainAdapter";

export class EvmViemAdapter implements BlockchainAdapter {
  readonly chainId: number;
  private readonly treasury: SigningAccount;

  constructor(
    private readonly config: AppConfig,
    private readonly token: TokenClient,
    private readonly publicClient: PublicClient,
    chain: Chain
  ) {
    this.chainId = chain.id;
    this.treasury = treasuryAccount(config.TREASURY_PRIVATE_KEY, config.HD_MNEMONIC);
  }

  isAddress(address: string): boolean {
    return this.token.isAddress(address);
  }

  normalizeAddress(address: string): string {
    return this.token.normalizeAddress(address);
  }

  deriveDepositAddress(index: number): string {
    return deriveDepositAccount(this.config.HD_MNEMONIC, index).address;
  }

  treasuryAccount(): SigningAccount {
    return this.treasury;
  }

  depositAccount(user: User): SigningAccount {
    return deriveDepositAccount(this.config.HD_MNEMONIC, user.derivationIndex);
  }

  currentBlockNumber(): Promise<number> {
    return this.token.currentBlockNumber();
  }

  async blockHash(blockNumber: number): Promise<string> {
    const block = await this.publicClient.getBlock({ blockNumber: BigInt(blockNumber) });
    return block.hash;
  }

  tokenBalance(address: string): Promise<bigint> {
    return this.token.balanceOf(address);
  }

  nativeBalance(address: string): Promise<bigint> {
    return this.token.nativeBalance(address);
  }

  nextNonce(address: string): Promise<number> {
    return this.token.nextNonce(address);
  }

  transfersTo(addresses: string[], fromBlock: number, toBlock: number): Promise<ChainTransfer[]> {
    return this.token.getTransfersTo(addresses, fromBlock, toBlock);
  }

  transferFromTreasury(toAddress: string, amount: bigint, nonce?: number): Promise<ChainSubmission> {
    return this.token.transfer(this.treasury, toAddress, amount, nonce);
  }

  transferFromDeposit(user: User, toAddress: string, amount: bigint, nonce?: number): Promise<ChainSubmission> {
    return this.token.transfer(this.depositAccount(user), toAddress, amount, nonce);
  }

  waitForSuccess(txHash: string, confirmations = 1, timeoutMs?: number): Promise<void> {
    return this.token.waitForSuccess(txHash, confirmations, timeoutMs);
  }

  transactionReceipt(txHash: string): Promise<ChainReceipt | null> {
    return this.token.transactionReceipt(txHash);
  }
}
