// This file is part of midnightntwrk/example-counter.
// Copyright (C) 2025 Midnight Foundation
// SPDX-License-Identifier: Apache-2.0
// Licensed under the Apache License, Version 2.0 (the "License");
// You may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
// http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

import fs from "node:fs";
import path from "node:path";
import { CompiledContract } from "@midnightntwrk/compact-js";
/* eslint-disable @typescript-eslint/no-unsafe-assignment */
/* eslint-disable @typescript-eslint/no-unsafe-member-access */
import * as ledger from "@midnightntwrk/ledger-v9";
import {
  deployContract,
  findDeployedContract,
} from "@midnightntwrk/midnight-js-contracts";
import { httpClientProofProvider } from "@midnightntwrk/midnight-js-http-client-proof-provider";
import { indexerPublicDataProvider } from "@midnightntwrk/midnight-js-indexer-public-data-provider";
import { levelPrivateStateProvider } from "@midnightntwrk/midnight-js-level-private-state-provider";
import { NodeZkConfigProvider } from "@midnightntwrk/midnight-js-node-zk-config-provider";
import {
  createMidnightProviderFromHandlers,
  createWalletProviderFromHandlers,
  type FinalizedTxRead,
  type MidnightProvider,
  type WalletProvider,
} from "@midnightntwrk/midnight-js-types";
import {
  assertIsContractAddress,
  deserializeLedger9CompactContractState,
  toHex,
  ttlOneHour,
} from "@midnightntwrk/midnight-js-utils";
import {
  createKeystore,
  type DefaultConfiguration,
  DefaultForkSchedule,
  DustWallet,
  generateRandomSeed,
  InMemoryTransactionHistoryStorage,
  MidnightBech32m,
  mergeWalletEntries,
  ProtocolVersion,
  PublicKey,
  ShieldedAddress,
  ShieldedCoinPublicKey,
  ShieldedEncryptionPublicKey,
  ShieldedWallet,
  type UnshieldedKeystore,
  UnshieldedWallet,
  WalletEntrySchema,
  WalletFacade,
  WalletSeeds,
  WalletTransaction,
} from "@midnightntwrk/wallet-sdk";
import * as WalletLedger9 from "@midnightntwrk/wallet-sdk/ledger/v9";
import { Buffer } from "buffer";
import {
  createInitialPredictionMarketPrivateState,
  PredictionMarket,
  predictionMarketWitnesses,
} from "contract";
import type { Logger } from "pino";
import * as Rx from "rxjs";
import {
  type DeployedPredictionMarketContract,
  faucetUrlFor,
  type PredictionMarketCircuits,
  type PredictionMarketLedgerState,
  PredictionMarketPrivateStateId,
  type PredictionMarketProviders,
  teamPool,
} from "shared";
import { WebSocket } from "ws";
import { type Config, currentDir } from "./config";
import { DIVIDER } from "./constants";

let logger: Logger;

// Required for GraphQL subscriptions (wallet sync) to work in Node.js
// @ts-expect-error: It's needed to enable WebSocket usage through apollo
globalThis.WebSocket = WebSocket;

export interface WalletContext {
  wallet: WalletFacade;
  seeds: WalletSeeds;
  networkId: string;
  shieldedSecretKeys: ledger.ZswapSecretKeys;
  dustSecretKey: ledger.DustSecretKey;
  unshieldedKeystore: UnshieldedKeystore;
}

/** The NIGHT token's raw id, as the wallet keys its unshielded balances. */
const nightTokenRaw = (): string => ledger.unshieldedToken().raw;

// ─── midnight-js 6 ↔ wallet SDK bridge ───────────────────────────────────────
//
// midnight-js 6 hands the wallet transaction *handles* sealed per ledger era.
// The wallet SDK has its own copy of the ledger classes, so a handle is
// re-decoded from its bytes with the wallet's copy, adopted at the chain's
// active protocol version, and the finalized result goes back as bytes.
// Ported from midnight-js v6.0.0 testkit-js (wallet-transaction.ts).

type WalletStage = "Unbound" | "Finalized";

const walletDecoders = {
  Unbound: (bytes: Uint8Array) =>
    WalletLedger9.Transaction.deserialize(
      "signature",
      "proof",
      "pre-binding",
      bytes,
    ),
  Finalized: (bytes: Uint8Array) =>
    WalletLedger9.Transaction.deserialize(
      "signature",
      "proof",
      "binding",
      bytes,
    ),
} as const;

const activeProtocolVersion = async (wallet: WalletFacade) =>
  (await Rx.firstValueFrom(wallet.state())).activeProtocolVersion;

const adoptInWallet = async <S extends WalletStage>(
  wallet: WalletFacade,
  stage: S,
  tx: { serialize(): Uint8Array },
): Promise<WalletTransaction<S>> =>
  WalletTransaction.adopt(
    stage,
    walletDecoders[stage](tx.serialize()),
    await activeProtocolVersion(wallet),
  ) as WalletTransaction<S>;

const finalizedFromWallet = async (
  wallet: WalletFacade,
  handle: WalletTransaction<"Finalized">,
): Promise<Uint8Array> => {
  const epoch = ProtocolVersion.epochOf(
    await activeProtocolVersion(wallet),
    DefaultForkSchedule.v9,
  );
  const unwrapped = WalletTransaction.unwrapWithin<{
    serialize(): Uint8Array;
  }>(handle, epoch);
  if (unwrapped._tag === "Left") {
    throw unwrapped.left;
  }
  return unwrapped.right.serialize();
};

/**
 * Create the unified WalletProvider & MidnightProvider for midnight-js 6.
 * Only ledger 9 (the current era) is served; ledger 8 is declared unserved.
 */
export const createWalletAndMidnightProvider = (
  ctx: WalletContext,
): WalletProvider & MidnightProvider => {
  const walletProvider = createWalletProviderFromHandlers({
    v8: undefined,
    v9: async (tx, ttl) => {
      const recipe = await ctx.wallet.balanceUnboundTransaction(
        await adoptInWallet(ctx.wallet, "Unbound", tx),
        { ttl: ttl ?? ttlOneHour() },
      );
      // wallet SDK 5 signs with the right proof markers itself, so the
      // manual signing workaround used with wallet SDK 3 is no longer needed.
      const signed = await ctx.wallet.signRecipe(recipe, (payload) =>
        ctx.unshieldedKeystore.signDataAsync(payload),
      );
      return finalizedFromWallet(
        ctx.wallet,
        await ctx.wallet.finalizeRecipe(signed),
      );
    },
    getCoinPublicKey: () => ctx.shieldedSecretKeys.coinPublicKey,
    getEncryptionPublicKey: () => ctx.shieldedSecretKeys.encryptionPublicKey,
  });
  const midnightProvider = createMidnightProviderFromHandlers({
    v8: undefined,
    v9: async (tx) =>
      ctx.wallet.submitTransaction(
        await adoptInWallet(ctx.wallet, "Finalized", tx),
      ),
  });
  return {
    ...walletProvider,
    ...midnightProvider,
    supportedEras: walletProvider.supportedEras,
    balanceTx: walletProvider.balanceTx.bind(walletProvider),
    submitTx: midnightProvider.submitTx.bind(midnightProvider),
    getCoinPublicKey: walletProvider.getCoinPublicKey.bind(walletProvider),
    getEncryptionPublicKey:
      walletProvider.getEncryptionPublicKey.bind(walletProvider),
  };
};

/** Wait until the wallet has fully synced with the network. Returns the synced state. */
export const waitForSync = (wallet: WalletFacade) =>
  Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.throttleTime(5_000),
      Rx.filter((state) => state.isSynced),
    ),
  );

/** Wait until the wallet has a non-zero unshielded balance. Returns the balance. */
export const waitForFunds = (wallet: WalletFacade): Promise<bigint> =>
  Rx.firstValueFrom(
    wallet.state().pipe(
      Rx.throttleTime(10_000),
      Rx.filter((state) => state.isSynced),
      Rx.map((s) => s.unshielded.balances[nightTokenRaw()] ?? 0n),
      Rx.filter((balance) => balance > 0n),
    ),
  );

/** One configuration for all three wallets (wallet SDK 5 shape). */
const buildWalletConfiguration = ({
  networkId,
  indexer,
  indexerWS,
  node,
  proofServer,
}: Config) => ({
  forks: DefaultForkSchedule,
  networkId,
  indexerClientConnection: {
    indexerHttpUrl: indexer,
    indexerWsUrl: indexerWS,
  },
  provingServerUrl: new URL(proofServer),
  relayURL: new URL(node.replace(/^http/, "ws")),
  txHistoryStorage: new InMemoryTransactionHistoryStorage(
    WalletEntrySchema,
    mergeWalletEntries,
  ),
  costParameters: {
    additionalFeeOverhead: 300_000_000_000_000n,
    feeBlocksMargin: 5,
  },
});

// ─── Wallet State Cache ───────────────────────────────────────────────────────

const walletCacheDir = (networkId: string, seed: string) =>
  path.resolve(currentDir, "..", "wallet-cache", networkId, seed.slice(0, 16));

const loadCachedState = (dir: string, name: string): string | null => {
  const p = path.join(dir, `${name}.json`);
  try {
    return fs.existsSync(p) ? fs.readFileSync(p, "utf8") : null;
  } catch {
    return null;
  }
};

const saveCachedState = (dir: string, name: string, data: string): void => {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${name}.json`), data, "utf8");
  } catch {
    // キャッシュ保存失敗は致命的ではないので無視
  }
};

const persistWalletState = async (
  wallet: WalletFacade,
  cacheDir: string,
): Promise<void> => {
  try {
    const [shielded, unshielded, dust] = await Promise.all([
      wallet.shielded.serializeState(),
      wallet.unshielded.serializeState(),
      wallet.dust.serializeState(),
    ]);
    saveCachedState(cacheDir, "shielded", shielded);
    saveCachedState(cacheDir, "unshielded", unshielded);
    saveCachedState(cacheDir, "dust", dust);
  } catch {
    // キャッシュ保存失敗は致命的ではないので無視
  }
};

/**
 * Formats a token balance for display (e.g. 1000000000 -> "1,000,000,000").
 */
const formatBalance = (balance: bigint): string => balance.toLocaleString();

/**
 * Runs an async operation with an animated spinner on the console.
 * Shows ⠋⠙⠹... while running, then ✓ on success or ✗ on failure.
 */
export const withStatus = async <T>(
  message: string,
  fn: () => Promise<T>,
): Promise<T> => {
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let i = 0;
  const interval = setInterval(() => {
    process.stdout.write(`\r  ${frames[i++ % frames.length]} ${message}`);
  }, 80);
  try {
    const result = await fn();
    clearInterval(interval);
    process.stdout.write(`\r  ✓ ${message}\n`);
    return result;
  } catch (e) {
    clearInterval(interval);
    process.stdout.write(`\r  ✗ ${message}\n`);
    throw e;
  }
};

/**
 * Register unshielded NIGHT UTXOs for dust generation.
 *
 * On Preprod/Preview, NIGHT tokens generate DUST over time, but only after
 * the UTXOs have been explicitly designated for dust generation via an on-chain
 * transaction. DUST is the non-transferable fee token used by the Midnight network.
 */
const registerForDustGeneration = async (
  wallet: WalletFacade,
  unshieldedKeystore: UnshieldedKeystore,
): Promise<void> => {
  const state = await Rx.firstValueFrom(
    wallet.state().pipe(Rx.filter((s) => s.isSynced)),
  );

  // Check if dust is already available (e.g. from a previous designation)
  if (state.dust.availableCoins.length > 0) {
    const dustBal = state.dust.balance(new Date());
    console.log(
      `  ✓ Dust tokens already available (${formatBalance(dustBal)} DUST)`,
    );
    return;
  }

  // Only register coins that haven't been designated yet
  const nightUtxos = state.unshielded.availableCoins.filter(
    (coin) =>
      coin.utxo.type === nightTokenRaw() &&
      coin.meta.registeredForDustGeneration !== true,
  );
  if (nightUtxos.length === 0) {
    // All coins already registered — just wait for dust to generate
    await withStatus("Waiting for dust tokens to generate", () =>
      Rx.firstValueFrom(
        wallet.state().pipe(
          Rx.throttleTime(5_000),
          Rx.filter((s) => s.isSynced),
          Rx.filter((s) => s.dust.balance(new Date()) > 0n),
        ),
      ),
    );
    return;
  }

  await withStatus(
    `Registering ${nightUtxos.length} NIGHT UTXO(s) for dust generation`,
    async () => {
      const recipe = await wallet.registerNightUtxosForDustGeneration(
        nightUtxos,
        unshieldedKeystore.getPublicKey(),
        (payload) => unshieldedKeystore.signDataAsync(payload),
      );
      const finalized = await wallet.finalizeRecipe(recipe);
      await wallet.submitTransaction(finalized);
    },
  );

  // Wait for dust to actually generate (balance > 0), not just for coins to appear
  await withStatus("Waiting for dust tokens to generate", () =>
    Rx.firstValueFrom(
      wallet.state().pipe(
        Rx.throttleTime(5_000),
        Rx.filter((s) => s.isSynced),
        Rx.filter((s) => s.dust.balance(new Date()) > 0n),
      ),
    ),
  );
};

/**
 * Prints a formatted wallet summary to the console, showing all three
 * wallet types (Shielded, Unshielded, Dust) with their addresses and balances.
 */
const printWalletSummary = (
  state: Awaited<ReturnType<typeof waitForSync>>,
  unshieldedKeystore: UnshieldedKeystore,
  networkId: string,
) => {
  const unshieldedBalance = state.unshielded.balances[nightTokenRaw()] ?? 0n;

  // Build the bech32m shielded address from coin + encryption public keys
  const coinPubKey = ShieldedCoinPublicKey.fromHexString(
    state.shielded.coinPublicKey.toHexString(),
  );
  const encPubKey = ShieldedEncryptionPublicKey.fromHexString(
    state.shielded.encryptionPublicKey.toHexString(),
  );
  const shieldedAddress = MidnightBech32m.encode(
    networkId,
    new ShieldedAddress(coinPubKey, encPubKey),
  ).toString();

  const DIV = DIVIDER;

  console.log(`
${DIV}
  Wallet Overview                            Network: ${networkId}
${DIV}

  Shielded (ZSwap)
  └─ Address: ${shieldedAddress}

  Unshielded
  ├─ Address: ${unshieldedKeystore.getBech32Address()}
  └─ Balance: ${formatBalance(unshieldedBalance)} tNight

  Dust
  └─ Address: ${MidnightBech32m.encode(networkId, state.dust.address).toString()}

${DIV}`);
};

/**
 * Build (or restore) a wallet from a hex seed, then wait for the wallet
 * to sync and receive funds before returning.
 *
 * Steps:
 *   1. Derive HD keys (Zswap, NightExternal, Dust) from the seed
 *   2. Create the three sub-wallets (Shielded, Unshielded, Dust)
 *   3. Start the WalletFacade and wait for sync
 *   4. Display a wallet summary with all addresses
 *   5. If balance is zero, wait for incoming funds (e.g. from faucet)
 */
export const buildWalletAndWaitForFunds = async (
  config: Config,
  seed: string,
): Promise<WalletContext> => {
  console.log("");

  const networkId = config.networkId;
  const cacheDir = walletCacheDir(networkId, seed);

  // Derive the three wallets' seeds (account 0, index 0, NightExternal) and start them
  const {
    wallet,
    seeds,
    shieldedSecretKeys,
    dustSecretKey,
    unshieldedKeystore,
  } = await withStatus("Building wallet", async () => {
    const seeds = WalletSeeds.fromMasterSeed(Buffer.from(seed, "hex"));
    const shieldedSecretKeys = ledger.ZswapSecretKeys.fromSeed(seeds.shielded);
    const dustSecretKey = ledger.DustSecretKey.fromSeed(seeds.dust);
    const unshieldedKeystore = createKeystore(
      { kind: "schnorr", secret: seeds.unshielded },
      networkId,
    );

    const walletConfig = buildWalletConfiguration(config);

    // Load cached states so wallets resume from last checkpoint instead of genesis
    const shieldedCache = loadCachedState(cacheDir, "shielded");
    const unshieldedCache = loadCachedState(cacheDir, "unshielded");
    const dustCache = loadCachedState(cacheDir, "dust");
    const fromCache = shieldedCache && unshieldedCache && dustCache;

    const [shielded, unshielded, dust] = await Promise.all([
      fromCache
        ? ShieldedWallet(walletConfig).restore(shieldedCache)
        : ShieldedWallet(walletConfig).startWithSeed(seeds.shielded),
      fromCache
        ? UnshieldedWallet(walletConfig).restore(unshieldedCache)
        : UnshieldedWallet(walletConfig).startWithPublicKey(
            PublicKey.fromKeyStore(unshieldedKeystore),
          ),
      fromCache
        ? DustWallet(walletConfig).restore(dustCache)
        : DustWallet(walletConfig).startWithSeed(seeds.dust),
    ]);

    const wallet = await WalletFacade.init({
      configuration: walletConfig as DefaultConfiguration,
      shielded: () => shielded,
      unshielded: () => unshielded,
      dust: () => dust,
    });
    await wallet.start(seeds);

    return {
      wallet,
      seeds,
      shieldedSecretKeys,
      dustSecretKey,
      unshieldedKeystore,
    };
  });

  // Show unshielded address immediately so user can fund via faucet while syncing
  const DIV = DIVIDER;
  const faucet = faucetUrlFor(networkId);
  console.log(`
${DIV}
  Wallet Overview                            Network: ${networkId}
${DIV}
  Unshielded Address (send tNight here):
  ${unshieldedKeystore.getBech32Address()}
${
  faucet
    ? `
  Fund your wallet with tNight from the faucet:
  ${faucet}
`
    : ""
}${DIV}
`);

  // Wait for the wallet to sync with the network
  const syncedState = await withStatus("Syncing with network", () =>
    waitForSync(wallet),
  );

  // Persist wallet state so the next run resumes from this checkpoint
  await persistWalletState(wallet, cacheDir);

  // Display the full wallet summary with all addresses and balances
  printWalletSummary(syncedState, unshieldedKeystore, networkId);

  // Check if wallet has funds; if not, wait for incoming tokens
  const balance = syncedState.unshielded.balances[nightTokenRaw()] ?? 0n;
  if (balance === 0n) {
    const fundedBalance = await withStatus("Waiting for incoming tokens", () =>
      waitForFunds(wallet),
    );
    console.log(`    Balance: ${formatBalance(fundedBalance)} tNight\n`);
  }

  // Register NIGHT UTXOs for dust generation (required for tx fees on Preprod/Preview)
  await registerForDustGeneration(wallet, unshieldedKeystore);

  return {
    wallet,
    seeds,
    networkId,
    shieldedSecretKeys,
    dustSecretKey,
    unshieldedKeystore,
  };
};

/**
 * Create a fresh wallet with a randomly generated seed. The seed is displayed
 * once so the user can save it — it will not be shown again.
 */
export const buildFreshWallet = async (
  config: Config,
): Promise<WalletContext> => {
  const seed = toHex(generateRandomSeed());
  const DIV = DIVIDER;
  console.log(`
${DIV}
  New Wallet Seed — save this before continuing
${DIV}
  ${seed}
${DIV}
`);
  return await buildWalletAndWaitForFunds(config, seed);
};

/**
 * Get the current DUST balance from the wallet state.
 */
export const getDustBalance = async (
  wallet: WalletFacade,
): Promise<{
  available: bigint;
  pending: bigint;
  availableCoins: number;
  pendingCoins: number;
}> => {
  const state = await Rx.firstValueFrom(
    wallet.state().pipe(Rx.filter((s) => s.isSynced)),
  );
  const available = state.dust.balance(new Date());
  const availableCoins = state.dust.availableCoins.length;
  const pendingCoins = state.dust.pendingCoins.length;
  // Sum pending coin initial values for a rough pending balance
  const pending = state.dust.pendingCoins.reduce(
    (sum, c) => sum + c.token.initialValue,
    0n,
  );
  return { available, pending, availableCoins, pendingCoins };
};

/**
 * Monitor DUST balance with a live-updating display.
 * Prints a status line every 5 seconds showing balance, coins, and status.
 * Resolves when the user presses Enter (via the provided signal).
 */
export const monitorDustBalance = async (
  wallet: WalletFacade,
  stopSignal: Promise<void>,
): Promise<void> => {
  let stopped = false;
  void stopSignal.then(() => {
    stopped = true;
  });

  const sub = wallet
    .state()
    .pipe(
      Rx.throttleTime(5_000),
      Rx.filter((s) => s.isSynced),
    )
    .subscribe((state) => {
      if (stopped) return;

      const now = new Date();
      const available = state.dust.balance(now);
      const availableCoins = state.dust.availableCoins.length;
      const pendingCoins = state.dust.pendingCoins.length;

      const registeredNight = state.unshielded.availableCoins.filter(
        (coin) => coin.meta.registeredForDustGeneration === true,
      ).length;
      const totalNight = state.unshielded.availableCoins.length;

      let status = "";
      if (pendingCoins > 0 && availableCoins === 0) {
        status = "⚠ locked by pending tx";
      } else if (available > 0n) {
        status = "✓ ready to deploy";
      } else if (availableCoins > 0) {
        status = "accruing...";
      } else if (registeredNight > 0) {
        status = "waiting for generation...";
      } else {
        status = "no NIGHT registered";
      }

      const time = now.toLocaleTimeString();
      console.log(
        `  [${time}] DUST: ${formatBalance(available)} (${availableCoins} coins, ${pendingCoins} pending) | NIGHT: ${totalNight} UTXOs, ${registeredNight} registered | ${status}`,
      );
    });

  await stopSignal;
  sub.unsubscribe();
};

export function setLogger(_logger: Logger) {
  logger = _logger;
}

// ─── Prediction market ──────────────────────────────────────────────────────

const predictionMarketContractConfig = {
  privateStateStoreName: "prediction-market-private-state",
  zkConfigPath: path.resolve(
    currentDir,
    "..",
    "..",
    "contract",
    "src",
    "managed",
    "prediction-market",
  ),
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const CC = CompiledContract as any;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const predictionMarketCompiledContract = CC.make(
  "prediction-market",
  PredictionMarket.Contract,
).pipe(
  CC.withWitnesses(predictionMarketWitnesses),
  CC.withCompiledFileAssets(predictionMarketContractConfig.zkConfigPath),
);

/**
 * Configure midnight-js providers for prediction-market interaction.
 */
export const configurePredictionMarketProviders = async (
  ctx: WalletContext,
  config: Config,
  accountId?: string,
): Promise<PredictionMarketProviders> => {
  const walletAndMidnightProvider = createWalletAndMidnightProvider(ctx);
  const effectiveAccountId =
    accountId ?? walletAndMidnightProvider.getCoinPublicKey();
  const storagePassword = `${Buffer.from(effectiveAccountId, "hex").toString("base64")}!`;
  const zkConfigProvider = new NodeZkConfigProvider<PredictionMarketCircuits>(
    predictionMarketContractConfig.zkConfigPath,
  );
  return {
    privateStateProvider: levelPrivateStateProvider<
      typeof PredictionMarketPrivateStateId
    >({
      privateStateStoreName:
        predictionMarketContractConfig.privateStateStoreName,
      accountId: effectiveAccountId,
      privateStoragePasswordProvider: () => storagePassword,
    }),
    publicDataProvider: indexerPublicDataProvider(
      config.indexer,
      config.indexerWS,
    ),
    zkConfigProvider,
    proofProvider: httpClientProofProvider(
      config.proofServer,
      zkConfigProvider,
    ),
    walletProvider: walletAndMidnightProvider,
    midnightProvider: walletAndMidnightProvider,
    // midnight-js 5+ reads the network id from here instead of setNetworkId()
    config: { networkId: config.networkId, ttlSeconds: 3600 },
  };
};

export const deployPredictionMarket = async (
  providers: PredictionMarketProviders,
): Promise<DeployedPredictionMarketContract> => {
  logger.info("Deploying prediction-market contract...");
  const contract = await deployContract(providers, {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    compiledContract: predictionMarketCompiledContract as any,
    privateStateId: PredictionMarketPrivateStateId,
    initialPrivateState: createInitialPredictionMarketPrivateState(),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    args: [] as any,
  });
  logger.info(
    `Deployed prediction-market contract at: ${contract.deployTxData.public.contractAddress}`,
  );
  return contract as unknown as DeployedPredictionMarketContract;
};

export const joinPredictionMarket = async (
  providers: PredictionMarketProviders,
  contractAddress: string,
): Promise<DeployedPredictionMarketContract> => {
  assertIsContractAddress(contractAddress);
  logger.info(`Joining prediction market at: ${contractAddress}`);
  const contract = await findDeployedContract(providers, {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    contractAddress: contractAddress as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    compiledContract: predictionMarketCompiledContract as any,
    privateStateId: PredictionMarketPrivateStateId,
    initialPrivateState: createInitialPredictionMarketPrivateState(),
  });
  logger.info(
    `Joined prediction market at: ${contract.deployTxData.public.contractAddress}`,
  );
  return contract as unknown as DeployedPredictionMarketContract;
};

const privateStatesOf = (
  providers: PredictionMarketProviders,
  contract: DeployedPredictionMarketContract,
) =>
  providers.privateStateProvider.forContract(
    contract.deployTxData.public.contractAddress,
  );

export const commitPrediction = async (
  providers: PredictionMarketProviders,
  contract: DeployedPredictionMarketContract,
  team: number,
  stake: bigint,
): Promise<FinalizedTxRead> => {
  logger.info(`Committing prediction for team ${team} with stake ${stake}...`);
  const salt = new Uint8Array(32);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).crypto.getRandomValues(salt);
  // midnight-js 5+: private state is scoped to a contract address
  const privateStates = privateStatesOf(providers, contract);
  const current =
    (await privateStates.get(PredictionMarketPrivateStateId)) ??
    createInitialPredictionMarketPrivateState();
  await privateStates.set(PredictionMarketPrivateStateId, {
    ...current,
    selectedTeam: team,
    stake,
    salt,
  });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const finalizedTxData = await (contract as any).callTx.commit_prediction(
    stake,
  );
  logger.info(
    `Commit TX ${finalizedTxData.public.txId} added in block ${finalizedTxData.public.blockHeight}`,
  );
  return finalizedTxData.public as FinalizedTxRead;
};

export const revealPrediction = async (
  contract: DeployedPredictionMarketContract,
): Promise<FinalizedTxRead> => {
  logger.info("Revealing prediction...");
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const finalizedTxData = await (contract as any).callTx.reveal_prediction();
  logger.info(
    `Reveal TX ${finalizedTxData.public.txId} added in block ${finalizedTxData.public.blockHeight}`,
  );
  return finalizedTxData.public as FinalizedTxRead;
};

export const closePredictions = async (
  contract: DeployedPredictionMarketContract,
): Promise<FinalizedTxRead> =>
  (await (contract as any).callTx.close_predictions())
    .public as FinalizedTxRead;

export const closeReveal = async (
  contract: DeployedPredictionMarketContract,
): Promise<FinalizedTxRead> =>
  (await (contract as any).callTx.close_reveal()).public as FinalizedTxRead;

export const resolveMarket = async (
  contract: DeployedPredictionMarketContract,
  winner: number,
): Promise<FinalizedTxRead> =>
  (await (contract as any).callTx.resolve_market(winner))
    .public as FinalizedTxRead;

export const claimReward = async (
  providers: PredictionMarketProviders,
  contract: DeployedPredictionMarketContract,
  state: PredictionMarketLedgerState,
): Promise<FinalizedTxRead> => {
  const privateState = await privateStatesOf(providers, contract).get(
    PredictionMarketPrivateStateId,
  );
  if (privateState?.stake === null || privateState?.stake === undefined) {
    throw new Error("No committed prediction exists in this wallet");
  }
  const winningPool = teamPool(state, state.winning_team);
  const reward =
    winningPool === 0n
      ? 0n
      : (state.total_pool * privateState.stake) / winningPool;
  return (await (contract as any).callTx.claim_reward(reward))
    .public as FinalizedTxRead;
};

export const getPredictionMarketState = async (
  providers: PredictionMarketProviders,
  contractAddress: string,
): Promise<PredictionMarketLedgerState | null> => {
  assertIsContractAddress(contractAddress);
  logger.info("Checking prediction-market ledger state...");
  const state = await providers.publicDataProvider
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    .queryContractState(contractAddress as any)
    .then((read) =>
      read != null
        ? (PredictionMarket.ledger(
            // midnight-js 5+ returns the state as era-tagged bytes
            deserializeLedger9CompactContractState(
              read.contractState.serialize(),
              { caller: "cli:getPredictionMarketState" },
            ).data,
          ) as unknown as PredictionMarketLedgerState)
        : null,
    );
  logger.info(
    `Prediction-market state: ${JSON.stringify(state, (_key, value) => {
      if (typeof value === "bigint") return value.toString();
      if (value instanceof Uint8Array) {
        return `0x${Buffer.from(value).toString("hex").slice(0, 8)}...`;
      }
      return value;
    })}`,
  );
  return state;
};
