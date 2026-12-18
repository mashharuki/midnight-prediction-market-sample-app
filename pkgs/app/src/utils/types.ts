import type {
  Configuration,
  ConnectedAPI,
  InitialAPI,
} from "@midnightntwrk/dapp-connector-api";
import type { ServiceUriConfig } from "./networks";

/**
 * Lace が返す設定。dapp-connector-api 4.x の Configuration を基本に、
 * 過去の Lace ビルドで見られた別名フィールドも受け付ける。
 */
export type LaceV4Configuration = Partial<
  Configuration & {
    indexerUrl: string;
    indexerWsUrl: string;
    indexerWebSocketUrl: string;
    proofServerUri: string;
    proverUri: string;
    proofServerUrl: string;
    nodeUri: string;
    substrateUri: string;
  }
>;

/** getShieldedAddresses() の結果。過去の Lace ビルドの別名フィールドも受け付ける。 */
export type LaceV4ShieldedAddress = {
  address?: string;
  shieldedAddress?: string;
  coinPublicKey?: string;
  shieldedCoinPublicKey?: string;
  encryptionPublicKey?: string;
  shieldedEncryptionPublicKey?: string;
};

type LaceAddressReader = () => Promise<
  LaceV4ShieldedAddress | LaceV4ShieldedAddress[]
>;

/** 検出に必要な最小限の形。connect() などの有無は検出後に確かめる。 */
export type DetectedLaceConnector = {
  apiVersion: string;
};

/** connect() が返すウォレット API（4.x の ConnectedAPI）。 */
export type LaceV4WalletAPI = Omit<
  ConnectedAPI,
  "getConfiguration" | "getShieldedAddresses"
> & {
  getConfiguration?: () => Promise<LaceV4Configuration>;
  getShieldedAddresses?: LaceAddressReader;
};

/**
 * window.midnight に注入されるコネクタ（4.x の InitialAPI）。
 * Lace はアドレス・設定の API をコネクタ側にも出すことがあるので、それも任意で受け付ける。
 */
export type LaceV4Connector = Omit<InitialAPI, "connect"> & {
  connect: (networkId: string) => Promise<LaceV4WalletAPI>;
  getConfiguration?: () => Promise<LaceV4Configuration>;
  getShieldedAddresses?: LaceAddressReader;
};

/** ウォレットの shielded アドレスと鍵（getShieldedAddresses() の結果） */
export type WalletAddressState = {
  address: string;
  coinPublicKey: string;
  encryptionPublicKey: string;
};

// ---------------------------------------------------------------------------
// Wallet 接続結果
// ---------------------------------------------------------------------------

/** connectToWallet() の戻り値。ウォレット API・URI 設定・アドレス情報を含む */
export type WalletConnectionResult = {
  wallet: LaceV4WalletAPI;
  uris: ServiceUriConfig;
  state: WalletAddressState;
};

// ---------------------------------------------------------------------------
// WalletContext 関連
// ---------------------------------------------------------------------------

/**
 * ウォレット接続状態を表す判別共用体型。
 * status フィールドでナローイングして使う：
 *   "disconnected" → 未接続
 *   "connecting"   → 接続処理中（ボタン無効化などに利用）
 *   "connected"    → 接続済み（connection に API・アドレス・URI が入る）
 *   "error"        → 接続失敗（トースト表示後にこの状態になる）
 */
export type WalletState =
  | { status: "disconnected" }
  | { status: "connecting" }
  | { status: "connected"; connection: WalletConnectionResult }
  | { status: "error" };

export interface WalletContextValue {
  state: WalletState;
  connect: () => Promise<void>;
  disconnect: () => void;
}

// ---------------------------------------------------------------------------
// Balance 関連
// ---------------------------------------------------------------------------

/** 残高取得の非同期ステートマシン */
export type BalanceState =
  | { status: "idle" }
  | { status: "loading" }
  | {
      status: "loaded";
      shielded: string;
      unshielded: string;
      dust: string;
    }
  | { status: "error" };
