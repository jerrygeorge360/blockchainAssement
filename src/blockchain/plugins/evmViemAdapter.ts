import { Chain, PublicClient } from "viem";
import { AppConfig } from "../../config";
import { TokenClient } from "../../chain/token";
import { User } from "../../types";
import { SigningAccount, deriveDepositAccount, treasuryAccount } from "../../wallets";
import { BlockchainAdapter, ChainTransfer } from "../blockchainAdapter";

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

  transfersTo(addresses: string[], fromBlock: number, toBlock: number): Promise<ChainTransfer[]> {
    return this.token.getTransfersTo(addresses, fromBlock, toBlock);
  }

  transferFromTreasury(toAddress: string, amount: bigint): Promise<string> {
    return this.token.transfer(this.treasury, toAddress, amount);
  }

  transferFromDeposit(user: User, toAddress: string, amount: bigint): Promise<string> {
    return this.token.transfer(this.depositAccount(user), toAddress, amount);
  }

  waitForSuccess(txHash: string, confirmations = 1): Promise<void> {
    return this.token.waitForSuccess(txHash, confirmations);
  }
}
