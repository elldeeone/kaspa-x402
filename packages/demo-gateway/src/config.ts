import {
  KaspaX402Error,
  type ExactProfile,
  type NetworkId,
  type SompiString,
} from "@kaspa-x402/core";
import { createRelayPnnRpcFactory } from "./pnn-relay.js";
import { trustedNodeUrl, type KaspaPnnClient, type PnnChainTrustMode } from "@kaspa-x402/adapters";
import demoGatewayPackage from "../package.json";

/** Expected SDK release version pinned by this gateway workspace. */
export const GATEWAY_RELEASE_VERSION: string =
  demoGatewayPackage.dependencies["@kaspa-x402/core"];

/** Reference gateway policy, not a universal Kaspa consensus dust constant. */
export const MIN_REFERENCE_ONCHAIN_OUTPUT_SOMPI = 10_000_000n;

type WidenStringBindings<T> = {
  [Key in keyof T]: T[Key] extends string ? string : T[Key];
};

type GeneratedGatewayEnv = WidenStringBindings<Env>;

/** Generated Wrangler bindings, widened for test/operator overrides plus secrets. */
export type GatewayEnv = Partial<Omit<GeneratedGatewayEnv, "GATEWAY_STATE">> &
  Pick<GeneratedGatewayEnv, "GATEWAY_STATE"> & {
    KASPA_X402_PNN_RPC_ORIGIN?: string;
    KASPA_X402_PNN_RPC_TOKEN?: string;
    KASPA_X402_ADMIN_TOKEN?: string;
    KASPA_X402_HASH_CHAIN_PROXY_TOKEN?: string;
    KASPA_X402_ADMISSION_HMAC_KEY?: string;
    KASPA_X402_PER_CALLER_CONCURRENCY?: string;
    KASPA_X402_ALLOW_INSECURE_LOOPBACK?: string;
    KASPA_X402_BOUNDED_PNN_WEBSOCKET_FACTORY?: (endpoint: string, maxBytes: number) => WebSocket;
    KASPA_X402_CHAIN_TRUST_MODE?: string;
    KASPA_X402_PNN_VERIFICATION_AUTHORITIES?: string;
    KASPA_X402_CHAIN_REQUIRED_AUTHORITIES?: string;
    KASPA_X402_HASH_CHAIN_POOL_SIZE?: string;
  };

export interface GatewayConfig {
  enabled: boolean;
  network: NetworkId;
  payTo: string;
  serverPublicKey: string;
  exactAmount: SompiString;
  exactProfile: ExactProfile;
  batchAmount: SompiString;
  minDepositSompi: SompiString;
  claimReserveSompi: SompiString;
  refundTimeoutDaaDelta: SompiString;
  minimumRefundLeadDaa: SompiString;
  maxTimeoutSeconds: number;
  claimFeeSompi: SompiString;
  rateLimitPerMinute: number;
  globalConcurrency: number;
  perCallerConcurrency: number;
  admissionHmacKey?: string;
  corsOrigin: string;
  siteBaseUrl: string;
  releaseVersion: string;
  gatewayBaseUrl: string;
  adminToken?: string;
  hostedExactSettlementEnabled: boolean;
  chainBroadcastMode: "pnn";
  pnnEndpoints: string[];
  chainTrustMode: PnnChainTrustMode;
  verificationAuthorities: { trustDomain: string; endpoints: string[] }[];
  requiredAuthorities: number;
  allowInsecureLoopback: boolean;
  pnnTimeoutMs: number;
  pnnAttempts: number;
  boundedPnnRpcFactory?: NonNullable<ConstructorParameters<typeof KaspaPnnClient>[0]["rpcFactory"]>;
  boundedPnnWebSocketFactory?: (endpoint: string, maxBytes: number) => WebSocket;
  hashChainOrigin?: string;
  hashChainProxyToken?: string;
  hashChainEnabled: boolean;
  hashChainPoolSize: number;
}

export function readGatewayConfig(env: GatewayEnv): GatewayConfig {
  const boundedPnnWebSocketFactory = env.KASPA_X402_BOUNDED_PNN_WEBSOCKET_FACTORY;
  if (boundedPnnWebSocketFactory &&
      (boundedPnnWebSocketFactory as unknown as Record<symbol, unknown>)[
        Symbol.for("kaspa-x402:bounded-pnn-websocket:v1")] !== true)
    throw new Error("hosted PNN transport lacks bounded authority");
  const enabled = bool(
    env.KASPA_X402_GATEWAY_ENABLED ?? "false",
    "KASPA_X402_GATEWAY_ENABLED",
  );
  const admissionHmacKey = env.KASPA_X402_ADMISSION_HMAC_KEY?.trim();
  if (enabled && (!admissionHmacKey ||
      new TextEncoder().encode(admissionHmacKey).byteLength < 32))
    throw new Error("KASPA_X402_ADMISSION_HMAC_KEY must contain at least 32 secret bytes when the gateway is enabled");
  const network = env.KASPA_X402_NETWORK ?? "kaspa:testnet-10";
  if (network !== "kaspa:testnet-10") {
    throw new KaspaX402Error(
      "invalid_kaspa_x402_network",
      "hosted gateway only supports kaspa:testnet-10",
    );
  }
  const payTo = required(env.KASPA_X402_PAY_TO, "KASPA_X402_PAY_TO");
  if (!payTo.startsWith("kaspatest:"))
    throw new KaspaX402Error(
      "invalid_kaspa_x402_network",
      "payTo must be a testnet address",
    );
  const serverPublicKey = required(
    env.KASPA_X402_SERVER_PUBLIC_KEY,
    "KASPA_X402_SERVER_PUBLIC_KEY",
  ).toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(serverPublicKey))
    throw new KaspaX402Error(
      "invalid_kaspa_public_key",
      "server public key must be x-only hex",
    );
  const exactAmount = sompi(
    env.KASPA_X402_EXACT_AMOUNT ?? "20000000",
    "KASPA_X402_EXACT_AMOUNT",
  );
  const batchAmount = sompi(
    env.KASPA_X402_BATCH_AMOUNT ?? "500",
    "KASPA_X402_BATCH_AMOUNT",
  );
  const minDepositSompi = sompi(
    env.KASPA_X402_MIN_DEPOSIT_SOMPI ?? "20000000",
    "KASPA_X402_MIN_DEPOSIT_SOMPI",
  );
  const claimReserveSompi = sompi(
    env.KASPA_X402_CLAIM_RESERVE_SOMPI ?? "10000000",
    "KASPA_X402_CLAIM_RESERVE_SOMPI",
  );
  assertStandardOutputAmount(exactAmount, "KASPA_X402_EXACT_AMOUNT");
  assertStandardOutputAmount(minDepositSompi, "KASPA_X402_MIN_DEPOSIT_SOMPI");
  assertStandardOutputAmount(
    claimReserveSompi,
    "KASPA_X402_CLAIM_RESERVE_SOMPI",
  );
  if (
    BigInt(minDepositSompi) <
    BigInt(batchAmount) + BigInt(claimReserveSompi)
  ) {
    throw new Error(
      "KASPA_X402_MIN_DEPOSIT_SOMPI must cover KASPA_X402_BATCH_AMOUNT plus KASPA_X402_CLAIM_RESERVE_SOMPI",
    );
  }
  const chainBroadcastMode = broadcastMode(
    env.KASPA_X402_CHAIN_BROADCAST_MODE ?? "pnn",
  );
  const allowInsecureLoopback = bool(env.KASPA_X402_ALLOW_INSECURE_LOOPBACK ?? "false",
    "KASPA_X402_ALLOW_INSECURE_LOOPBACK");
  const endpoints = pnnEndpoints(env.KASPA_X402_PNN_ENDPOINTS ?? "", allowInsecureLoopback);
  const hashChainEnabled = bool(env.KASPA_X402_HASH_CHAIN_ENABLED ?? "false", "KASPA_X402_HASH_CHAIN_ENABLED");
  const mode = env.KASPA_X402_CHAIN_TRUST_MODE;
  if ((enabled || hashChainEnabled) && !mode) throw new Error("KASPA_X402_CHAIN_TRUST_MODE is required");
  if (mode !== undefined && mode !== "trusted-single-source" && mode !== "independent-corroboration")
    throw new Error("KASPA_X402_CHAIN_TRUST_MODE is invalid");
  const chainTrustMode = mode ?? "trusted-single-source";
  const verificationAuthorities = chainTrustMode === "independent-corroboration"
    ? parseVerificationAuthorities(env.KASPA_X402_PNN_VERIFICATION_AUTHORITIES, allowInsecureLoopback)
    : [];
  const requiredAuthorities = chainTrustMode === "independent-corroboration"
    ? uint(env.KASPA_X402_CHAIN_REQUIRED_AUTHORITIES ?? "", "KASPA_X402_CHAIN_REQUIRED_AUTHORITIES", 2, 8)
    : 1;
  if (chainTrustMode === "independent-corroboration" && verificationAuthorities.length < requiredAuthorities)
    throw new Error("independent chain-evidence authorities are insufficient");
  if (chainBroadcastMode === "pnn" && endpoints.length === 0) {
    throw new Error(
      "KASPA_X402_PNN_ENDPOINTS is required when KASPA_X402_CHAIN_BROADCAST_MODE=pnn",
    );
  }
  const refundTimeoutDaaDelta = sompi(
    env.KASPA_X402_REFUND_TIMEOUT_DAA_DELTA ?? "36000",
    "KASPA_X402_REFUND_TIMEOUT_DAA_DELTA",
  );
  const minimumRefundLeadDaa = sompi(
    env.KASPA_X402_MINIMUM_REFUND_LEAD_DAA ?? "1000",
    "KASPA_X402_MINIMUM_REFUND_LEAD_DAA",
  );
  if (BigInt(refundTimeoutDaaDelta) <= BigInt(minimumRefundLeadDaa)) {
    throw new Error(
      "KASPA_X402_REFUND_TIMEOUT_DAA_DELTA must exceed KASPA_X402_MINIMUM_REFUND_LEAD_DAA",
    );
  }
  return {
    hashChainEnabled,
    hashChainPoolSize: uint(env.KASPA_X402_HASH_CHAIN_POOL_SIZE ?? "1", "KASPA_X402_HASH_CHAIN_POOL_SIZE", 1, 16),
    ...(env.KASPA_X402_HASH_CHAIN_ORIGIN?.trim() ? {
      hashChainOrigin: hashChainOrigin(env.KASPA_X402_HASH_CHAIN_ORIGIN),
      hashChainProxyToken: env.KASPA_X402_HASH_CHAIN_PROXY_TOKEN?.trim(),
    } : {}),
    enabled,
    network,
    payTo,
    serverPublicKey,
    exactAmount,
    exactProfile: exactProfile(
      env.KASPA_X402_EXACT_PROFILE ?? "standard-native",
    ),
    batchAmount,
    minDepositSompi,
    claimReserveSompi,
    refundTimeoutDaaDelta,
    minimumRefundLeadDaa,
    maxTimeoutSeconds: uint(
      env.KASPA_X402_MAX_TIMEOUT_SECONDS ?? "60",
      "KASPA_X402_MAX_TIMEOUT_SECONDS",
      1,
      600,
    ),
    claimFeeSompi: sompi(
      env.KASPA_X402_CLAIM_FEE_SOMPI ?? "10000",
      "KASPA_X402_CLAIM_FEE_SOMPI",
    ),
    rateLimitPerMinute: uint(
      env.KASPA_X402_RATE_LIMIT_PER_MINUTE ?? "60",
      "KASPA_X402_RATE_LIMIT_PER_MINUTE",
      1,
      600,
    ),
    globalConcurrency: uint(
      env.KASPA_X402_GLOBAL_CONCURRENCY ?? "64",
      "KASPA_X402_GLOBAL_CONCURRENCY",
      1,
      256,
    ),
    perCallerConcurrency: uint(
      env.KASPA_X402_PER_CALLER_CONCURRENCY ?? "8",
      "KASPA_X402_PER_CALLER_CONCURRENCY",
      1,
      256,
    ),
    ...(admissionHmacKey
      ? { admissionHmacKey }
      : {}),
    corsOrigin: env.KASPA_X402_CORS_ORIGIN ?? "https://kaspa-x402.org",
    siteBaseUrl: baseUrl(
      env.KASPA_X402_SITE_BASE_URL ?? "https://kaspa-x402.org",
      "KASPA_X402_SITE_BASE_URL",
    ),
    releaseVersion: releaseVersion(
      env.KASPA_X402_RELEASE_VERSION ?? GATEWAY_RELEASE_VERSION,
    ),
    gatewayBaseUrl: baseUrl(
      env.KASPA_X402_GATEWAY_BASE_URL ?? "https://demo.kaspa-x402.org",
      "KASPA_X402_GATEWAY_BASE_URL",
    ),
    hostedExactSettlementEnabled: bool(
      env.KASPA_X402_HOSTED_EXACT_SETTLEMENT_ENABLED ?? "false",
      "KASPA_X402_HOSTED_EXACT_SETTLEMENT_ENABLED",
    ),
    chainBroadcastMode,
    ...(env.KASPA_X402_PNN_RPC_ORIGIN?.trim() ? { boundedPnnRpcFactory: createRelayPnnRpcFactory(
      env.KASPA_X402_PNN_RPC_ORIGIN.trim(), env.KASPA_X402_PNN_RPC_TOKEN?.trim() ?? "", allowInsecureLoopback) } : {}),
    ...(boundedPnnWebSocketFactory ? { boundedPnnWebSocketFactory } : {}),
    pnnEndpoints: endpoints,
    chainTrustMode,
    verificationAuthorities,
    requiredAuthorities,
    allowInsecureLoopback,
    pnnTimeoutMs: uint(
      env.KASPA_X402_PNN_TIMEOUT_MS ?? "15000",
      "KASPA_X402_PNN_TIMEOUT_MS",
      1000,
      60000,
    ),
    pnnAttempts: uint(
      env.KASPA_X402_PNN_ATTEMPTS ?? "2",
      "KASPA_X402_PNN_ATTEMPTS",
      1,
      5,
    ),
    ...(env.KASPA_X402_ADMIN_TOKEN?.trim()
      ? { adminToken: env.KASPA_X402_ADMIN_TOKEN.trim() }
      : {}),
  };
}

function hashChainOrigin(value: string): string {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) {
    throw new Error("KASPA_X402_HASH_CHAIN_ORIGIN must be an HTTPS origin");
  }
  return url.origin;
}

function releaseVersion(value: string): string {
  const normalized = value.trim();
  if (normalized !== GATEWAY_RELEASE_VERSION) {
    throw new Error(
      `KASPA_X402_RELEASE_VERSION must be ${GATEWAY_RELEASE_VERSION}`,
    );
  }
  return normalized;
}

function exactProfile(value: string): ExactProfile {
  const normalized = value.trim().toLowerCase();
  if (normalized === "standard-native" || normalized === "additive")
    return normalized;
  throw new Error(
    "KASPA_X402_EXACT_PROFILE must be standard-native or additive",
  );
}

function required(value: string | undefined, name: string): string {
  if (!value?.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function sompi(value: string, name: string): SompiString {
  const text = value.trim();
  if (!/^(?:0|[1-9][0-9]*)$/.test(text))
    throw new Error(`${name} must be a canonical uint64 string`);
  const bigint = BigInt(text);
  if (bigint > 18_446_744_073_709_551_615n)
    throw new Error(`${name} exceeds uint64`);
  return text;
}

function assertStandardOutputAmount(value: SompiString, name: string): void {
  if (BigInt(value) < MIN_REFERENCE_ONCHAIN_OUTPUT_SOMPI) {
    throw new Error(
      `${name} is below reference on-chain output policy ${MIN_REFERENCE_ONCHAIN_OUTPUT_SOMPI}`,
    );
  }
}

function bool(value: string, name: string): boolean {
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return true;
  if (normalized === "false" || normalized === "0") return false;
  throw new Error(`${name} must be true or false`);
}

function broadcastMode(value: string): "pnn" {
  const normalized = value.trim().toLowerCase();
  if (normalized === "pnn") return normalized;
  throw new Error("KASPA_X402_CHAIN_BROADCAST_MODE must be pnn");
}

function pnnEndpoints(value: string, allowInsecureLoopback: boolean): string[] {
  const entries = value
    .split(",")
    .map((entry) => entry.trim())
    .filter(Boolean);
  if (entries.length > 8) {
    throw new Error("KASPA_X402_PNN_ENDPOINTS accepts at most 8 entries");
  }
  return entries.map((entry) => {
    if (entry.length > 2_048) {
      throw new Error("KASPA_X402_PNN_ENDPOINTS entries are too long");
    }
    return trustedNodeUrl(entry, "pnn", allowInsecureLoopback).href;
  });
}

function parseVerificationAuthorities(value: string | undefined, allowInsecureLoopback: boolean) {
  let input: unknown;
  try { input = JSON.parse(value ?? ""); }
  catch { throw new Error("KASPA_X402_PNN_VERIFICATION_AUTHORITIES must be JSON"); }
  if (!Array.isArray(input) || input.length < 2 || input.length > 8)
    throw new Error("independent chain-evidence authorities must include at least two trust domains");
  const domains = new Set<string>();
  const urls = new Set<string>();
  return input.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("invalid chain-evidence authority");
    const authority = item as Record<string, unknown>;
    if (typeof authority.trustDomain !== "string" || !/^[a-z0-9_-]{1,64}$/.test(authority.trustDomain) ||
      domains.has(authority.trustDomain) || !Array.isArray(authority.endpoints) ||
      authority.endpoints.length < 1 || authority.endpoints.some((endpoint) => typeof endpoint !== "string")) {
      throw new Error("invalid chain-evidence authority");
    }
    domains.add(authority.trustDomain);
    const endpoints = pnnEndpoints(authority.endpoints.join(","), allowInsecureLoopback);
    for (const endpoint of endpoints) {
      if (urls.has(endpoint)) throw new Error("verification authorities share an endpoint");
      urls.add(endpoint);
    }
    return { trustDomain: authority.trustDomain, endpoints };
  });
}

function baseUrl(value: string, name: string): string {
  const text = value.trim();
  const parsed = new URL(text);
  if (parsed.username || parsed.password) {
    throw new Error(`${name} must not contain credentials`);
  }
  if (
    parsed.protocol !== "https:" &&
    parsed.hostname !== "127.0.0.1" &&
    parsed.hostname !== "localhost"
  ) {
    throw new Error(`${name} must be an https URL`);
  }
  parsed.hash = "";
  parsed.search = "";
  return parsed.toString().replace(/\/$/, "");
}

function uint(value: string, name: string, min: number, max: number): number {
  if (!/^(?:0|[1-9][0-9]*)$/.test(value))
    throw new Error(`${name} must be an integer`);
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < min || number > max)
    throw new Error(`${name} is outside range ${min}-${max}`);
  return number;
}
