import { expect } from "chai";
import { PrismaClient } from "@prisma/client";
import hre from "hardhat";
import { Server } from "node:http";
import request from "supertest";
import { parseEther } from "viem";
import MockUSDCModule from "../ignition/modules/MockUSDC";
import { createApp } from "../src/app";
import { BlockchainAdapter, ChainTransfer } from "../src/blockchain/blockchainAdapter";
import { EvmViemAdapter } from "../src/blockchain/plugins/evmViemAdapter";
import { localChain } from "../src/chain/clients";
import { TokenClient } from "../src/chain/token";
import { loadConfig } from "../src/config";
import { MoneyMovementService } from "../src/moneyMovementService";
import { PrismaStore } from "../src/store/prismaStore";
import { deriveDepositAccount, SigningAccount } from "../src/wallets";
import { User } from "../src/types";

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

  it("processes two concurrent payouts without a treasury nonce collision", async () => {
    const { server, token, externalClient, publicClient } = await fixture();

    const created = await request(server).post("/users").send({ id: "alice" }).expect(201);
    const depositAddress = created.body.depositAddress as `0x${string}`;
    await publicClient.waitForTransactionReceipt({
      hash: await token.write.mint([depositAddress, usdc(100)])
    });
    await request(server).post("/sync/deposits").send({}).expect(200);

    const [first, second] = await Promise.all([
      request(server)
        .post("/payouts")
        .send({ userId: "alice", toAddress: externalClient.account.address, amount: usdc(20).toString() }),
      request(server)
        .post("/payouts")
        .send({ userId: "alice", toAddress: externalClient.account.address, amount: usdc(20).toString() })
    ]);

    // Both broadcasts are serialized through the treasury queue, so neither reuses a
    // nonce and both confirm. A regression would surface as one payout failing with a
    // chain/nonce error.
    expect([first.status, second.status]).to.deep.equal([201, 201]);
    expect(first.body.status).to.equal("confirmed");
    expect(second.body.status).to.equal("confirmed");

    const balance = await request(server).get("/users/alice/balance").expect(200);
    expect(balance.body.available).to.equal(usdc(60).toString());
    expect(balance.body.pending).to.equal("0");
  });

  it("rejects the second of two concurrent payouts that jointly exceed treasury liquidity", async () => {
    const { server, token, externalClient, publicClient } = await fixture();

    const created = await request(server).post("/users").send({ id: "alice" }).expect(201);
    const depositAddress = created.body.depositAddress as `0x${string}`;

    // One payout of this size exactly drains the treasury's spendable balance, so two
    // of them cannot both be funded regardless of accumulated chain state.
    const liquidity = await request(server).get("/treasury/liquidity").expect(200);
    const amount = BigInt(liquidity.body.availableForPayout);
    expect(amount > 0n).to.equal(true);

    await publicClient.waitForTransactionReceipt({
      hash: await token.write.mint([depositAddress, amount * 2n])
    });
    await request(server).post("/sync/deposits").send({}).expect(200);

    const [first, second] = await Promise.all([
      request(server)
        .post("/payouts")
        .send({ userId: "alice", toAddress: externalClient.account.address, amount: amount.toString() }),
      request(server)
        .post("/payouts")
        .send({ userId: "alice", toAddress: externalClient.account.address, amount: amount.toString() })
    ]);

    // The held-but-unconfirmed first payout is counted as in-flight, so the second
    // fails the liquidity check instead of both passing and overdrawing the treasury.
    const statuses = [first.status, second.status].sort((a, b) => a - b);
    expect(statuses).to.deep.equal([201, 400]);

    const confirmed = first.status === 201 ? first : second;
    const rejected = first.status === 400 ? first : second;
    expect(confirmed.body.status).to.equal("confirmed");
    expect(rejected.body.error).to.equal("TREASURY_LIQUIDITY_LOW");

    const balance = await request(server).get("/users/alice/balance").expect(200);
    expect(balance.body.available).to.equal(amount.toString());
    expect(balance.body.pending).to.equal("0");
  });
});

// A controllable chain stub so the reorg cursor logic can be tested deterministically,
// without trying to force a real multi-block reorg on the Hardhat network.
class StubChain implements BlockchainAdapter {
  readonly chainId = 31337;
  current = 0;
  transfers: ChainTransfer[] = [];
  readonly blockHashes = new Map<number, string>();

  isAddress(): boolean {
    return true;
  }

  normalizeAddress(address: string): string {
    return address;
  }

  deriveDepositAddress(index: number): string {
    return `0x${index.toString(16).padStart(40, "0")}`;
  }

  treasuryAccount(): SigningAccount {
    throw new Error("not implemented");
  }

  depositAccount(): SigningAccount {
    throw new Error("not implemented");
  }

  async currentBlockNumber(): Promise<number> {
    return this.current;
  }

  async blockHash(blockNumber: number): Promise<string> {
    return this.blockHashes.get(blockNumber) ?? `0xmissing-${blockNumber}`;
  }

  async tokenBalance(): Promise<bigint> {
    return 0n;
  }

  async nativeBalance(): Promise<bigint> {
    return 0n;
  }

  async transfersTo(addresses: string[], fromBlock: number, toBlock: number): Promise<ChainTransfer[]> {
    const known = new Set(addresses.map((address) => address.toLowerCase()));
    return this.transfers.filter(
      (transfer) =>
        transfer.blockNumber >= fromBlock &&
        transfer.blockNumber <= toBlock &&
        known.has(transfer.to.toLowerCase())
    );
  }

  async transferFromTreasury(): Promise<string> {
    return "0xtreasury";
  }

  async transferFromDeposit(_user: User, _toAddress: string, _amount: bigint): Promise<string> {
    return "0xdeposit";
  }

  async waitForSuccess(): Promise<void> {
    return undefined;
  }
}

describe("reorg cursor rewind", function () {
  this.timeout(120_000);

  it("rewinds the deposit cursor to just before the earliest reorged block", async () => {
    const config = loadConfig({
      RPC_URL: "http://127.0.0.1:8545",
      TOKEN_ADDRESS: "0x0000000000000000000000000000000000000abc",
      TREASURY_ADDRESS: "0x0000000000000000000000000000000000000def",
      HD_MNEMONIC: mnemonic,
      DEPOSIT_CONFIRMATIONS: 0,
      REORG_CHECK_DEPTH: 12
    });
    const store = new PrismaStore(new PrismaClient());
    await store.reset();

    const chain = new StubChain();
    chain.current = 10;
    const service = new MoneyMovementService(config, store, chain);

    const user = await service.createUser("carol");
    chain.transfers = [
      {
        from: "0x0000000000000000000000000000000000000000",
        to: user.depositAddress,
        value: usdc(10),
        transactionHash: "0xdeposit-block-5",
        blockNumber: 5,
        blockHash: "0xhash5",
        index: 0
      },
      {
        from: "0x0000000000000000000000000000000000000000",
        to: user.depositAddress,
        value: usdc(20),
        transactionHash: "0xdeposit-block-8",
        blockNumber: 8,
        blockHash: "0xhash8",
        index: 0
      }
    ];

    const synced = await service.syncDeposits();
    expect(synced.deposits).to.equal(2);
    expect((await store.getBalance("carol")).available).to.equal(usdc(30).toString());
    expect(await store.getLastDepositBlock()).to.equal(10);

    // Both deposit blocks are reorged out: their on-chain hashes no longer match what
    // was recorded.
    chain.blockHashes.set(5, "0xhash5-reorged");
    chain.blockHashes.set(8, "0xhash8-reorged");

    const result = await service.checkReorgs();
    expect(result.rolledBack).to.equal(2);

    // The cursor must rewind to just before the EARLIEST reorged block (5 -> 4) so both
    // blocks are re-scanned. The previous per-observation rewind left it at 7 and
    // skipped block 5.
    expect(await store.getLastDepositBlock()).to.equal(4);
    expect((await store.getBalance("carol")).available).to.equal("0");

    await store.close();
  });
});
