import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { Abi, Address, Chain, PublicClient, WalletClient, formatEther, getAddress, parseUnits } from "viem";
import { AppConfig } from "./config";
import { erc20Abi } from "./chain/token";
import { PrismaStore } from "./store/prismaStore";
import { ContractDeployment } from "./types";
import { treasuryAccount } from "./wallets";

type ContractArtifact = {
  abi: Abi;
  bytecode: string;
};

export class DeploymentService {
  private readonly deployer;

  constructor(
    private readonly config: AppConfig,
    private readonly store: PrismaStore,
    private readonly publicClient: PublicClient,
    private readonly walletClient: WalletClient,
    private readonly chain: Chain
  ) {
    this.deployer = treasuryAccount(config.TREASURY_PRIVATE_KEY, config.HD_MNEMONIC);
  }

  async deployMockUSDC(): Promise<ContractDeployment> {
    const artifact = this.loadArtifact("MockUSDC");
    const txHash = await this.walletClient.deployContract({
      account: this.deployer,
      chain: this.chain,
      abi: artifact.abi,
      bytecode: artifact.bytecode as `0x${string}`
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({
      hash: txHash,
      confirmations: 1
    });

    if (!receipt.contractAddress) {
      throw new Error("DEPLOYMENT_CONTRACT_ADDRESS_MISSING");
    }

    return this.store.createContractDeployment({
      id: randomUUID(),
      name: "MockUSDC",
      address: getAddress(receipt.contractAddress),
      chainId: this.chain.id,
      txHash,
      deployerAddress: this.deployer.address,
      blockNumber: receipt.blockNumber.toString(),
      status: receipt.status === "success" ? "confirmed" : "failed"
    });
  }

  async listDeployments(): Promise<ContractDeployment[]> {
    return this.store.listContractDeployments();
  }

  async mintMockUSDC(to: string, amount: string, address?: string) {
    const contractAddress = await this.resolveContractAddress(address);
    const recipient = getAddress(to);
    const amountUnits = parseUnits(amount, this.config.TOKEN_DECIMALS);
    if (amountUnits <= 0n) {
      throw new Error("INVALID_AMOUNT");
    }

    const txHash = await this.walletClient.writeContract({
      account: this.deployer,
      chain: this.chain,
      address: contractAddress,
      abi: erc20Abi,
      functionName: "mint",
      args: [recipient, amountUnits]
    });
    const receipt = await this.publicClient.waitForTransactionReceipt({
      hash: txHash,
      confirmations: 1
    });
    if (receipt.status !== "success") {
      throw new Error("CHAIN_TX_REVERTED");
    }

    return {
      chainId: this.chain.id,
      contractAddress,
      to: recipient,
      amount,
      amountUnits: amountUnits.toString(),
      txHash,
      blockNumber: receipt.blockNumber.toString(),
      status: "confirmed" as const
    };
  }

  async monitor(address?: string) {
    const contractAddress = await this.resolveContractAddress(address);
    const [blockNumber, nativeBalance, tokenName, tokenSymbol, totalSupply] = await Promise.all([
      this.publicClient.getBlockNumber(),
      this.publicClient.getBalance({ address: contractAddress }),
      this.safeReadString(contractAddress, "name"),
      this.safeReadString(contractAddress, "symbol"),
      this.safeReadBigint(contractAddress, "totalSupply")
    ]);

    return {
      chainId: this.chain.id,
      latestBlock: blockNumber.toString(),
      treasuryAddress: this.config.TREASURY_ADDRESS,
      tokenDecimals: this.config.TOKEN_DECIMALS,
      contract: {
        address: contractAddress,
        name: tokenName,
        symbol: tokenSymbol,
        nativeBalance: formatEther(nativeBalance),
        totalSupply: totalSupply?.toString() ?? null
      }
    };
  }

  private async resolveContractAddress(address?: string): Promise<Address> {
    const latest = address
      ? undefined
      : await this.store.latestContractDeployment("MockUSDC", this.chain.id);
    return getAddress(address ?? latest?.address ?? this.config.TOKEN_ADDRESS);
  }

  private loadArtifact(contractName: string): ContractArtifact {
    const artifactPath = path.resolve(process.cwd(), "artifacts", "contracts", `${contractName}.sol`, `${contractName}.json`);
    if (!fs.existsSync(artifactPath)) {
      throw new Error(`CONTRACT_ARTIFACT_NOT_FOUND:${contractName}. Run npm run compile first.`);
    }

    const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8")) as ContractArtifact;
    if (!artifact.bytecode || artifact.bytecode === "0x") {
      throw new Error(`CONTRACT_BYTECODE_MISSING:${contractName}`);
    }
    return artifact;
  }

  private async safeReadString(address: Address, functionName: "name" | "symbol"): Promise<string | null> {
    try {
      return await this.publicClient.readContract({
        address,
        abi: erc20Abi,
        functionName
      }) as string;
    } catch {
      return null;
    }
  }

  private async safeReadBigint(address: Address, functionName: "totalSupply"): Promise<bigint | null> {
    try {
      return await this.publicClient.readContract({
        address,
        abi: erc20Abi,
        functionName
      }) as bigint;
    } catch {
      return null;
    }
  }
}
