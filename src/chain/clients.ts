import { Chain, createPublicClient, createWalletClient, http } from "viem";

export function localChain(chainId: number, rpcUrl: string): Chain {
  return {
    id: chainId,
    name: chainId === 31337 ? "Hardhat Local" : `EVM ${chainId}`,
    nativeCurrency: {
      name: "Ether",
      symbol: "ETH",
      decimals: 18
    },
    rpcUrls: {
      default: {
        http: [rpcUrl]
      }
    }
  };
}

export function createViemClients(chainId: number, rpcUrl: string) {
  const chain = localChain(chainId, rpcUrl);
  const transport = http(rpcUrl);

  return {
    chain,
    publicClient: createPublicClient({
      chain,
      transport
    }),
    walletClient: createWalletClient({
      chain,
      transport
    })
  };
}
