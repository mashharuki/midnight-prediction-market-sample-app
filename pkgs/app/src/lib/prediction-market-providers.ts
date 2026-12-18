import { Transaction } from "@midnightntwrk/ledger-v9";
import { FetchZkConfigProvider } from "@midnightntwrk/midnight-js-fetch-zk-config-provider";
import { httpClientProofProvider } from "@midnightntwrk/midnight-js-http-client-proof-provider";
import { indexerPublicDataProvider } from "@midnightntwrk/midnight-js-indexer-public-data-provider";
import { levelPrivateStateProvider } from "@midnightntwrk/midnight-js-level-private-state-provider";
import {
  createMidnightProviderFromHandlers,
  createWalletProviderFromHandlers,
} from "@midnightntwrk/midnight-js-types";
import type { PredictionMarketProviders } from "shared";
import { PredictionMarketPrivateStateId } from "shared";
import type { NetworkId } from "@/utils/networks";
import type { WalletConnectionResult } from "@/utils/types";
import { fromHex, toHex } from "./hex";

export function createPredictionMarketProviders(
  connection: WalletConnectionResult,
  networkId: NetworkId,
): PredictionMarketProviders {
  const { wallet, uris, state } = connection;

  // Midnight.js 6 は台帳の世代 (era) ごとにハンドラを渡す形になった。
  // このサンプルは ledger 9 だけを扱うので v8 は undefined にする。
  // Lace (Connector API 4.x) は残高調整済みのトランザクションを hex で返すので、
  // そのバイト列をそのまま返せば Midnight.js 側で v9 の Finalized として読まれる。
  const walletProvider = createWalletProviderFromHandlers({
    getCoinPublicKey: () => state.coinPublicKey,
    getEncryptionPublicKey: () => state.encryptionPublicKey,
    v8: undefined,
    v9: async (tx) => {
      const result = await wallet.balanceUnsealedTransaction(
        toHex(tx.serialize()),
      );
      return new Uint8Array(fromHex(result.tx));
    },
  });
  const midnightProvider = createMidnightProviderFromHandlers({
    v8: undefined,
    v9: async (tx) => {
      const [txId] = tx.deserialize({ v9: Transaction }).identifiers();
      if (txId === undefined) {
        throw new Error("Transaction has no identifier.");
      }
      await wallet.submitTransaction(toHex(tx.serialize()));
      return txId;
    },
  });

  const zkConfigProvider = new FetchZkConfigProvider(
    `${window.location.origin}/managed/prediction-market`,
    { fetchFunc: fetch.bind(window) },
  );
  // Testnets expose a CORS-enabled hosted prover through Lace's configuration.
  // The same-origin Vite proxy remains necessary only for the local standalone
  // proof server, whose loopback URL cannot be fetched by Lace's service worker.
  const proverServerUri =
    networkId === "undeployed"
      ? `${window.location.origin}/proof-server`
      : uris.proverServerUri;
  return {
    config: { networkId, ttlSeconds: 3600 },
    privateStateProvider: levelPrivateStateProvider({
      privateStoragePasswordProvider: () => "hidden-league-forecast-v1",
      accountId: state.coinPublicKey,
      privateStateStoreName: `${PredictionMarketPrivateStateId}-${networkId}`,
    }),
    publicDataProvider: indexerPublicDataProvider(
      uris.indexerUri,
      uris.indexerWsUri,
    ),
    zkConfigProvider,
    proofProvider: httpClientProofProvider(proverServerUri, zkConfigProvider),
    walletProvider,
    midnightProvider,
  } as PredictionMarketProviders;
}
