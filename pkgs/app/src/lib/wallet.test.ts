import { type APIError, ErrorCodes } from "@midnightntwrk/dapp-connector-api";
import { describe, expect, it, vi } from "vitest";
import { WALLET_UNAVAILABLE_MAX_ATTEMPTS } from "@/utils/constants";
import { NETWORKS } from "@/utils/networks";
import type {
  LaceV4Connector,
  LaceV4WalletAPI,
  WalletAddressState,
} from "@/utils/types";
import {
  classifyWalletConnectError,
  connectWithLaceV4,
  findLaceConnector,
  isLaceV4Connector,
  NetworkMismatchError,
  UserRejectedError,
  WalletSyncingError,
  WalletUnavailableError,
} from "./wallet";

const state: WalletAddressState = {
  address: "mn_addr_preview",
  coinPublicKey: "mn_coin_preview",
  encryptionPublicKey: "mn_enc_preview",
};

/** dapp-connector-api 4.x の APIError は型だけなので、同じ形のエラーを作る。 */
function apiError(code: APIError["code"], reason: string): APIError {
  return Object.assign(new Error(reason), {
    type: "DAppConnectorAPIError" as const,
    code,
    reason,
  });
}

/** InitialAPI の表示用フィールドを埋めたテスト用コネクタを作る。 */
function laceConnector(
  overrides: Partial<LaceV4Connector> & Pick<LaceV4Connector, "connect">,
): LaceV4Connector {
  return {
    name: "Midnight Lace",
    icon: "",
    rdns: "io.lace.midnight",
    apiVersion: "4.0.0",
    ...overrides,
  };
}

describe("Lace configuration checks", () => {
  it("rejects a Lace configuration for a different network id", async () => {
    const wallet = {
      getConfiguration: vi.fn().mockResolvedValue({
        ...NETWORKS.preprod.fallbackUris,
        networkId: "preprod",
      }),
      getShieldedAddresses: vi.fn(),
    } as unknown as LaceV4WalletAPI;

    await expect(
      connectWithLaceV4(
        laceConnector({ connect: vi.fn().mockResolvedValue(wallet) }),
        "preview",
      ),
    ).rejects.toBeInstanceOf(NetworkMismatchError);
    expect(wallet.getShieldedAddresses).not.toHaveBeenCalled();
  });

  it("rejects Lace URIs that belong to a different network", async () => {
    const wallet = {
      getConfiguration: vi
        .fn()
        .mockResolvedValue(NETWORKS.preprod.fallbackUris),
      getShieldedAddresses: vi.fn(),
    } as unknown as LaceV4WalletAPI;

    await expect(
      connectWithLaceV4(
        laceConnector({ connect: vi.fn().mockResolvedValue(wallet) }),
        "preview",
      ),
    ).rejects.toBeInstanceOf(NetworkMismatchError);
    expect(wallet.getShieldedAddresses).not.toHaveBeenCalled();
  });
});

describe("Lace v4 detection", () => {
  it("discovers a v4-only connector injected under a non-mnLace key", () => {
    const v4 = {
      apiVersion: "4.0.0",
      connect: vi.fn(),
      getConfiguration: vi.fn(),
      getShieldedAddresses: vi.fn(),
    };

    const found = findLaceConnector({ lace: v4 });
    expect(found).toBe(v4);
    expect(isLaceV4Connector(found)).toBe(true);
  });

  it("discovers an apiVersion-only provider before its optional capabilities are available", () => {
    expect(findLaceConnector({ lace: { apiVersion: "4.0.0" } })).toEqual({
      apiVersion: "4.0.0",
    });
  });

  it("connects with the v4 connector and reads addresses from the connector", async () => {
    const wallet = {} as LaceV4WalletAPI;
    const connector = laceConnector({
      connect: vi.fn().mockResolvedValue(wallet),
      getConfiguration: vi
        .fn()
        .mockResolvedValue(NETWORKS.preview.fallbackUris),
      getShieldedAddresses: vi.fn().mockResolvedValue({
        shieldedAddress: state.address,
        shieldedCoinPublicKey: state.coinPublicKey,
        shieldedEncryptionPublicKey: state.encryptionPublicKey,
      }),
    });

    await expect(
      connectWithLaceV4(connector, "preview"),
    ).resolves.toMatchObject({
      wallet,
      uris: NETWORKS.preview.fallbackUris,
      state,
    });
    expect(connector.connect).toHaveBeenCalledWith("preview");
    expect(connector.getConfiguration).toHaveBeenCalledOnce();
    expect(connector.getShieldedAddresses).toHaveBeenCalledOnce();
  });

  it("prefers the v4 connector address API over the legacy wallet API", async () => {
    const wallet = {
      getShieldedAddresses: vi.fn().mockResolvedValue({
        shieldedAddress: "legacy-address",
      }),
    } as unknown as LaceV4WalletAPI;
    const connector = laceConnector({
      connect: vi.fn().mockResolvedValue(wallet),
      getConfiguration: vi
        .fn()
        .mockResolvedValue(NETWORKS.preview.fallbackUris),
      getShieldedAddresses: vi.fn().mockResolvedValue({
        shieldedAddress: state.address,
        shieldedCoinPublicKey: state.coinPublicKey,
        shieldedEncryptionPublicKey: state.encryptionPublicKey,
      }),
    });

    await expect(
      connectWithLaceV4(connector, "preview"),
    ).resolves.toMatchObject({ state });
    expect(connector.getShieldedAddresses).toHaveBeenCalledOnce();
    expect(wallet.getShieldedAddresses).not.toHaveBeenCalled();
  });

  it("falls back to the legacy wallet address API", async () => {
    const wallet = {
      getShieldedAddresses: vi.fn().mockResolvedValue({
        shieldedAddress: state.address,
        shieldedCoinPublicKey: state.coinPublicKey,
        shieldedEncryptionPublicKey: state.encryptionPublicKey,
      }),
    } as unknown as LaceV4WalletAPI;
    const connector = laceConnector({
      connect: vi.fn().mockResolvedValue(wallet),
    });

    await expect(
      connectWithLaceV4(connector, "preview"),
    ).resolves.toMatchObject({ state });
    expect(wallet.getShieldedAddresses).toHaveBeenCalledOnce();
  });

  it("keeps a successful v4 connection when configuration lookup is unavailable", async () => {
    const wallet = {
      getConfiguration: vi
        .fn()
        .mockRejectedValue(new Error("Wallet is unavailable")),
    } as unknown as LaceV4WalletAPI;
    const connector = laceConnector({
      connect: vi.fn().mockResolvedValue(wallet),
      getShieldedAddresses: vi.fn().mockResolvedValue({
        shieldedAddress: state.address,
        shieldedCoinPublicKey: state.coinPublicKey,
        shieldedEncryptionPublicKey: state.encryptionPublicKey,
      }),
    });

    await expect(
      connectWithLaceV4(connector, "preview"),
    ).resolves.toMatchObject({
      wallet,
      uris: NETWORKS.preview.fallbackUris,
      state,
    });
  });

  it("retries reading addresses while the Lace midnight wallet is still starting", async () => {
    vi.useFakeTimers();
    try {
      const connector = laceConnector({
        connect: vi.fn().mockResolvedValue({} as LaceV4WalletAPI),
        getConfiguration: vi
          .fn()
          .mockResolvedValue(NETWORKS.preview.fallbackUris),
        getShieldedAddresses: vi
          .fn()
          .mockRejectedValueOnce(
            apiError(ErrorCodes.InternalError, "Wallet is unavailable"),
          )
          .mockRejectedValueOnce(
            apiError(ErrorCodes.InternalError, "Wallet is unavailable"),
          )
          .mockResolvedValue({
            shieldedAddress: state.address,
            shieldedCoinPublicKey: state.coinPublicKey,
            shieldedEncryptionPublicKey: state.encryptionPublicKey,
          }),
      });

      const result = connectWithLaceV4(connector, "preview");
      const assertion = expect(result).resolves.toMatchObject({ state });
      await vi.runAllTimersAsync();
      await assertion;
      expect(connector.getShieldedAddresses).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries when the extension bridge omits the API error code", async () => {
    vi.useFakeTimers();
    try {
      const connector = laceConnector({
        connect: vi.fn().mockResolvedValue({} as LaceV4WalletAPI),
        getShieldedAddresses: vi
          .fn()
          .mockRejectedValueOnce(new Error("Wallet is unavailable"))
          .mockResolvedValue({
            shieldedAddress: state.address,
            shieldedCoinPublicKey: state.coinPublicKey,
            shieldedEncryptionPublicKey: state.encryptionPublicKey,
          }),
      });

      const result = connectWithLaceV4(connector, "preview");
      const assertion = expect(result).resolves.toMatchObject({ state });
      await vi.runAllTimersAsync();
      await assertion;
      expect(connector.getShieldedAddresses).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("raises WalletUnavailableError after exhausting startup retries", async () => {
    vi.useFakeTimers();
    try {
      const connector = laceConnector({
        connect: vi.fn().mockResolvedValue({} as LaceV4WalletAPI),
        getShieldedAddresses: vi
          .fn()
          .mockRejectedValue(
            apiError(ErrorCodes.InternalError, "Wallet is unavailable"),
          ),
      });

      const result = connectWithLaceV4(connector, "preview");
      const assertion = expect(result).rejects.toBeInstanceOf(
        WalletUnavailableError,
      );
      await vi.runAllTimersAsync();
      await assertion;
      expect(connector.getShieldedAddresses).toHaveBeenCalledTimes(
        WALLET_UNAVAILABLE_MAX_ATTEMPTS,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries connect while the Lace Midnight wallet is starting", async () => {
    vi.useFakeTimers();
    try {
      const connector = laceConnector({
        connect: vi
          .fn()
          .mockRejectedValueOnce(
            apiError(ErrorCodes.InternalError, "Wallet is unavailable"),
          )
          .mockResolvedValue({} as LaceV4WalletAPI),
        getShieldedAddresses: vi.fn().mockResolvedValue({
          shieldedAddress: state.address,
          shieldedCoinPublicKey: state.coinPublicKey,
          shieldedEncryptionPublicKey: state.encryptionPublicKey,
        }),
      });

      const result = connectWithLaceV4(connector, "preview");
      const assertion = expect(result).resolves.toMatchObject({ state });
      await vi.runAllTimersAsync();
      await assertion;
      expect(connector.connect).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("explains an invalid Lace network selection", async () => {
    const connector = laceConnector({
      connect: vi
        .fn()
        .mockRejectedValue(
          apiError(ErrorCodes.InternalError, "Invalid network ID"),
        ),
    });

    await expect(
      connectWithLaceV4(connector, "preview"),
    ).rejects.toBeInstanceOf(NetworkMismatchError);
  });

  it("preserves the Lace wallet receiver when reading shielded addresses", async () => {
    const wallet = {
      getShieldedAddresses: vi.fn(function (this: unknown) {
        expect(this).toBe(wallet);
        return {
          shieldedAddress: state.address,
          shieldedCoinPublicKey: state.coinPublicKey,
          shieldedEncryptionPublicKey: state.encryptionPublicKey,
        };
      }),
    } as unknown as LaceV4WalletAPI;
    const connector = laceConnector({
      connect: vi.fn().mockResolvedValue(wallet),
    });

    await expect(
      connectWithLaceV4(connector, "preview"),
    ).resolves.toMatchObject({ state });
    expect(wallet.getShieldedAddresses).toHaveBeenCalledOnce();
  });
});

describe("Lace connector error classification", () => {
  it("classifies connector rejection, sync, and preserves internal errors", () => {
    expect(
      classifyWalletConnectError(
        apiError(ErrorCodes.Rejected, "User rejected request"),
      ),
    ).toBeInstanceOf(UserRejectedError);
    expect(
      classifyWalletConnectError(
        apiError(ErrorCodes.InternalError, "Wallet is syncing"),
      ),
    ).toBeInstanceOf(WalletSyncingError);

    const internal = apiError(
      ErrorCodes.InternalError,
      "Indexer is unavailable",
    );
    expect(classifyWalletConnectError(internal)).toBe(internal);
  });

  it("classifies the Lace wallet-instance-unavailable error with guidance", () => {
    expect(
      classifyWalletConnectError(
        apiError(ErrorCodes.InternalError, "Wallet is unavailable"),
      ),
    ).toBeInstanceOf(WalletUnavailableError);
  });
});
