import { expect } from "chai";
import { Chain, PublicClient, WalletClient } from "viem";
import { loadConfig } from "../src/config";
import { DeploymentService } from "../src/deploymentService";
import { PrismaStore } from "../src/store/prismaStore";

describe("DeploymentService", () => {
  it("mints a human-readable amount using the configured token decimals", async () => {
    const config = loadConfig({
      RPC_URL: "http://127.0.0.1:8545",
      CHAIN_ID: 31337,
      TOKEN_ADDRESS: "0x0000000000000000000000000000000000000abc",
      TREASURY_ADDRESS: "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266",
      HD_MNEMONIC: "test test test test test test test test test test test junk",
      TOKEN_DECIMALS: 6
    });
    let writeRequest: Record<string, unknown> | undefined;
    const walletClient = {
      writeContract: async (request: Record<string, unknown>) => {
        writeRequest = request;
        return "0x1234";
      }
    } as unknown as WalletClient;
    const publicClient = {
      waitForTransactionReceipt: async () => ({ status: "success", blockNumber: 42n })
    } as unknown as PublicClient;
    const chain = { id: 31337 } as Chain;
    const service = new DeploymentService(
      config,
      {} as PrismaStore,
      publicClient,
      walletClient,
      chain
    );

    const result = await service.mintMockUSDC(
      "0x000000000000000000000000000000000000dEaD",
      "25.5",
      config.TOKEN_ADDRESS
    );

    expect(writeRequest?.functionName).to.equal("mint");
    expect(writeRequest?.args).to.deep.equal([
      "0x000000000000000000000000000000000000dEaD",
      25_500_000n
    ]);
    expect(result.amountUnits).to.equal("25500000");
    expect(result.status).to.equal("confirmed");
  });
});
