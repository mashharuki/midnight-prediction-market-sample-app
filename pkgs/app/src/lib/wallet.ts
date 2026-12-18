import { type APIError, ErrorCodes } from "@midnightntwrk/dapp-connector-api";
import i18next from "i18next";
import { filter, firstValueFrom, interval, map, take, timeout } from "rxjs";
import semver from "semver";
import {
  COMPATIBLE_CONNECTOR_VERSION,
  DETECT_TIMEOUT_MS,
  POLL_INTERVAL_MS,
  WALLET_UNAVAILABLE_MAX_ATTEMPTS,
  WALLET_UNAVAILABLE_RETRY_DELAY_MS,
} from "@/utils/constants";
import {
  NETWORKS,
  type NetworkId,
  type ServiceUriConfig,
} from "@/utils/networks";
import type {
  DetectedLaceConnector,
  LaceV4Configuration,
  LaceV4Connector,
  LaceV4ShieldedAddress,
  LaceV4WalletAPI,
  WalletAddressState,
  WalletConnectionResult,
} from "@/utils/types";

export class WalletNotFoundError extends Error {
  constructor() {
    super(i18next.t("error.walletNotFound"));
    this.name = "WalletNotFoundError";
  }
}

export class VersionMismatchError extends Error {
  constructor(version: string) {
    super(i18next.t("error.versionMismatch", { version }));
    this.name = "VersionMismatchError";
  }
}

export class NetworkMismatchError extends Error {
  constructor(networkLabel: string) {
    super(i18next.t("error.networkMismatch", { network: networkLabel }));
    this.name = "NetworkMismatchError";
  }
}

export class UserRejectedError extends Error {
  constructor() {
    super(i18next.t("error.userRejected"));
    this.name = "UserRejectedError";
  }
}

export class WalletTimeoutError extends Error {
  constructor() {
    super(i18next.t("error.walletTimeout"));
    this.name = "WalletTimeoutError";
  }
}

export class WalletSyncingError extends Error {
  constructor() {
    super(i18next.t("error.walletSyncing"));
    this.name = "WalletSyncingError";
  }
}

export class WalletUnavailableError extends Error {
  constructor() {
    super(i18next.t("error.walletUnavailable"));
    this.name = "WalletUnavailableError";
  }
}

export type WalletErrorDetails = {
  code?: string;
  reason?: string;
  message: string;
};

/**
 * dapp-connector-api 4.x の APIError は型だけでクラスは提供されないため、
 * `type: "DAppConnectorAPIError"` を持つかどうかで判定する。
 */
export function isConnectorAPIError(error: unknown): error is APIError {
  return (
    error instanceof Error &&
    (error as Partial<APIError>).type === "DAppConnectorAPIError"
  );
}

/** Extract connector diagnostics without relying on undocumented wallet methods. */
export function getWalletErrorDetails(error: unknown): WalletErrorDetails {
  if (isConnectorAPIError(error)) {
    return { code: error.code, reason: error.reason, message: error.message };
  }
  if (error instanceof Error) return { message: error.message };
  return { message: String(error) };
}

export function classifyWalletConnectError(error: unknown): Error {
  const { code, reason, message } = getWalletErrorDetails(error);
  const details = [code, reason, message]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (
    code === ErrorCodes.Rejected ||
    details.includes("rejected") ||
    details.includes("cancel")
  ) {
    return new UserRejectedError();
  }
  if (details.includes("wallet is unavailable")) {
    return new WalletUnavailableError();
  }
  if (details.includes("sync")) return new WalletSyncingError();
  return error instanceof Error ? error : new Error(message);
}

/**
 * Lace(MV3) の Service Worker 再起動やロック解除の直後は、内部の Midnight
 * ウォレットインスタンス (midnightWallets$) がまだ空で、connect() 成功後でも
 * APIError(InternalError, "Wallet is unavailable") が返る。起動待ちで解消する
 * 一時エラーなのでリトライ対象として識別する。
 */
function isWalletInstanceUnavailable(error: unknown): boolean {
  const { code, reason, message } = getWalletErrorDetails(error);
  const details = `${reason ?? ""} ${message}`.toLowerCase();
  return (
    (code === ErrorCodes.InternalError || code === undefined) &&
    details.includes("wallet is unavailable")
  );
}

function isNetworkSelectionError(error: unknown): boolean {
  const { code, reason, message } = getWalletErrorDetails(error);
  const details = `${code ?? ""} ${reason ?? ""} ${message}`.toLowerCase();
  return (
    details.includes("network mismatch") ||
    details.includes("invalid network") ||
    details.includes("unsupported network")
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeUri(uri: string): string {
  return uri.replace(/\/+$/, "").toLowerCase();
}

export function matchesSelectedNetwork(
  uris: ServiceUriConfig,
  networkId: NetworkId,
): boolean {
  const expected = NETWORKS[networkId].fallbackUris;
  return (
    normalizeUri(uris.indexerUri) === normalizeUri(expected.indexerUri) &&
    normalizeUri(uris.substrateNodeUri) ===
      normalizeUri(expected.substrateNodeUri)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** Connector API 4.x のコネクタ（apiVersion と connect() を持つ）かを判定する。 */
export function isLaceV4Connector(value: unknown): value is LaceV4Connector {
  return (
    isRecord(value) &&
    typeof value.apiVersion === "string" &&
    typeof value.connect === "function"
  );
}

/**
 * Lace は検出された後で connect() などを付け足すことがあるので、
 * まず apiVersion で見つけ、API の世代は接続時に確かめる。
 */
export function findLaceConnector(
  midnight: unknown,
): DetectedLaceConnector | null {
  if (!isRecord(midnight)) return null;
  const candidates = [midnight.mnLace, ...Object.values(midnight)];
  return (
    candidates.find(
      (candidate): candidate is DetectedLaceConnector =>
        isRecord(candidate) && typeof candidate.apiVersion === "string",
    ) ?? null
  );
}

function detectConnectorAPI(): Promise<DetectedLaceConnector> {
  return firstValueFrom(
    interval(POLL_INTERVAL_MS).pipe(
      map(() => findLaceConnector(globalThis.midnight)),
      filter((api): api is DetectedLaceConnector => api !== null),
      take(1),
      timeout({ first: DETECT_TIMEOUT_MS }),
    ),
  ).catch(() => {
    throw new WalletNotFoundError();
  });
}

function logConnectorFailure(
  operation: "connect" | "getConfiguration" | "getShieldedAddresses",
  networkId: NetworkId,
  error: unknown,
): void {
  console.error("[wallet] connector request failed", {
    operation,
    networkId,
    origin: globalThis.location?.origin ?? "unknown",
    ...getWalletErrorDetails(error),
  });
}

/**
 * Lace が起動直後で "Wallet is unavailable" を返す間は少し待って再試行する。
 */
async function withWalletStartupRetry<T>(
  operation: "connect" | "getShieldedAddresses",
  networkId: NetworkId,
  run: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run();
    } catch (error: unknown) {
      if (
        isWalletInstanceUnavailable(error) &&
        attempt < WALLET_UNAVAILABLE_MAX_ATTEMPTS
      ) {
        console.warn(
          "[wallet] Lace midnight wallet not started yet; retrying",
          { operation, attempt, networkId },
        );
        await sleep(WALLET_UNAVAILABLE_RETRY_DELAY_MS);
        continue;
      }
      logConnectorFailure(operation, networkId, error);
      if (operation === "connect" && isNetworkSelectionError(error)) {
        throw new NetworkMismatchError(NETWORKS[networkId].label);
      }
      throw classifyWalletConnectError(error);
    }
  }
}

/**
 * ウォレットの設定を dApp 用の URI にする。
 * proverServerUri は 4.x で省略可（非推奨）なので、無ければネットワーク設定の値を使う。
 */
export function normalizeV4Configuration(
  config: LaceV4Configuration,
  fallback: ServiceUriConfig,
): ServiceUriConfig {
  return {
    indexerUri: config.indexerUri ?? config.indexerUrl ?? fallback.indexerUri,
    indexerWsUri:
      config.indexerWsUri ??
      config.indexerWsUrl ??
      config.indexerWebSocketUrl ??
      fallback.indexerWsUri,
    proverServerUri:
      config.proverServerUri ??
      config.proofServerUri ??
      config.proverUri ??
      config.proofServerUrl ??
      fallback.proverServerUri,
    substrateNodeUri:
      config.substrateNodeUri ??
      config.nodeUri ??
      config.substrateUri ??
      fallback.substrateNodeUri,
  };
}

function toWalletState(address: LaceV4ShieldedAddress): WalletAddressState {
  return {
    address: address.shieldedAddress ?? address.address ?? "",
    coinPublicKey: address.shieldedCoinPublicKey ?? address.coinPublicKey ?? "",
    encryptionPublicKey:
      address.shieldedEncryptionPublicKey ?? address.encryptionPublicKey ?? "",
  };
}

/**
 * アドレスを読む。Lace はコネクタ側にアドレス API を出すことがあるのでそちらを優先し、
 * 無ければ 4.x の仕様どおり connect() の戻り値から読む。
 */
async function readShieldedAddress(
  wallet: LaceV4WalletAPI,
  connector: LaceV4Connector,
): Promise<LaceV4ShieldedAddress> {
  const result = connector.getShieldedAddresses
    ? await connector.getShieldedAddresses()
    : wallet.getShieldedAddresses
      ? await wallet.getShieldedAddresses()
      : undefined;
  if (!result) {
    throw new Error("Lace does not expose getShieldedAddresses().");
  }
  const address = Array.isArray(result) ? result[0] : result;
  if (!address) throw new Error("Lace returned no shielded address.");
  return address;
}

/**
 * Connector API 4.x で接続する:
 * connect(networkId) -> getConfiguration() -> getShieldedAddresses()
 */
export async function connectWithLaceV4(
  connector: LaceV4Connector,
  networkId: NetworkId,
): Promise<WalletConnectionResult> {
  const wallet = await withWalletStartupRetry("connect", networkId, () =>
    connector.connect(networkId),
  );

  const fallback = NETWORKS[networkId].fallbackUris;
  const configurationReaders = [
    wallet.getConfiguration?.bind(wallet),
    connector.getConfiguration?.bind(connector),
  ].filter(
    (reader): reader is () => Promise<LaceV4Configuration> =>
      typeof reader === "function",
  );
  let uris = fallback;
  for (const readConfiguration of configurationReaders) {
    try {
      const config = await readConfiguration();
      if (config.networkId !== undefined && config.networkId !== networkId) {
        console.error("[wallet] connector network id mismatch", {
          requestedNetwork: networkId,
          connectorNetwork: config.networkId,
        });
        throw new NetworkMismatchError(NETWORKS[networkId].label);
      }
      uris = normalizeV4Configuration(config, fallback);
      break;
    } catch (error: unknown) {
      if (error instanceof NetworkMismatchError) throw error;
      console.warn(
        "[wallet] configuration lookup failed; using fallback URIs",
        {
          networkId,
          ...getWalletErrorDetails(error),
        },
      );
    }
  }

  if (!matchesSelectedNetwork(uris, networkId)) {
    console.error("[wallet] connector network mismatch", {
      requestedNetwork: networkId,
      requestedUris: fallback,
      connectorUris: uris,
    });
    throw new NetworkMismatchError(NETWORKS[networkId].label);
  }

  const address = await withWalletStartupRetry(
    "getShieldedAddresses",
    networkId,
    () => readShieldedAddress(wallet, connector),
  );
  return { wallet, uris, state: toWalletState(address) };
}

export async function connectToWallet(
  networkId: NetworkId,
): Promise<WalletConnectionResult> {
  const connector = await detectConnectorAPI();
  console.info("[wallet] Lace connector detected", {
    origin: globalThis.location?.origin ?? "unknown",
    networkId,
    apiVersion: connector.apiVersion,
    supportsConnect: isLaceV4Connector(connector),
  });
  if (!semver.satisfies(connector.apiVersion, COMPATIBLE_CONNECTOR_VERSION)) {
    throw new VersionMismatchError(connector.apiVersion);
  }
  if (!isLaceV4Connector(connector)) {
    throw new Error(i18next.t("error.unsupportedApi"));
  }
  return connectWithLaceV4(connector, networkId);
}
