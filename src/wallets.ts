import { HDAccount, PrivateKeyAccount, mnemonicToAccount, privateKeyToAccount } from "viem/accounts";
import { Hex } from "viem";

export type SigningAccount = HDAccount | PrivateKeyAccount;

export function deriveDepositAccount(mnemonicPhrase: string, index: number): HDAccount {
  return mnemonicToAccount(mnemonicPhrase, {
    path: `m/44'/60'/0'/0/${index}`
  });
}

export function treasuryAccount(privateKey: string | undefined, mnemonicPhrase: string): SigningAccount {
  if (privateKey) {
    return privateKeyToAccount(privateKey as Hex);
  }
  return deriveDepositAccount(mnemonicPhrase, 0);
}
