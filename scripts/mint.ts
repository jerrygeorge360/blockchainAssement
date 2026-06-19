import { getAddress, parseUnits } from "viem";
import { createViemClients } from "../src/chain/clients";
import { erc20Abi } from "../src/chain/token";
import { loadConfig } from "../src/config";
import { treasuryAccount } from "../src/wallets";

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main() {
  const config = loadConfig();
  const to = getAddress(option("to") ?? config.TREASURY_ADDRESS);
  const tokenAddress = getAddress(option("token") ?? config.TOKEN_ADDRESS);
  const amount = option("amount");
  if (!amount || !/^\d+(\.\d+)?$/.test(amount)) {
    throw new Error("Usage: npm run mint -- --amount 1000 [--to 0x...] [--token 0x...]");
  }

  const amountUnits = parseUnits(amount, config.TOKEN_DECIMALS);
  if (amountUnits <= 0n) {
    throw new Error("Amount must be greater than zero");
  }

  const { chain, publicClient, walletClient } = createViemClients(config.CHAIN_ID, config.RPC_URL);
  const account = treasuryAccount(config.TREASURY_PRIVATE_KEY, config.HD_MNEMONIC);
  const txHash = await walletClient.writeContract({
    account,
    chain,
    address: tokenAddress,
    abi: erc20Abi,
    functionName: "mint",
    args: [to, amountUnits]
  });
  const receipt = await publicClient.waitForTransactionReceipt({ hash: txHash, confirmations: 1 });
  if (receipt.status !== "success") {
    throw new Error("Mint transaction reverted");
  }

  console.log(JSON.stringify({
    chainId: config.CHAIN_ID,
    tokenAddress,
    to,
    amount,
    amountUnits: amountUnits.toString(),
    txHash,
    blockNumber: receipt.blockNumber.toString(),
    status: receipt.status
  }, null, 2));
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
