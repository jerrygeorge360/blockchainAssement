import { expect } from "chai";
import { PrismaClient } from "@prisma/client";
import hre from "hardhat";
import { Server } from "node:http";
import request from "supertest";
import { parseEther } from "viem";
import MockUSDCModule from "../ignition/modules/MockUSDC";
import { createApp } from "../src/app";
import { EvmViemAdapter } from "../src/blockchain/plugins/evmViemAdapter";
import { localChain } from "../src/chain/clients";
import { TokenClient } from "../src/chain/token";
import { loadConfig } from "../src/config";
import { MoneyMovementService } from "../src/moneyMovementService";
import { PrismaStore } from "../src/store/prismaStore";
import { deriveDepositAccount } from "../src/wallets";

process.env.DATABASE_URL ??= "file:./test.db";

const mnemonic = "radar blur cabbage chef fix engine embark joy scheme fiction master release";
const hardhatTreasuryPrivateKey = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const usdc = (value: number) => BigInt(value) * 1_000_000n;
let fixtureCounter = 0;
const activeServers: Server[] = [];

type MockUSDCContract = {
  address: `0x${string}`;
  read: {
    balanceOf(args: [`0x${string}`]): Promise<bigint>;
  };
  write: {
    mint(args: [`0x${string}`, bigint]): Promise<`0x${string}`>;
    transfer(args: [`0x${string}`, bigint]): Promise<`0x${string}`>;
  };
};

describe("money movement API", function () {
  this.timeout(120_000);

  afterEach(async () => {
    await Promise.all(activeServers.splice(0).map((server) => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    })));
  });

  async function fixture() {
    const [treasuryClient, externalClient] = await hre.viem.getWalletClients();
    const publicClient = await hre.viem.getPublicClient();
    const { token } = await hre.ignition.deploy(MockUSDCModule) as unknown as { token: MockUSDCContract };
    const tokenAddress = token.address;
    const chain = localChain(31337, "http://127.0.0.1:8545");
    const config = loadConfig({
      RPC_URL: "http://127.0.0.1:8545",
      TOKEN_ADDRESS: tokenAddress,
      TREASURY_ADDRESS: treasuryClient.account.address,
      TREASURY_PRIVATE_KEY: hardhatTreasuryPrivateKey,
      HD_MNEMONIC: mnemonic,
      DEPOSIT_CONFIRMATIONS: 0,
      SWEEP_MIN_TOKEN_UNITS: usdc(1),
      SWEEP_GAS_RESERVE_WEI: parseEther("0.001")
    });
    const store = new PrismaStore(new PrismaClient());
    await store.reset();
    const tokenClient = new TokenClient(publicClient, treasuryClient, chain, tokenAddress);
    const blockchain = new EvmViemAdapter(config, tokenClient, publicClient, chain);
    const service = new MoneyMovementService(config, store, blockchain);
    const app = createApp(service);
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, () => resolve(listening));
    });
    activeServers.push(server);

    await publicClient.waitForTransactionReceipt({
      hash: await token.write.mint([treasuryClient.account.address, usdc(1_000)])
    });
    for (let index = 0; index < fixtureCounter; index += 1) {
      await service.createUser(`fixture-dummy-${fixtureCounter}-${index}`);
    }
    fixtureCounter += 1;

    return { server, token, treasuryClient, externalClient, publicClient };
  }

  it("credits deposits, pays out, and sweeps deposit wallets", async () => {
    const { server, token, treasuryClient, externalClient, publicClient } = await fixture();

    const createdUser = await request(server)
      .post("/users")
      .send({ id: "alice" })
      .expect(201);

    const depositAddress = createdUser.body.depositAddress as `0x${string}`;
    await publicClient.waitForTransactionReceipt({
      hash: await token.write.transfer([depositAddress, usdc(25)])
    });

    const sync = await request(server).post("/sync/deposits").send({}).expect(200);
    expect(sync.body.deposits).to.equal(1);

    const balanceAfterDeposit = await request(server).get("/users/alice/balance").expect(200);
    expect(balanceAfterDeposit.body.available).to.equal(usdc(25).toString());

    const payout = await request(server)
      .post("/payouts")
      .send({ userId: "alice", toAddress: externalClient.account.address, amount: usdc(7).toString() })
      .expect(201);
    expect(payout.body.status).to.equal("confirmed");

    const balanceAfterPayout = await request(server).get("/users/alice/balance").expect(200);
    expect(balanceAfterPayout.body.available).to.equal(usdc(18).toString());
    expect(balanceAfterPayout.body.pending).to.equal("0");
    expect(await token.read.balanceOf([externalClient.account.address])).to.equal(usdc(7));

    await publicClient.waitForTransactionReceipt({
      hash: await treasuryClient.sendTransaction({ to: depositAddress, value: parseEther("0.05") })
    });
    const sweep = await request(server).post("/sweeps").send({ userId: "alice" }).expect(201);
    expect(sweep.body[0].status).to.equal("confirmed");
    expect(await token.read.balanceOf([depositAddress])).to.equal(0n);
  });

  it("rejects overdrawn payouts without changing available balance", async () => {
    const { server } = await fixture();

    await request(server).post("/users").send({ id: "alice" }).expect(201);
    await request(server)
      .post("/payouts")
      .send({
        userId: "alice",
        toAddress: deriveDepositAccount(mnemonic, 5).address,
        amount: usdc(1).toString()
      })
      .expect(400);

    const balance = await request(server).get("/users/alice/balance").expect(200);
    expect(balance.body.available).to.equal("0");
    expect(balance.body.pending).to.equal("0");
  });

  it("records sweep failure when a deposit wallet lacks gas", async () => {
    const { server, token, publicClient } = await fixture();

    const createdUser = await request(server).post("/users").send({ id: "bob" }).expect(201);
    const depositAddress = createdUser.body.depositAddress as `0x${string}`;
    await publicClient.waitForTransactionReceipt({
      hash: await token.write.transfer([depositAddress, usdc(3)])
    });
    await request(server).post("/sync/deposits").send({}).expect(200);

    const sweep = await request(server).post("/sweeps").send({ userId: "bob" }).expect(201);
    expect(sweep.body[0].status).to.equal("failed");
    expect(sweep.body[0].failureReason).to.equal("INSUFFICIENT_GAS");
  });
});
