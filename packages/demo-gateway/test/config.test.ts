import { describe, expect, it } from "vitest";
import {
  GATEWAY_RELEASE_VERSION,
  MIN_REFERENCE_ONCHAIN_OUTPUT_SOMPI,
  readGatewayConfig,
  type GatewayEnv,
} from "../src/config.js";

const BASE_ENV: GatewayEnv = {
  GATEWAY_STATE: {} as GatewayEnv["GATEWAY_STATE"],
  KASPA_X402_NETWORK: "kaspa:testnet-10",
  KASPA_X402_CHAIN_BROADCAST_MODE: "pnn",
  KASPA_X402_PNN_ENDPOINTS: "wss://pnn.example.test",
  KASPA_X402_CHAIN_TRUST_MODE: "trusted-single-source",
  KASPA_X402_PAY_TO:
    "kaspatest:qzlws9lm7uyt0tftzffshnyeu2zcqk4kf7hw5ghk6v0zh093vnkljcy2fl0fh",
  KASPA_X402_SERVER_PUBLIC_KEY:
    "bee817fbf708b7ad2b12530bcc99e285805ab64faeea22f6d31e2bbcb164edf9",
};

describe("gateway config", () => {
  it("requires an explicit chain-evidence trust policy for protected operation", () => {
    expect(() => readGatewayConfig({
      ...BASE_ENV,
      KASPA_X402_GATEWAY_ENABLED: "true",
      KASPA_X402_ADMISSION_HMAC_KEY: "a".repeat(32),
      KASPA_X402_CHAIN_TRUST_MODE: undefined,
    })).toThrow("KASPA_X402_CHAIN_TRUST_MODE");
    expect(readGatewayConfig({
      ...BASE_ENV,
      KASPA_X402_GATEWAY_ENABLED: "true",
      KASPA_X402_ADMISSION_HMAC_KEY: "a".repeat(32),
      KASPA_X402_CHAIN_TRUST_MODE: "trusted-single-source",
    } as GatewayEnv)).toMatchObject({ chainTrustMode: "trusted-single-source" });
  });

  it("counts trust domains rather than failover URLs for optional corroboration", () => {
    const independent = { ...BASE_ENV,
      KASPA_X402_GATEWAY_ENABLED: "true",
      KASPA_X402_ADMISSION_HMAC_KEY: "a".repeat(32),
      KASPA_X402_CHAIN_TRUST_MODE: "independent-corroboration",
      KASPA_X402_CHAIN_REQUIRED_AUTHORITIES: "2",
    };
    expect(() => readGatewayConfig({ ...independent,
      KASPA_X402_PNN_VERIFICATION_AUTHORITIES: JSON.stringify([{
        trustDomain: "one-operator", endpoints: ["wss://one.example.test", "wss://one-failover.example.test"],
      }]),
    })).toThrow("at least two trust domains");
    expect(readGatewayConfig({ ...independent,
      KASPA_X402_PNN_VERIFICATION_AUTHORITIES: JSON.stringify([
        { trustDomain: "one-operator", endpoints: ["wss://one.example.test", "wss://one-failover.example.test"] },
        { trustDomain: "another-operator", endpoints: ["wss://two.example.test"] },
      ]),
    })).toMatchObject({ chainTrustMode: "independent-corroboration", requiredAuthorities: 2,
      verificationAuthorities: [{ trustDomain: "one-operator" }, { trustDomain: "another-operator" }] });
  });
  it("rejects exact offers below the reference on-chain output policy", () => {
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_EXACT_AMOUNT: "9999999",
        KASPA_X402_MIN_DEPOSIT_SOMPI: String(
          MIN_REFERENCE_ONCHAIN_OUTPUT_SOMPI,
        ),
      }),
    ).toThrow(
      "KASPA_X402_EXACT_AMOUNT is below reference on-chain output policy 10000000",
    );
  });

  it("rejects batch deposits below the reference on-chain output policy", () => {
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_EXACT_AMOUNT: String(MIN_REFERENCE_ONCHAIN_OUTPUT_SOMPI),
        KASPA_X402_MIN_DEPOSIT_SOMPI: "9999999",
      }),
    ).toThrow(
      "KASPA_X402_MIN_DEPOSIT_SOMPI is below reference on-chain output policy 10000000",
    );
  });

  it("rejects batch claim reserves below the reference on-chain output policy", () => {
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_CLAIM_RESERVE_SOMPI: "9999999",
      }),
    ).toThrow(
      "KASPA_X402_CLAIM_RESERVE_SOMPI is below reference on-chain output policy 10000000",
    );
  });

  it("accepts payable exact and batch deposit values", () => {
    expect(
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_EXACT_AMOUNT: "20000000",
        KASPA_X402_MIN_DEPOSIT_SOMPI: "20000000",
      }),
    ).toMatchObject({
      enabled: false,
      exactAmount: "20000000",
      exactProfile: "standard-native",
      batchAmount: "500",
      minDepositSompi: "20000000",
      claimReserveSompi: "10000000",
      refundTimeoutDaaDelta: "36000",
      minimumRefundLeadDaa: "1000",
      globalConcurrency: 64,
    });
  });

  it("bounds deployment-wide concurrency configuration", () => {
    expect(
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_GLOBAL_CONCURRENCY: "1",
      }),
    ).toMatchObject({ globalConcurrency: 1 });
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_GLOBAL_CONCURRENCY: "257",
      }),
    ).toThrow("KASPA_X402_GLOBAL_CONCURRENCY is outside range 1-256");
  });

  it("requires the batch deposit to cover one route charge plus the advertised claim reserve", () => {
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_EXACT_AMOUNT: String(MIN_REFERENCE_ONCHAIN_OUTPUT_SOMPI),
        KASPA_X402_BATCH_AMOUNT: "9000000",
        KASPA_X402_MIN_DEPOSIT_SOMPI: String(
          MIN_REFERENCE_ONCHAIN_OUTPUT_SOMPI,
        ),
        KASPA_X402_CLAIM_RESERVE_SOMPI: "10000000",
      }),
    ).toThrow(
      "KASPA_X402_MIN_DEPOSIT_SOMPI must cover KASPA_X402_BATCH_AMOUNT plus KASPA_X402_CLAIM_RESERVE_SOMPI",
    );
  });

  it("parses and validates the exact profile", () => {
    expect(
      readGatewayConfig({ ...BASE_ENV, KASPA_X402_EXACT_PROFILE: "additive" }),
    ).toMatchObject({ exactProfile: "additive" });
    expect(() =>
      readGatewayConfig({ ...BASE_ENV, KASPA_X402_EXACT_PROFILE: "legacy" }),
    ).toThrow("KASPA_X402_EXACT_PROFILE must be standard-native or additive");
  });

  it("requires an absolute refund timeout delta beyond the server safety lead", () => {
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_REFUND_TIMEOUT_DAA_DELTA: "1000",
        KASPA_X402_MINIMUM_REFUND_LEAD_DAA: "1000",
      }),
    ).toThrow(
      "KASPA_X402_REFUND_TIMEOUT_DAA_DELTA must exceed KASPA_X402_MINIMUM_REFUND_LEAD_DAA",
    );
  });

  it("parses the operator switch and canary base urls", () => {
    expect(
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_GATEWAY_ENABLED: "false",
        KASPA_X402_SITE_BASE_URL: "https://kaspa-x402.org/",
        KASPA_X402_GATEWAY_BASE_URL: "https://demo.kaspa-x402.org/",
      }),
    ).toMatchObject({
      enabled: false,
      siteBaseUrl: "https://kaspa-x402.org",
      gatewayBaseUrl: "https://demo.kaspa-x402.org",
      releaseVersion: GATEWAY_RELEASE_VERSION,
    });
  });

  it("rejects an invalid release canary version", () => {
    expect(() =>
      readGatewayConfig({ ...BASE_ENV, KASPA_X402_RELEASE_VERSION: "latest" }),
    ).toThrow(`KASPA_X402_RELEASE_VERSION must be ${GATEWAY_RELEASE_VERSION}`);
  });

  it("rejects invalid operator switch values", () => {
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_GATEWAY_ENABLED: "maybe",
      }),
    ).toThrow("KASPA_X402_GATEWAY_ENABLED must be true or false");
  });

  it("parses PNN broadcast settings", () => {
    expect(
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_CHAIN_BROADCAST_MODE: "pnn",
        KASPA_X402_ALLOW_INSECURE_LOOPBACK: "true",
        KASPA_X402_PNN_ENDPOINTS:
          "wss://vector-10.kaspa.green/kaspa/testnet-10/wrpc/json, ws://127.0.0.1:17210",
        KASPA_X402_PNN_TIMEOUT_MS: "20000",
        KASPA_X402_PNN_ATTEMPTS: "3",
      }),
    ).toMatchObject({
      chainBroadcastMode: "pnn",
      pnnEndpoints: [
        "wss://vector-10.kaspa.green/kaspa/testnet-10/wrpc/json",
        "ws://127.0.0.1:17210/",
      ],
      pnnTimeoutMs: 20000,
      pnnAttempts: 3,
    });
  });

  it("requires endpoints when PNN broadcast mode is selected", () => {
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_CHAIN_BROADCAST_MODE: "pnn",
        KASPA_X402_PNN_ENDPOINTS: "",
      }),
    ).toThrow(
      "KASPA_X402_PNN_ENDPOINTS is required when KASPA_X402_CHAIN_BROADCAST_MODE=pnn",
    );
  });

  it("rejects non-local cleartext PNN endpoints", () => {
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_CHAIN_BROADCAST_MODE: "pnn",
        KASPA_X402_PNN_ENDPOINTS:
          "ws://example.test/kaspa/testnet-10/wrpc/json",
      }),
    ).toThrow("Kaspa pnn endpoint must use wss:");
  });

  it("requires explicit literal-loopback development for cleartext PNN", () => {
    expect(() => readGatewayConfig({ ...BASE_ENV,
      KASPA_X402_PNN_ENDPOINTS: "ws://127.0.0.1:17210",
    })).toThrow();
    for (const endpoint of ["ws://localhost:17210", "ws://127.0.0.2:17210",
      "ws://my-localhost.example.test:17210"]) {
      expect(() => readGatewayConfig({ ...BASE_ENV,
        KASPA_X402_ALLOW_INSECURE_LOOPBACK: "true",
        KASPA_X402_PNN_ENDPOINTS: endpoint,
      })).toThrow();
    }
    expect(readGatewayConfig({ ...BASE_ENV,
      KASPA_X402_ALLOW_INSECURE_LOOPBACK: "true",
      KASPA_X402_PNN_ENDPOINTS: "ws://127.0.0.1:17210",
    }).pnnEndpoints).toEqual(["ws://127.0.0.1:17210/"]);
  });

  it("rejects credential-bearing and fragmented PNN endpoints", () => {
    for (const endpoint of [
      "wss://user:secret@pnn.example.test/wrpc/json",
      "wss://pnn.example.test/wrpc/json#secret",
    ]) {
      expect(() =>
        readGatewayConfig({
          ...BASE_ENV,
          KASPA_X402_CHAIN_BROADCAST_MODE: "pnn",
          KASPA_X402_PNN_ENDPOINTS: endpoint,
        }),
      ).toThrow("must not contain credentials or fragments");
    }
  });

  it("rejects credentials in HTTP service URLs", () => {
    expect(() =>
      readGatewayConfig({
        ...BASE_ENV,
        KASPA_X402_PNN_ENDPOINTS: "wss://user:secret@pnn.example.test",
      }),
    ).toThrow("Kaspa pnn endpoint must not contain credentials");
  });
});
