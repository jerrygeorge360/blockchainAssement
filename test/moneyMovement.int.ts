import { expect } from "chai";
import { PrismaClient } from "@prisma/client";
import hre from "hardhat";
import { Server } from "node:http";
import request from "supertest";
import { parseEther } from "viem";
import MockUSDCModule from "../ignition/modules/MockUSDC";
import { createApp } from "../src/app";
import { BlockchainAdapter, ChainReceipt, ChainSubmission, ChainTransfer } from "../src/blockchain/blockchainAdapter";
import { EvmViemAdapter } from "../src/blockchain/plugins/evmViemAdapter";
import { localChain } from "../src/chain/clients";
import { TokenClient } from "../src/chain/token";
import { loadConfig } from "../src/config";
import { MoneyMovementService } from "../src/moneyMovementService";
import { PrismaStore } from "../src/store/prismaStore";
import { deriveDepositAccount, SigningAccount } from "../src/wallets";
import { User } from "../src/types";

process.env.DATABASE_URL ??= "postgresql://blockchain:blockchain@localhost:5432/blockchain?schema=blockchain_test";
process.env.DIRECT_URL ??= process.env.DATABASE_URL;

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
  readonly tokenBalances = new Map<string, bigint>();
  readonly nativeBalances = new Map<string, bigint>();
  readonly receipts = new Map<string, ChainReceipt | null>();
  treasurySendFailures = 0;
  depositSendFailures = 0;
  treasurySendAttempts = 0;
  depositSendAttempts = 0;
  waitError: Error | undefined;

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
    return deriveDepositAccount(mnemonic, 0);
  }

  depositAccount(user: User): SigningAccount {
    return deriveDepositAccount(mnemonic, user.derivationIndex);
  }

  async currentBlockNumber(): Promise<number> {
    return this.current;
  }

  async blockHash(blockNumber: number): Promise<string> {
    return this.blockHashes.get(blockNumber) ?? `0xmissing-${blockNumber}`;
  }

  async tokenBalance(address: string): Promise<bigint> {
    return this.tokenBalances.get(address.toLowerCase()) ?? 0n;
  }

  async nativeBalance(address: string): Promise<bigint> {
    return this.nativeBalances.get(address.toLowerCase()) ?? 0n;
  }

  async nextNonce(): Promise<number> {
    return 0;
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

  async transferFromTreasury(_toAddress?: string, _amount?: bigint, nonce = 0): Promise<ChainSubmission> {
    this.treasurySendAttempts += 1;
    if (this.treasurySendAttempts <= this.treasurySendFailures) {
      throw new Error("GAS_ESTIMATION_FAILED");
    }
    return { txHash: "0xtreasury", nonce };
  }

  async transferFromDeposit(_user: User, _toAddress: string, _amount: bigint, nonce = 0): Promise<ChainSubmission> {
    this.depositSendAttempts += 1;
    if (this.depositSendAttempts <= this.depositSendFailures) {
      throw new Error("GAS_ESTIMATION_FAILED");
    }
    return { txHash: "0xdeposit", nonce };
  }

  async waitForSuccess(): Promise<void> {
    if (this.waitError) {
      throw this.waitError;
    }
    return undefined;
  }

  async transactionReceipt(txHash: string): Promise<ChainReceipt | null> {
    return this.receipts.has(txHash) ? this.receipts.get(txHash)! : { status: "confirmed" };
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

describe("transaction reliability", function () {
  this.timeout(120_000);

  function reliabilityConfig(overrides: Record<string, unknown> = {}) {
    return loadConfig({
      RPC_URL: "http://127.0.0.1:8545",
      TOKEN_ADDRESS: "0x0000000000000000000000000000000000000abc",
      TREASURY_ADDRESS: "0x0000000000000000000000000000000000000def",
      HD_MNEMONIC: mnemonic,
      DEPOSIT_CONFIRMATIONS: 0,
      TREASURY_MIN_TOKEN_UNITS: 0,
      SWEEP_MIN_TOKEN_UNITS: 1,
      SWEEP_GAS_RESERVE_WEI: 1,
      CHAIN_SEND_MAX_ATTEMPTS: 3,
      TX_CONFIRMATION_TIMEOUT_MS: 1,
      TX_STUCK_AFTER_MS: 1,
      ...overrides
    });
  }

  it("does not double-credit a deposit when the same log is scanned again", async () => {
    const store = new PrismaStore(new PrismaClient());
    await store.reset();
    const chain = new StubChain();
    chain.current = 5;
    const service = new MoneyMovementService(reliabilityConfig(), store, chain);
    const user = await service.createUser("duplicate-deposit-user");
    chain.transfers = [{
      from: "0x0000000000000000000000000000000000000000",
      to: user.depositAddress,
      value: usdc(10),
      transactionHash: "0xduplicate-deposit",
      blockNumber: 3,
      blockHash: "0xblock3",
      index: 7
    }];

    expect((await service.syncDeposits()).deposits).to.equal(1);
    await store.updateDepositCursor(0);
    expect((await service.syncDeposits()).deposits).to.equal(0);
    expect((await store.getBalance(user.id)).available).to.equal(usdc(10).toString());

    await store.close();
  });

  it("retries a payout send with one nonce and later reconciles a stuck transaction", async () => {
    const store = new PrismaStore(new PrismaClient());
    await store.reset();
    const chain = new StubChain();
    const config = reliabilityConfig();
    chain.tokenBalances.set(config.TREASURY_ADDRESS.toLowerCase(), usdc(1_000));
    chain.treasurySendFailures = 2;
    chain.waitError = new Error("CONFIRMATION_TIMEOUT");
    chain.receipts.set("0xtreasury", null);
    const service = new MoneyMovementService(config, store, chain);
    const user = await service.createUser("stuck-payout-user");
    await store.createDepositIfNew({
      ledgerId: "deposit:stuck-payout:0",
      userId: user.id,
      amount: usdc(20),
      txHash: "0xstuck-payout-funding",
      logIndex: 0,
      blockNumber: 1,
      blockHash: "0xfunding-block",
      syncedToBlock: 1
    });

    const payout = await service.createPayout(
      user.id,
      "0x000000000000000000000000000000000000dEaD",
      usdc(5)
    );
    expect(chain.treasurySendAttempts).to.equal(3);
    expect(payout.status).to.equal("broadcast");
    expect(payout.nonce).to.equal("0");
    expect(payout.txHash).to.equal("0xtreasury");
    expect((await store.getBalance(user.id)).pending).to.equal(usdc(5).toString());

    await new Promise((resolve) => setTimeout(resolve, 5));
    const stuck = await service.reconcileTransactions();
    expect(stuck.stuck).to.equal(1);
    expect((await store.findPayout(payout.id))?.status).to.equal("stuck");

    chain.receipts.set("0xtreasury", { status: "confirmed" });
    const confirmed = await service.reconcileTransactions();
    expect(confirmed.confirmed).to.equal(1);
    expect((await store.findPayout(payout.id))?.status).to.equal("confirmed");
    const balance = await store.getBalance(user.id);
    expect(balance.available).to.equal(usdc(15).toString());
    expect(balance.pending).to.equal("0");

    await store.close();
  });

  it("marks a sweep failed without writing a confirmed sweep ledger entry", async () => {
    const prisma = new PrismaClient();
    const store = new PrismaStore(prisma);
    await store.reset();
    const chain = new StubChain();
    const service = new MoneyMovementService(reliabilityConfig(), store, chain);
    const user = await service.createUser("failed-sweep-user");
    chain.tokenBalances.set(user.depositAddress.toLowerCase(), usdc(3));
    chain.nativeBalances.set(user.depositAddress.toLowerCase(), parseEther("0.01"));
    chain.depositSendFailures = 3;

    const [sweep] = await service.sweep(user.id);
    expect(chain.depositSendAttempts).to.equal(3);
    expect(sweep.status).to.equal("failed");
    expect(sweep.failureReason).to.equal("GAS_ESTIMATION_FAILED");
    expect(await prisma.ledgerEntry.count({ where: { type: "sweep" } })).to.equal(0);
    expect((await store.getBalance(user.id)).available).to.equal("0");

    await store.close();
  });
});

describe("deposit log scanning", function () {
  this.timeout(120_000);

  it("splits getLogs into windows within the configured block-range limit", async () => {
    const requested: Array<{ from: number; to: number }> = [];
    const fakePublicClient = {
      async getLogs({ fromBlock, toBlock }: { fromBlock: bigint; toBlock: bigint }) {
        requested.push({ from: Number(fromBlock), to: Number(toBlock) });
        return [];
      }
    };
    const token = new TokenClient(
      fakePublicClient as unknown as never,
      {} as unknown as never,
      localChain(11155111, "http://127.0.0.1:8545"),
      "0x0000000000000000000000000000000000000abc",
      10
    );

    // 23 blocks (101..123) with a 10-block cap must become 3 windows, fully covering the range.
    await token.getTransfersTo(["0x0000000000000000000000000000000000000def"], 101, 123);

    expect(requested).to.deep.equal([
      { from: 101, to: 110 },
      { from: 111, to: 120 },
      { from: 121, to: 123 }
    ]);
    expect(requested.every((window) => window.to - window.from + 1 <= 10)).to.equal(true);
  });
});

describe("balance reconciliation", function () {
  this.timeout(120_000);

  function reconConfig() {
    return loadConfig({
      RPC_URL: "http://127.0.0.1:8545",
      TOKEN_ADDRESS: "0x0000000000000000000000000000000000000abc",
      TREASURY_ADDRESS: "0x0000000000000000000000000000000000000def",
      HD_MNEMONIC: mnemonic,
      DEPOSIT_CONFIRMATIONS: 0
    });
  }

  it("reports solvency from internal liabilities versus on-chain holdings", async () => {
    const store = new PrismaStore(new PrismaClient());
    await store.reset();
    const chain = new StubChain();
    chain.current = 5;
    const service = new MoneyMovementService(reconConfig(), store, chain);

    const user = await service.createUser("recon-user");
    chain.transfers = [{
      from: "0x0000000000000000000000000000000000000000",
      to: user.depositAddress,
      value: usdc(30),
      transactionHash: "0xrecon-deposit",
      blockNumber: 2,
      blockHash: "0xblock2",
      index: 0
    }];
    expect((await service.syncDeposits()).deposits).to.equal(1);

    // We owe the user 30; the same 30 still sits in their deposit wallet on-chain.
    chain.tokenBalances.set(user.depositAddress.toLowerCase(), usdc(30));
    const solvent = await service.reconcileBalances();
    expect(solvent.liabilities.total).to.equal(usdc(30).toString());
    expect(solvent.onChain.total).to.equal(usdc(30).toString());
    expect(solvent.surplus).to.equal("0");
    expect(solvent.solvent).to.equal(true);

    // A deficit: on-chain holdings fall below what we owe.
    chain.tokenBalances.set(user.depositAddress.toLowerCase(), usdc(20));
    const deficit = await service.reconcileBalances();
    expect(deficit.onChain.total).to.equal(usdc(20).toString());
    expect(deficit.surplus).to.equal((usdc(20) - usdc(30)).toString());
    expect(deficit.solvent).to.equal(false);

    await store.close();
  });
});
