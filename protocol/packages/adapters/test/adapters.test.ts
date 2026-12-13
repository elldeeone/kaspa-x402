import { PnnChainEvidence } from "../src/pnn-chain-evidence.js";
import { MemoryEvidenceStore } from "./memory-evidence-store.js";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { schnorr } from "@noble/curves/secp256k1.js";
import { blake2b } from "@noble/hashes/blake2.js";
import {
  buildKip10AdditiveBorrowSignatureScript,
  buildKip10AdditiveRedeemScript,
  calculateKaspaStorageMass,
  ESCROW_V5_LAUNCH_IDENTITY,
  payToScriptHashScript,
  serializedScriptPublicKey,
  transactionV1CovenantId,
  transactionV1Id,
  type TxV1ReferenceTransaction,
} from "@kaspa-x402/covenant";
import {
  KaspaPnnClient,
  CorroboratedKaspaPnnClient,
  selectPnnChainEvidenceClient,
  KaspaRestClient,
  NativeAddressCodec,
  NativeVoucherVerifier,
  VerifiedExactHeadReconciler,
  VerifiedExactSettlementReconciler,
  VerifiedExactTransactionVerifier,
  VerifiedKaspaChainProvider,
  ScriptAddressBook,
} from "../src/index.js";
import {
  addressForScriptPublicKey,
  encodeScriptAddress,
  scriptPublicKeyForAddress,
} from "../src/kaspa-native.js";
import type {
  ExactHeadRecord,
  ExactSettlementAttemptRecord,
  ServerChannelRecord,
} from "@kaspa-x402/server";
import {
  createCovenantLineageState,
  exactRequestAuthorizationDigest,
  type AcceptedTransactionEvidence,
} from "@kaspa-x402/core";

function acceptedEvidence(
  transactionId: string,
  confirmationCount = 30,
): AcceptedTransactionEvidence {
  return {
    status: "accepted",
    transactionId,
    acceptingBlockHash: "ed".repeat(32),
    acceptingBlockBlueScore: "971",
    confirmationCount,
    checkpoint: {
      blockHash: "ee".repeat(32),
      blueScore: "1000",
      daaScore: "1000",
    },
  };
}

const REST_CHECKPOINT_HASH = "ee".repeat(32);
const REST_ACCEPTING_HASH = "ed".repeat(32);

function restCheckpointResponse(url: string): Response | undefined {
  if (url === "https://api.example.test/info/blockdag") {
    return Response.json({
      networkName: "kaspa-testnet-10",
      virtualDaaScore: "1000",
      sink: REST_CHECKPOINT_HASH,
    });
  }
  if (
    url ===
    `https://api.example.test/blocks/${REST_CHECKPOINT_HASH}?includeTransactions=false`
  ) {
    return Response.json({
      header: { blueScore: "1000", daaScore: "1000" },
      verboseData: { hash: REST_CHECKPOINT_HASH, isChainBlock: true },
    });
  }
  if (
    url ===
    `https://api.example.test/blocks/${REST_ACCEPTING_HASH}?includeTransactions=false`
  ) {
    return Response.json({
      header: { blueScore: "971", daaScore: "971" },
      verboseData: { hash: REST_ACCEPTING_HASH, isChainBlock: true },
    });
  }
  return undefined;
}

function pnnObservedBroadcast(transactionId: string) {
  return {
    transactionId,
    finality: "accepted",
    evidence: {
      status: "unknown",
      transactionId,
      reason:
        "PNN UTXO observation lacks an accepting-block checkpoint; reconcile through selected-chain V2",
    },
  } as const;
}

const originalFetch = globalThis.fetch;

function restFetch(fetcher: typeof fetch): typeof fetch {
  return async function (this: unknown, input, init) {
    const response = await fetcher.call(this, input, init);
    if (!response.url)
      Object.defineProperty(response, "url", { value: input.toString() });
    return response;
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.restoreAllMocks();
  vi.resetModules();
});

describe("KaspaRestClient", () => {
  it("rejects remote cleartext and pins every REST request to the configured origin", async () => {
    expect(() => new KaspaRestClient("http://remote.example.test")).toThrow();
    expect(() => new KaspaRestClient("https://user:pass@api.example.test")).toThrow();
    expect(() => new KaspaRestClient("https://api.example.test/#fragment")).toThrow();
    expect(() => new KaspaRestClient("http://127.0.0.1:17210")).toThrow();
    expect(() => new KaspaRestClient("http://localhost:17210", {
      allowInsecureLoopback: true,
    })).toThrow();
    expect(() => new KaspaRestClient("http://127.0.0.1:17210", {
      allowInsecureLoopback: true,
    })).not.toThrow();
    expect(() => new KaspaPnnClient({ endpoints: ["ws://remote.example.test"] })).toThrow();
    expect(() => new KaspaPnnClient({ endpoints: ["ws://localhost:17210"],
      allowInsecureLoopback: true,
    })).toThrow();
    expect(() => new KaspaPnnClient({ endpoints: ["ws://127.0.0.1:17210"],
      allowInsecureLoopback: true,
    })).not.toThrow();
    const seen: RequestInit[] = [];
    const client = new KaspaRestClient("https://api.example.test", {
      fetch: (async (_url: string, init?: RequestInit) => {
        seen.push(init ?? {});
        return new Response("", { status: 307,
          headers: { location: "http://169.254.169.254/latest/meta-data" } });
      }) as typeof fetch,
    });
    await expect(client.health()).rejects.toThrow();
    expect(seen).toHaveLength(1);
    expect(seen[0]?.redirect).toBe("error");
  });

  it("rejects a fetch adapter that returns another effective REST URL", async () => {
    const client = new KaspaRestClient("https://api.example.test", {
      fetch: (async () => Object.defineProperty(Response.json({ networkName: "kaspa-testnet-10" }),
        "url", { value: "https://other.example.test/info/blockdag" })) as typeof fetch,
    });
    await expect(client.health()).rejects.toThrow(/origin|URL|redirect/i);
  });

  it.each(["", "https://api.example.test/other", "https://api.example.test/info/blockdag?changed=1"])(
    "rejects an empty or changed effective REST URL: %s", async (effectiveUrl) => {
      const client = new KaspaRestClient("https://api.example.test", {
        fetch: (async () => Object.defineProperty(Response.json({ networkName: "kaspa-testnet-10" }),
          "url", { value: effectiveUrl })) as typeof fetch,
      });
      await expect(client.health()).rejects.toThrow(/URL|redirect/i);
    },
  );

  it.each([301, 302, 303, 307, 308])(
    "rejects REST %i redirects for evidence GET and transaction POST", async (status) => {
      const requests: Array<{ url: string; init?: RequestInit }> = [];
      const fetchMock = (async (url: string, init?: RequestInit) => {
        requests.push({ url, init });
        return new Response(null, { status,
          headers: { location: "http://169.254.169.254/latest/meta-data/" } });
      }) as typeof fetch;
      const client = new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) });
      await expect(client.health()).rejects.toThrow("redirect");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.init?.redirect).toBe("error");
      requests.length = 0;
      await expect(client.submitTransaction(exactTransactionFixture().artifact)).rejects.toThrow("redirect");
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe("https://api.example.test/transactions");
      expect(requests[0]?.init?.method).toBe("POST");
      expect(requests[0]?.init?.redirect).toBe("error");
    },
  );
  it("calls the default Worker fetch through globalThis", async () => {
    const { KaspaRestClient } = await import("../src/index.js");
    const calls: unknown[] = [];
    globalThis.fetch = restFetch(vi.fn(function (
      this: unknown,
      input: Parameters<typeof fetch>[0],
    ) {
      calls.push(this);
      expect(input.toString()).toBe("https://api.example.test/info/blockdag");
      return Promise.resolve(
        new Response(
          JSON.stringify({
            networkName: "kaspa-testnet-10",
            virtualDaaScore: "123",
          }),
          { headers: { "content-type": "application/json" } },
        ),
      );
    }) as typeof fetch);

    const health = await new KaspaRestClient(
      "https://api.example.test",
    ).health();

    expect(health.virtualDaaScore).toBe("123");
    expect(calls).toEqual([globalThis]);
  });

  it("bounds REST response bytes and address UTXO entries", async () => {
    const oversized = new KaspaRestClient("https://api.example.test", {
      maxResponseBytes: 32,
      fetch: restFetch(vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              networkName: "kaspa-testnet-10",
              virtualDaaScore: "123",
            }),
          ),
      ) as typeof fetch),
    });
    await expect(oversized.health()).rejects.toThrow("exceeds 32 bytes");

    const entry = {
      outpoint: { transactionId: "aa".repeat(32), index: 0 },
      utxoEntry: {
        amount: "1000",
        scriptPublicKey: { scriptPublicKey: "20" + "bb".repeat(32) },
      },
    };
    const tooMany = new KaspaRestClient("https://api.example.test", {
      maxUtxosPerAddress: 1,
      fetch: restFetch(vi.fn(async () => Response.json([entry, entry])) as typeof fetch),
    });
    await expect(tooMany.getUtxosForAddress("kaspatest:qtest")).rejects.toThrow(
      "exceeds 1 entries",
    );
  });
});

describe("VerifiedKaspaChainProvider", () => {
  const address =
    "kaspatest:qzlws9lm7uyt0tftzffshnyeu2zcqk4kf7hw5ghk6v0zh093vnkljcy2fl0fh";
  const scriptPublicKey =
    "000020bee817fbf708b7ad2b12530bcc99e285805ab64faeea22f6d31e2bbcb164edf9ac";
  const txid = "aa".repeat(32);
  const authorizingTxid = "ab".repeat(32);
  const addressUtxosPath = `https://api.example.test/addresses/${encodeURIComponent(address)}/utxos`;

  it("reads one persisted current outpoint and enriches its covenant id", async () => {
    const covenantId = transactionV1CovenantId(
      { txid: authorizingTxid, index: 1 },
      [
        {
          index: 0,
          output: {
            amount: "1000",
            scriptPublicKey,
            covenant: null,
          },
        },
      ],
    );
    const requests: string[] = [];
    const fetchMock = vi.fn((input: Parameters<typeof fetch>[0]) => {
      const url = input.toString();
      requests.push(url);
      const checkpoint = restCheckpointResponse(url);
      if (checkpoint) return Promise.resolve(checkpoint);
      if (url.includes(`/transactions/${txid}`)) {
        return Promise.resolve(
          Response.json({
            transaction_id: txid,
            version: 1,
            is_accepted: true,
            accepting_block_hash: "ed".repeat(32),
            accepting_block_blue_score: "971",
            inputs: [
              {
                previous_outpoint_hash: authorizingTxid,
                previous_outpoint_index: "1",
                covenant_id: null,
              },
            ],
            outputs: [
              {
                index: 0,
                amount: "1000",
                script_public_key: scriptPublicKey.slice(4),
                covenant_authorizing_input: 0,
                covenant_id: covenantId,
              },
            ],
          }),
        );
      }
      expect(url).toBe(addressUtxosPath);
      return Promise.resolve(
        new Response(
          JSON.stringify([
            {
              outpoint: { transactionId: txid, index: 0 },
              utxoEntry: {
                amount: "1000",
                scriptPublicKey: { scriptPublicKey },
              },
            },
          ]),
          { headers: { "content-type": "application/json" } },
        ),
      );
    }) as typeof fetch;
    const book = new ScriptAddressBook();
    book.recordOutpoint({ txid, index: 0 }, scriptPublicKey, address);

    const utxo = await new VerifiedKaspaChainProvider(
      new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      book,
      "100",
    ).getUtxo({ txid, index: 0 }, "kaspa:testnet-10");

    expect(utxo).toEqual({
      outpoint: { txid, index: 0 },
      amount: "1000",
      scriptPublicKey,
      finality: "accepted",
      covenantId,
      acceptance: acceptedEvidence(txid, 1),
    });
    expect(requests).toContain(addressUtxosPath);
    expect(requests).toContainEqual(
      expect.stringContaining(`/transactions/${txid}`),
    );
    expect(requests).toContain(
      `https://api.example.test/blocks/${REST_ACCEPTING_HASH}?includeTransactions=false`,
    );
    expect(requests.filter((url) => url.endsWith("/info/blockdag"))).toHaveLength(2);
  });

  it("retries a REST UTXO observation when its checkpoint changes", async () => {
    const sinks = [
      "a1".repeat(32),
      "a2".repeat(32),
      "a3".repeat(32),
      "a3".repeat(32),
    ];
    let checkpointCalls = 0;
    let utxoCalls = 0;
    const fetchMock = vi.fn((input: Parameters<typeof fetch>[0]) => {
      const url = input.toString();
      if (url.endsWith("/info/blockdag")) {
        const sink = sinks[checkpointCalls++]!;
        return Promise.resolve(
          Response.json({
            networkName: "kaspa-testnet-10",
            virtualDaaScore: "1000",
            sink,
          }),
        );
      }
      if (url.includes(`/blocks/${REST_ACCEPTING_HASH}?`)) {
        return Promise.resolve(
          Response.json({
            header: { blueScore: "971", daaScore: "971" },
            verboseData: {
              hash: REST_ACCEPTING_HASH,
              isChainBlock: true,
            },
          }),
        );
      }
      if (url.includes("/blocks/")) {
        const hash = new URL(url).pathname.split("/").at(-1)!;
        return Promise.resolve(
          Response.json({
            header: { blueScore: "1000", daaScore: "1000" },
            verboseData: { hash, isChainBlock: true },
          }),
        );
      }
      if (url.includes(`/transactions/${txid}`)) {
        return Promise.resolve(
          Response.json({
            transaction_id: txid,
            is_accepted: true,
            accepting_block_hash: REST_ACCEPTING_HASH,
            accepting_block_blue_score: "971",
            outputs: [
              {
                index: 0,
                amount: "1000",
                script_public_key: scriptPublicKey.slice(4),
              },
            ],
          }),
        );
      }
      expect(url).toBe(addressUtxosPath);
      utxoCalls += 1;
      return Promise.resolve(
        Response.json([
          {
            outpoint: { transactionId: txid, index: 0 },
            utxoEntry: {
              amount: "1000",
              scriptPublicKey: { scriptPublicKey },
            },
          },
        ]),
      );
    }) as typeof fetch;
    const book = new ScriptAddressBook();
    book.recordOutpoint({ txid, index: 0 }, scriptPublicKey, address);

    const utxo = await new VerifiedKaspaChainProvider(
      new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      book,
      "100",
    ).getUtxo({ txid, index: 0 }, "kaspa:testnet-10");

    expect(utxo?.acceptance).toMatchObject({
      confirmationCount: 1,
      checkpoint: { blockHash: sinks.at(-1) },
    });
    expect(checkpointCalls).toBe(4);
    expect(utxoCalls).toBe(2);
  });

  it("does not accept historical transaction outputs when the outpoint is no longer unspent", async () => {
    const requests: string[] = [];
    const fetchMock = vi.fn((input: Parameters<typeof fetch>[0]) => {
      const url = input.toString();
      requests.push(url);
      const checkpoint = restCheckpointResponse(url);
      if (checkpoint) return Promise.resolve(checkpoint);
      if (url.includes("/transactions/")) {
        return Promise.resolve(
          Response.json({
            transaction_id: txid,
            is_accepted: true,
            outputs: [
              {
                index: 0,
                amount: "1000",
                script_public_key: scriptPublicKey.slice(4),
              },
            ],
          }),
        );
      }
      expect(url).toBe(addressUtxosPath);
      return Promise.resolve(
        new Response(JSON.stringify([]), {
          headers: { "content-type": "application/json" },
        }),
      );
    }) as typeof fetch;
    const book = new ScriptAddressBook();
    book.recordOutpoint({ txid, index: 0 }, scriptPublicKey, address);

    const utxo = await new VerifiedKaspaChainProvider(
      new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      book,
      "100",
    ).getUtxo({ txid, index: 0 }, "kaspa:testnet-10");

    expect(utxo).toBeNull();
    expect(requests.filter((url) => url === addressUtxosPath)).toHaveLength(1);
    expect(requests.filter((url) => url.includes(`/transactions/${txid}`))).toHaveLength(1);
    expect(requests.filter((url) => url.endsWith("/info/blockdag"))).toHaveLength(2);
  });

  it("resolves an unpersisted funding outpoint from its exact output script without scanning addresses", async () => {
    const covenantId = transactionV1CovenantId(
      { txid: authorizingTxid, index: 1 },
      [
        {
          index: 0,
          output: {
            amount: "1000",
            scriptPublicKey,
            covenant: null,
          },
        },
      ],
    );
    const requests: string[] = [];
    const fetchMock = vi.fn((input: Parameters<typeof fetch>[0]) => {
      const url = input.toString();
      requests.push(url);
      const checkpoint = restCheckpointResponse(url);
      if (checkpoint) return Promise.resolve(checkpoint);
      if (url.includes(`/transactions/${txid}`)) {
        return Promise.resolve(
          Response.json({
            transaction_id: txid,
            version: 1,
            is_accepted: true,
            accepting_block_hash: "ed".repeat(32),
            accepting_block_blue_score: "971",
            inputs: [
              {
                previous_outpoint_hash: authorizingTxid,
                previous_outpoint_index: "1",
                covenant_id: null,
              },
            ],
            outputs: [
              {
                index: 0,
                amount: "1000",
                script_public_key: scriptPublicKey.slice(4),
                covenant_authorizing_input: 0,
                covenant_id: covenantId,
              },
            ],
          }),
        );
      }
      expect(url).toBe(addressUtxosPath);
      return Promise.resolve(
        Response.json([
          {
            outpoint: { transactionId: txid, index: 0 },
            utxoEntry: {
              amount: "1000",
              scriptPublicKey: { scriptPublicKey },
            },
          },
        ]),
      );
    }) as typeof fetch;
    const book = new ScriptAddressBook();
    book.record(scriptPublicKey, address);
    book.record("0000aa", "kaspatest:qother");

    const utxo = await new VerifiedKaspaChainProvider(
      new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      book,
      "100",
    ).getUtxo({ txid, index: 0 }, "kaspa:testnet-10");

    expect(utxo?.covenantId).toBe(covenantId);
    expect(requests[0]).toContain(`/transactions/${txid}`);
    expect(requests).toContain(addressUtxosPath);
  });

  it("recomputes trusted singleton covenant genesis evidence", async () => {
    const covenantId = transactionV1CovenantId(
      { txid: authorizingTxid, index: 1 },
      [
        {
          index: 0,
          output: { amount: "1000", scriptPublicKey, covenant: null },
        },
      ],
    );
    const fetchMock = vi.fn((input: Parameters<typeof fetch>[0]) => {
      expect(input.toString()).toContain(`/transactions/${txid}`);
      return Promise.resolve(
        Response.json({
          transaction_id: txid,
          version: 1,
          is_accepted: true,
          inputs: [
            {
              previous_outpoint_hash: authorizingTxid,
              previous_outpoint_index: 1,
              covenant_id: null,
            },
          ],
          outputs: [
            {
              index: 0,
              amount: "1000",
              script_public_key: scriptPublicKey.slice(4),
              covenant_authorizing_input: 0,
              covenant_id: covenantId,
            },
          ],
        }),
      );
    }) as typeof fetch;
    const provider = new VerifiedKaspaChainProvider(
      new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      new ScriptAddressBook(),
      "100",
    );

    await expect(
      provider.verifyCovenantGenesis({
        utxo: {
          outpoint: { txid, index: 0 },
          covenantId,
          amount: "1000",
          scriptPublicKey,
          finality: "accepted",
          acceptance: acceptedEvidence(txid),
        },
        payment: {} as never,
      }),
    ).resolves.toEqual({
      covenantId,
      authorizingInput: { txid: authorizingTxid, index: 1 },
      genesisOutpoint: { txid, index: 0 },
      genesisScriptPublicKey: scriptPublicKey,
      genesisAmount: "1000",
      totalOutputCount: 1,
      authorizedOutputCount: 1,
      acceptance: acceptedEvidence(txid),
    });
  });

  it("uses full PNN transaction data for singleton genesis and rejects a removed receipt", async () => {
    const covenantId = transactionV1CovenantId({ txid: authorizingTxid, index: 1 }, [
      { index: 0, output: { amount: "1000", scriptPublicKey, covenant: null } },
    ]);
    const evidence = acceptedEvidence(txid);
    const pnn = new KaspaPnnClient({ endpoints: ["wss://pnn.example.test/wrpc/json"] });
    vi.spyOn(pnn, "snapshotHashChainUtxos").mockResolvedValue({ checkpoint: evidence.checkpoint!, utxos: [{
      outpoint: { txid, index: 0 }, amount: "1000", scriptPublicKey, covenantId, blockDaaScore: "900",
    }] });
    const find = vi.spyOn(pnn, "findAcceptedTransaction").mockResolvedValue({ evidence, raw: {
      version: 1, lockTime: "0", inputs: [{ previousOutpoint: { transactionId: authorizingTxid, index: 1 } }],
      outputs: [{ value: "1000", scriptPublicKey: { version: 0, script: scriptPublicKey.slice(4) },
        covenant: { authorizingInput: 0, covenantId } }],
    } });
    const confirm = vi.spyOn(pnn, "confirmAcceptedTransaction").mockResolvedValue(evidence);
    const book = new ScriptAddressBook();
    book.recordOutpoint({ txid, index: 0 }, scriptPublicKey, address);
    const store = new MemoryEvidenceStore();
    const selected = selectPnnChainEvidenceClient({ mode: "trusted-single-source", verification: pnn });
    const provider = () => new VerifiedKaspaChainProvider(new PnnChainEvidence(selected, book, store), book, "100");
    const utxo = await provider().getUtxo({ txid, index: 0 }, "kaspa:testnet-10");
    expect(utxo?.covenantId).toBe(covenantId);
    expect(find).toHaveBeenCalledWith(txid, { originDaaScore: "900" }, undefined);
    const genesis = await provider().verifyCovenantGenesis({ utxo: utxo!, payment: {} as never });
    expect(genesis?.authorizingInput).toEqual({ txid: authorizingTxid, index: 1 });
    expect(genesis?.totalOutputCount).toBe(1);
    confirm.mockRejectedValueOnce(new Error("accepting block removed"));
    await expect(provider().getUtxo({ txid, index: 0 }, "kaspa:testnet-10")).rejects.toThrow("accepting block removed");
  });

  it("rejects covenant genesis with an extra unauthorized output", async () => {
    const covenantId = transactionV1CovenantId(
      { txid: authorizingTxid, index: 1 },
      [
        {
          index: 0,
          output: { amount: "1000", scriptPublicKey, covenant: null },
        },
      ],
    );
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        Response.json({
          transaction_id: txid,
          version: 1,
          is_accepted: true,
          inputs: [
            {
              previous_outpoint_hash: authorizingTxid,
              previous_outpoint_index: 1,
              covenant_id: null,
            },
          ],
          outputs: [
            {
              index: 0,
              amount: "1000",
              script_public_key: scriptPublicKey.slice(4),
              covenant_authorizing_input: 0,
              covenant_id: covenantId,
            },
            {
              index: 1,
              amount: "1",
              script_public_key: "51",
              covenant_id: null,
            },
          ],
        }),
      ),
    ) as typeof fetch;
    const provider = new VerifiedKaspaChainProvider(
      new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      new ScriptAddressBook(),
      "100",
    );

    await expect(
      provider.verifyCovenantGenesis({
        utxo: {
          outpoint: { txid, index: 0 },
          covenantId,
          amount: "1000",
          scriptPublicKey,
          finality: "accepted",
          acceptance: acceptedEvidence(txid),
        },
        payment: {} as never,
      }),
    ).resolves.toBeNull();
  });

  it("returns structured proof for one accepted top-up successor", async () => {
    const covenantId = "bc".repeat(32);
    const previousOutpoint = { txid: "bd".repeat(32), index: 0 };
    const nextOutpoint = { txid: "be".repeat(32), index: 0 };
    const previous = batchChannel({
      covenantId,
      activeOutpoint: previousOutpoint,
      activeScriptPublicKey: scriptPublicKey,
      fundingAmount: "1000",
    });
    const next = batchChannel({
      covenantId,
      activeOutpoint: nextOutpoint,
      activeScriptPublicKey: scriptPublicKey,
      fundingAmount: "2000",
    });
    const fetchMock = vi.fn(() =>
      Promise.resolve(
        Response.json({
          transaction_id: nextOutpoint.txid,
          version: 1,
          is_accepted: true,
          inputs: [
            {
              previous_outpoint_hash: previousOutpoint.txid,
              previous_outpoint_index: previousOutpoint.index,
              covenant_id: covenantId,
            },
            {
              previous_outpoint_hash: "bf".repeat(32),
              previous_outpoint_index: 1,
              covenant_id: null,
            },
          ],
          outputs: [
            {
              index: 0,
              amount: "2000",
              script_public_key: scriptPublicKey.slice(4),
              covenant_authorizing_input: 0,
              covenant_id: covenantId,
            },
          ],
        }),
      ),
    ) as typeof fetch;
    const provider = new VerifiedKaspaChainProvider(
      new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      new ScriptAddressBook(),
      "100",
    );

    await expect(
      provider.verifyTopUp({
        previous,
        next,
        utxo: {
          outpoint: nextOutpoint,
          covenantId,
          amount: "2000",
          scriptPublicKey,
          finality: "accepted",
          acceptance: acceptedEvidence(nextOutpoint.txid),
        },
        payment: {} as never,
      }),
    ).resolves.toEqual({
      covenantId,
      spentOutpoint: previousOutpoint,
      successorOutpoint: nextOutpoint,
      successorScriptPublicKey: scriptPublicKey,
      successorAmount: "2000",
      authorizedSuccessorCount: 1,
      authorizingInput: 0,
      acceptance: acceptedEvidence(nextOutpoint.txid),
    });
  });

  it("submits exact transaction artifacts and waits for accepted transaction evidence", async () => {
    const exact = exactTransactionFixture();
    let lookupCount = 0;
    let submitted: unknown;
    const fetchMock = vi.fn(
      async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        const url = input.toString();
        const checkpoint = restCheckpointResponse(url);
        if (checkpoint) return checkpoint;
        if (
          url.startsWith(`https://api.example.test/transactions/${exact.txid}`)
        ) {
          lookupCount += 1;
          if (lookupCount === 1)
            return new Response(
              JSON.stringify({ detail: "Transaction not found" }),
              { status: 404 },
            );
          return Response.json(exact.restTransaction);
        }
        if (url === "https://api.example.test/transactions") {
          submitted = JSON.parse(String(init?.body));
          return Response.json({ transactionId: exact.txid });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    ) as typeof fetch;

    const result = await new VerifiedKaspaChainProvider(
      new KaspaRestClient("https://api.example.test", {
        fetch: restFetch(fetchMock),
        acceptancePollMs: 0,
        acceptanceTimeoutMs: 100,
      }),
      new ScriptAddressBook(),
      "100",
    ).sendTransaction(exact.artifact);

    expect(result).toEqual({
      transactionId: exact.txid,
      finality: "accepted",
      evidence: acceptedEvidence(exact.txid, 1),
    });
    const body = submitted as {
      transaction: { version: number; inputs: unknown[]; outputs: unknown[] };
      allowOrphan: boolean;
    };
    expect(body.allowOrphan).toBe(false);
    expect(body.transaction.version).toBe(1);
    expect(body.transaction.inputs[0]).toMatchObject({
      previousOutpoint: { transactionId: exact.headTxid, index: 0 },
      computeBudget: 10,
    });
    expect(body.transaction.outputs[0]).toMatchObject({
      amount: "120000000",
      scriptPublicKey: {
        version: 0,
        scriptPublicKey: exact.headScriptPublicKey.slice(4),
      },
    });
  });
});

describe("VerifiedExactHeadReconciler", () => {
  it("proves an unchanged current head from the address UTXO set", async () => {
    const exact = exactTransactionFixture();
    const head = exactHeadFixture(exact);
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(input.toString());
      if (url.pathname.endsWith("/utxos")) {
        return Response.json([
          {
            outpoint: { transactionId: exact.headTxid, index: 0 },
            utxoEntry: {
              amount: "100000000",
              scriptPublicKey: {
                scriptPublicKey: exact.headScriptPublicKey.slice(4),
              },
            },
          },
        ]);
      }
      throw new Error(`unexpected REST request ${url.pathname}`);
    }) as typeof fetch;

    await expect(
      new VerifiedExactHeadReconciler(
        new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      ).reconcileExactHead(head),
    ).resolves.toEqual({
      status: "current",
      outpoint: { txid: exact.headTxid, index: 0 },
      amount: "100000000",
      scriptPublicKey: exact.headScriptPublicKey,
      finality: "accepted",
    });
  });

  it("proves an ordered accepted successor lineage ending at the current UTXO", async () => {
    const exact = exactTransactionFixture();
    const head = exactHeadFixture(exact);
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(input.toString());
      if (url.pathname.endsWith("/utxos")) {
        return Response.json([
          {
            outpoint: { transactionId: exact.txid, index: 0 },
            utxoEntry: {
              amount: "120000000",
              scriptPublicKey: {
                scriptPublicKey: exact.headScriptPublicKey.slice(4),
              },
            },
          },
        ]);
      }
      if (url.pathname === `/transactions/${exact.txid}`)
        return Response.json(exact.restTransaction);
      throw new Error(`unexpected REST request ${url.pathname}`);
    }) as typeof fetch;

    await expect(
      new VerifiedExactHeadReconciler(
        new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      ).reconcileExactHead(head, [exact.txid]),
    ).resolves.toEqual({
      status: "advanced",
      steps: [
        {
          transactionId: exact.txid,
          spentOutpoint: { txid: exact.headTxid, index: 0 },
          successor: {
            outpoint: { txid: exact.txid, index: 0 },
            amount: "120000000",
            scriptPublicKey: exact.headScriptPublicKey,
          },
          finality: "accepted",
        },
      ],
    });
  });

  it("does not infer lineage from an attacker output sent to the same address", async () => {
    const exact = exactTransactionFixture();
    const head = exactHeadFixture(exact);
    const fetchMock = vi.fn(async (input: Parameters<typeof fetch>[0]) => {
      const url = new URL(input.toString());
      if (url.pathname.endsWith("/utxos")) return Response.json([]);
      if (url.pathname === `/transactions/${exact.txid}`) {
        return Response.json({
          ...exact.restTransaction,
          inputs: [
            {
              previous_outpoint_hash: "ff".repeat(32),
              previous_outpoint_index: 0,
            },
          ],
        });
      }
      throw new Error(`unexpected REST request ${url.pathname}`);
    }) as typeof fetch;

    await expect(
      new VerifiedExactHeadReconciler(
        new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      ).reconcileExactHead(head, [exact.txid]),
    ).resolves.toMatchObject({
      status: "unknown",
      reason:
        "candidate transaction does not prove the expected same-index successor",
    });
  });
});

describe("VerifiedExactSettlementReconciler", () => {
  it("accepts only the persisted additive artifact and returns its charged delta", async () => {
    const exact = exactTransactionFixture();
    const fetchMock = vi.fn(async () => Response.json(exact.restTransaction)) as typeof fetch;
    const attempt = exactSettlementAttemptFixture(exact);

    await expect(
      new VerifiedExactSettlementReconciler(
        new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      ).reconcileExactSettlement(attempt),
    ).resolves.toEqual({
      status: "accepted",
      transactionId: exact.txid,
      finality: "accepted",
      paymentOutput: {
        amount: "20000000",
        scriptPublicKey: exact.headScriptPublicKey,
      },
      continuation: attempt.head!.successor,
    });
  });

  it("keeps a missing transaction pending", async () => {
    const exact = exactTransactionFixture();
    const fetchMock = vi.fn(async () => new Response("missing", { status: 404 })) as typeof fetch;

    await expect(
      new VerifiedExactSettlementReconciler(
        new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      ).reconcileExactSettlement(exactSettlementAttemptFixture(exact)),
    ).resolves.toMatchObject({
      status: "unknown",
      transactionId: exact.txid,
    });
  });

  it("rejects accepted chain output evidence that differs from the signed artifact", async () => {
    const exact = exactTransactionFixture();
    const fetchMock = vi.fn(async () =>
      Response.json({
        ...exact.restTransaction,
        outputs: exact.restTransaction.outputs.map((output, index) =>
          index === 0 ? { ...output, amount: "120000001" } : output,
        ),
      }),
    ) as typeof fetch;

    await expect(
      new VerifiedExactSettlementReconciler(
        new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
      ).reconcileExactSettlement(exactSettlementAttemptFixture(exact)),
    ).rejects.toThrow(
      "accepted transaction output amount does not match exact artifact",
    );
  });
});

describe("KaspaPnnClient", () => {
  it("corroborates equal UTXOs at adjacent tips while rejecting real conflicts", async () => {
    const fundingTxid = "b2".repeat(32);
    const source = (tip: string, amount: string, daaScore: string) => new KaspaPnnClient({
      endpoints: [`wss://${tip.slice(0, 4)}.example.test`], attempts: 1,
      rpcFactory: mockPnnRpcFactory(() => ({
        async connect() {}, async disconnect() {},
        async getServerInfo() { return { networkId: "testnet-10", isSynced: true }; },
        async submitTransaction() { throw new Error("submission is separate"); },
        async getBlockDagInfo() { return { sink: tip }; },
        async getBlock() { return { block: {
          header: { blueScore: tip === "a1".repeat(32) ? "100" : "101", daaScore },
          verboseData: { hash: tip, isChainBlock: true },
        } }; },
        async getUtxosByAddresses() { return { entries: [{
          outpoint: { transactionId: fundingTxid, index: 0 },
          utxoEntry: { amount, scriptPublicKey: "000020" + "c3".repeat(32) + "ac" },
        }] }; },
      })),
    });
    const a = source("a1".repeat(32), "100", "100");
    const b = source("a2".repeat(32), "100", "101");
    const c = source("a3".repeat(32), "999", "101");
    const authorities = [
      { trustDomain: "operator-a", client: a },
      { trustDomain: "operator-b", client: b },
    ];
    await expect(new CorroboratedKaspaPnnClient(a, authorities, 2)
      .snapshotHashChainUtxos([])).resolves.toMatchObject({
        checkpoint: { daaScore: "101" }, utxos: [{ amount: "100" }],
      });
    await expect(new CorroboratedKaspaPnnClient(a, [
      ...authorities, { trustDomain: "operator-c", client: c },
    ], 2).snapshotHashChainUtxos([])).rejects.toThrow("independent chain evidence conflicts");
    await expect(new CorroboratedKaspaPnnClient(a, [
      { trustDomain: "operator-b", client: b }, { trustDomain: "operator-c", client: c },
    ], 2).snapshotHashChainUtxos([])).rejects.toThrow("independent chain evidence conflicts");
    await expect(new CorroboratedKaspaPnnClient(a, [
      { trustDomain: "operator-a", client: a },
      { trustDomain: "operator-stale", client: source("a4".repeat(32), "100", "1000") },
    ], 2).snapshotHashChainUtxos([])).rejects.toThrow("independent chain evidence conflicts");
  });

  it("corroborates accepted facts and lineage events despite tip-dependent depth", async () => {
    const transactionId = "a4".repeat(32);
    const acceptingBlockHash = "b5".repeat(32);
    const from = { blockHash: "c6".repeat(32), blueScore: "90", daaScore: "90" };
    const authority = (suffix: string, depth: number) => {
      const client = new KaspaPnnClient({ endpoints: [] });
      const checkpoint = { blockHash: suffix.repeat(32), blueScore: String(100 + depth), daaScore: "100" };
      const evidence = { status: "accepted" as const, transactionId, acceptingBlockHash,
        acceptingBlockBlueScore: "95", confirmationCount: depth, checkpoint };
      vi.spyOn(client, "findAcceptedTransaction").mockResolvedValue({ raw: { id: transactionId }, evidence });
      vi.spyOn(client, "findHashChainPayment").mockResolvedValue({ transaction: {
        transactionId, finality: "accepted", spentHead: { txid: "d7".repeat(32), index: 0 },
        successor: { amount: "120000000", scriptPublicKey: "000020" + "e8".repeat(32) + "ac",
          covenantId: "f9".repeat(32), authorizingInput: 0 },
      }, evidence });
      vi.spyOn(client, "confirmAcceptedTransaction").mockResolvedValue(evidence);
      vi.spyOn(client, "discoverCovenantLineage").mockResolvedValue({
        fromCheckpoint: from, checkpoint, continuity: "complete",
        removedChainBlockHashes: [], addedChainBlocks: [{ blockHash: acceptingBlockHash,
          genesisAcceptance: evidence, transitions: [] }],
      });
      return client;
    };
    const a = authority("a1", 5);
    const b = authority("a2", 6);
    const corroborated = new CorroboratedKaspaPnnClient(a, [
      { trustDomain: "operator-a", client: a }, { trustDomain: "operator-b", client: b },
    ], 2);
    await expect(corroborated.findAcceptedTransaction(transactionId)).resolves.toMatchObject({
      evidence: { transactionId, acceptingBlockHash },
    });
    await expect(corroborated.findHashChainPayment(transactionId, from)).resolves.toMatchObject({
      transaction: { transactionId }, evidence: { acceptingBlockHash },
    });
    await expect(corroborated.confirmAcceptedTransaction({ status: "accepted", transactionId,
      acceptingBlockHash, acceptingBlockBlueScore: "95", confirmationCount: 4, checkpoint: from }, 1))
      .resolves.toMatchObject({ transactionId, acceptingBlockHash });
    await expect(corroborated.discoverCovenantLineage({} as never)).resolves.toMatchObject({
      addedChainBlocks: [{ genesisAcceptance: { transactionId } }],
    });
  });

  it("requires distinct verification authorities and rejects a fabricated single-node UTXO view", async () => {
    const checkpointHash = "a1".repeat(32);
    const fundingTxid = "b2".repeat(32);
    const source = (amount: string, endpoints: string[]) => new KaspaPnnClient({
      endpoints, attempts: 1,
      rpcFactory: mockPnnRpcFactory(() => ({
        async connect() {}, async disconnect() {},
        async getServerInfo() { return { networkId: "testnet-10", isSynced: true }; },
        async submitTransaction() { throw new Error("submission is separate"); },
        async getBlockDagInfo() { return { sink: checkpointHash }; },
        async getBlock() { return { block: {
          header: { blueScore: "100", daaScore: "100" },
          verboseData: { hash: checkpointHash, isChainBlock: true },
        } }; },
        async getUtxosByAddresses() { return { entries: [{
          outpoint: { transactionId: fundingTxid, index: 0 },
          utxoEntry: { amount, scriptPublicKey: "000020" + "c3".repeat(32) + "ac" },
        }] }; },
      })),
    });
    const submission = source("100", ["wss://submit.example.test/?token=private"]);
    const a = source("100", ["wss://a.example.test", "wss://a-failover.example.test"]);
    const b = source("100", ["wss://b.example.test"]);
    expect(() => new CorroboratedKaspaPnnClient(submission,
      [{ trustDomain: "operator-a", client: a }], 2)).toThrow("authorities are invalid");
    const corroborated = new CorroboratedKaspaPnnClient(submission,
      [{ trustDomain: "operator-a", client: a }, { trustDomain: "operator-b", client: b }], 2);
    await expect(corroborated.snapshotHashChainUtxos([])).resolves.toMatchObject({
      checkpoint: { blockHash: checkpointHash }, utxos: [{ amount: "100" }],
    });
    const fabricated = new CorroboratedKaspaPnnClient(submission,
      [{ trustDomain: "operator-a", client: source("100", ["wss://a.example.test"]) },
        { trustDomain: "operator-b", client: source("999", ["wss://b.example.test"]) }], 2);
    await expect(fabricated.snapshotHashChainUtxos([])).rejects.toThrow("independent chain evidence conflicts");
  });
  it("waits for PNN disconnect before releasing an aborted request", async () => {
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let rejectRead!: (error: Error) => void;
    let closed = false;
    const rpcFactory = mockPnnRpcFactory(() => ({
      async connect() {},
      async disconnect() {
        await new Promise((resolve) => setTimeout(resolve, 20));
        closed = true;
        rejectRead(new Error("socket closed"));
      },
      getServerInfo() {
        entered();
        return new Promise((_, reject) => { rejectRead = reject; });
      },
      async submitTransaction() { throw new Error("unreachable"); },
      async getUtxosByAddresses() { throw new Error("unreachable"); },
    }));
    const pending = new KaspaPnnClient({ endpoints: ["wss://pnn.example.test"],
      rpcFactory, timeoutMs: 500 }).snapshotHashChainUtxos([], controller.signal);
    await started;
    controller.abort(new Error("lease expired"));
    await expect(pending).rejects.toThrow("lease expired");
    expect(closed).toBe(true);
  });

  it("holds caller admission when an approved PNN disconnect fails with a read in flight", async () => {
    // Failure modes: disconnect rejects while a read is active, the caller settles
    // before the read, or a second endpoint starts while the first is still active.
    const controller = new AbortController();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let finishRead!: () => void;
    const read = new Promise<void>((resolve) => { finishRead = resolve; });
    let readActive = false;
    let admissionReleased = false;
    let disconnects = 0;
    let fallbackStarted = false;
    const rpcFactory = mockPnnRpcFactory((endpoint) => {
      if (endpoint.includes("fallback")) fallbackStarted = true;
      return {
        async connect() {},
        async disconnect() { disconnects++; throw new Error("disconnect failed"); },
        async getServerInfo() {
          readActive = true;
          entered();
          try { await read; }
          finally { readActive = false; }
          throw new Error("read finished");
        },
        async submitTransaction() { throw new Error("unreachable"); },
        async getUtxosByAddresses() { throw new Error("unreachable"); },
      };
    });
    const pending = new KaspaPnnClient({
      endpoints: ["wss://pnn.example.test", "wss://fallback.example.test"],
      rpcFactory,
      timeoutMs: 500,
    }).snapshotHashChainUtxos([], controller.signal);
    void pending.finally(() => { admissionReleased = true; }).catch(() => undefined);
    try {
      await started;
      controller.abort(new Error("lease expired"));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(disconnects).toBe(1);
      expect(readActive).toBe(true);
      expect(admissionReleased).toBe(false);
      expect(fallbackStarted).toBe(false);
    } finally {
      finishRead();
    }
    await expect(pending).rejects.toThrow("disconnect failed");
    expect(readActive).toBe(false);
    expect(admissionReleased).toBe(true);
    expect(fallbackStarted).toBe(false);
  });

  it.each(["connect", "getServerInfo"] as const)(
    "holds caller admission after a timed-out %s when PNN disconnect fails", async (stage) => {
      // Failure modes: the timeout wrapper settles before the raw RPC call,
      // disconnect fails, or a fallback starts while the first call is active.
      let finishRaw!: () => void;
      const raw = new Promise<void>((resolve) => { finishRaw = resolve; });
      let rawActive = false;
      let admissionReleased = false;
      let disconnects = 0;
      let fallbackStarted = false;
      const rpcFactory = mockPnnRpcFactory((endpoint) => {
        if (endpoint.includes("fallback")) fallbackStarted = true;
        return {
          async connect() {
            if (stage !== "connect") return;
            rawActive = true;
            try { await raw; }
            finally { rawActive = false; }
          },
          async disconnect() { disconnects++; throw new Error("disconnect failed"); },
          async getServerInfo() {
            if (stage === "getServerInfo") {
              rawActive = true;
              try { await raw; }
              finally { rawActive = false; }
            }
            return { networkId: "testnet-10", isSynced: true };
          },
          async submitTransaction() { throw new Error("unreachable"); },
          async getUtxosByAddresses() { throw new Error("unreachable"); },
        };
      });
      const pending = new KaspaPnnClient({
        endpoints: ["wss://pnn.example.test", "wss://fallback.example.test"],
        rpcFactory,
        timeoutMs: 20,
      }).health();
      void pending.finally(() => { admissionReleased = true; }).catch(() => undefined);
      try {
        await vi.waitFor(() => expect(disconnects).toBe(1));
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(rawActive).toBe(true);
        expect(admissionReleased).toBe(false);
        expect(fallbackStarted).toBe(false);
      } finally {
        finishRaw();
      }
      await expect(pending).rejects.toThrow("disconnect failed");
      expect(rawActive).toBe(false);
      expect(admissionReleased).toBe(true);
      expect(fallbackStarted).toBe(false);
    },
  );

  it("promptly settles a timed-out PNN read after successful disconnect", async () => {
    let finishRaw!: () => void;
    const raw = new Promise<void>((resolve) => { finishRaw = resolve; });
    let rawActive = false;
    let admissionReleased = false;
    let disconnects = 0;
    const rpcFactory = mockPnnRpcFactory(() => ({
      async connect() {},
      async disconnect() { disconnects++; },
      async getServerInfo() {
        rawActive = true;
        try { await raw; }
        finally { rawActive = false; }
        return { networkId: "testnet-10", isSynced: true };
      },
      async submitTransaction() { throw new Error("unreachable"); },
      async getUtxosByAddresses() { throw new Error("unreachable"); },
    }));
    const pending = new KaspaPnnClient({
      endpoints: ["wss://pnn.example.test"], rpcFactory, timeoutMs: 20,
    }).health();
    void pending.finally(() => { admissionReleased = true; }).catch(() => undefined);
    try {
      await vi.waitFor(() => expect(disconnects).toBe(1));
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(rawActive).toBe(true);
      expect(admissionReleased).toBe(true);
    } finally {
      finishRaw();
    }
    await expect(pending).rejects.toThrow("timed out");
  });

  it.each(["snapshot", "payment", "confirmation", "lineage"] as const)(
    "stops %s PNN reads when the caller loses its lease", async (operation) => {
      const controller = new AbortController();
      let entered!: () => void;
      const started = new Promise<void>((resolve) => { entered = resolve; });
      let release!: () => void;
      const stalled = new Promise<void>((resolve) => { release = resolve; });
      let readsAfterAbort = 0;
      const rpcFactory = mockPnnRpcFactory(() => ({
        async connect() {},
        async disconnect() { release(); },
        async getServerInfo() {
          entered();
          await stalled;
          return { networkId: "testnet-10", isSynced: true };
        },
        async getBlockDagInfo() {
          if (controller.signal.aborted) readsAfterAbort++;
          throw new Error("checkpoint read should not start");
        },
        async getBlock() { throw new Error("unreachable"); },
        async getVirtualChainFromBlock() { throw new Error("unreachable"); },
        async getVirtualChainFromBlockV2() { throw new Error("unreachable"); },
        async submitTransaction() { throw new Error("unreachable"); },
        async getUtxosByAddresses() { throw new Error("unreachable"); },
      }));
      const pnn = new KaspaPnnClient({ endpoints: ["wss://pnn.example.test"],
        timeoutMs: 500, rpcFactory });
      const checkpoint = { blockHash: "ee".repeat(32), blueScore: "1000", daaScore: "1000" };
      const payment = pnn.findHashChainPayment.bind(pnn) as unknown as
        (id: string, from: typeof checkpoint, signal: AbortSignal) => Promise<unknown>;
      const pending = operation === "snapshot"
        ? pnn.snapshotHashChainUtxos([], controller.signal)
        : operation === "payment"
          ? payment("aa".repeat(32), checkpoint, controller.signal)
          : operation === "confirmation"
            ? pnn.confirmAcceptedTransaction(acceptedEvidence("aa".repeat(32)), 1, controller.signal)
            : pnn.discoverCovenantLineage({
                network: "kaspa:testnet-10",
                covenantId: batchChannel({}).covenantId,
                templateId: batchChannel({}).channelConfig.templateId,
                lineage: batchChannel({}).lineage,
                minConfirmationCount: 1,
                signal: controller.signal,
              });
      try {
        await started;
        controller.abort(new Error("lease expired"));
        await expect(pending).rejects.toThrow("lease expired");
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(readsAfterAbort).toBe(0);
      } finally { release(); }
    },
  );

  it.each(["connect", "getServerInfo"] as const)(
    "closes a PNN WebSocket when admission expires during %s",
    async (stage) => {
      // Failure modes: an abort waits for the connect/RPC timeout, the socket
      // remains open, or a retry starts against a second endpoint.
      const controller = new AbortController();
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => { markEntered = resolve; });
      let release!: () => void;
      const stalled = new Promise<void>((resolve) => { release = resolve; });
      let disconnects = 0;
      let endpoints = 0;
      const rpcFactory = mockPnnRpcFactory(() => {
        endpoints += 1;
        return {
          async connect() {
            if (stage === "connect") { markEntered(); await stalled; }
          },
          async disconnect() { disconnects += 1; release(); },
          async getServerInfo() {
            if (stage === "getServerInfo") { markEntered(); await stalled; }
            return { networkId: "testnet-10", isSynced: true };
          },
          async submitTransaction() { throw new Error("unreachable"); },
          async getUtxosByAddresses() { throw new Error("unreachable"); },
        };
      });
      const pending = new KaspaPnnClient({
        endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json",
          "wss://pnn-b.example.test/kaspa/testnet-10/wrpc/json"],
        timeoutMs: 1_000,
        rpcFactory,
      }).snapshotHashChainUtxos([], controller.signal)
        .then(() => "completed", (error: Error) => error.message);
      try {
        await entered;
        controller.abort(new Error("lease expired"));
        const outcome = await Promise.race([
          pending,
          new Promise<string>((resolve) => setTimeout(() => resolve("still running"), 30)),
        ]);
        expect(outcome).toBe("lease expired");
        expect(disconnects).toBe(1);
        expect(endpoints).toBe(1);
      } finally {
        release();
        await pending;
      }
    },
  );

  it("submits exact artifacts through PNN and waits for accepted payment evidence", async () => {
    const exact = exactTransactionFixture();
    const book = new ScriptAddressBook();
    book.record(exact.payToScriptPublicKey, exact.payTo);
    const submitted: unknown[] = [];
    const rpcFactory = mockPnnRpcFactory(() => ({
      async connect() {},
      async disconnect() {},
      async getServerInfo() {
        return {
          networkId: "testnet-10",
          isSynced: true,
          virtualDaaScore: "507000000",
        };
      },
      async submitTransaction(request) {
        submitted.push(request);
        return { transactionId: exact.txid };
      },
      async getUtxosByAddresses(addresses) {
        expect(addresses).toEqual([exact.payTo]);
        return { entries: [pnnPaymentUtxo(exact)] };
      },
    }));

    const result = await new KaspaPnnClient({
      endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
      timeoutMs: 50,
      attempts: 1,
      rpcFactory,
      sleep: async () => undefined,
    }).submitTransaction(exact.artifact, book);

    expect(result).toEqual(pnnObservedBroadcast(exact.txid));
    expect(submitted).toHaveLength(1);
    const request = submitted[0] as {
      allowOrphan: boolean;
      transaction: {
        version: number;
        inputs: unknown[];
        outputs: unknown[];
        storageMass: number;
      };
    };
    expect(request.allowOrphan).toBe(false);
    expect(request.transaction.version).toBe(1);
    expect(request.transaction.inputs[0]).toMatchObject({
      previousOutpoint: { transactionId: exact.headTxid, index: 0 },
      computeBudget: 10,
      signatureScript: buildKip10AdditiveBorrowSignatureScript(
        exact.headRedeemScript,
      ),
    });
    expect(request.transaction.outputs[0]).toMatchObject({
      value: 120000000,
      scriptPublicKey: exact.headScriptPublicKey,
    });
    expect(request.transaction.storageMass).toBe(0);
  });

  it("fails over to the next PNN endpoint", async () => {
    const exact = exactTransactionFixture();
    const book = new ScriptAddressBook();
    book.record(exact.payToScriptPublicKey, exact.payTo);
    const endpoints: string[] = [];
    const rpcFactory = mockPnnRpcFactory((endpoint) => {
      endpoints.push(endpoint);
      if (endpoint.includes("pnn-a")) {
        return {
          async connect() {
            throw new Error("first endpoint down");
          },
          async disconnect() {},
          async getServerInfo() {
            throw new Error("unreachable");
          },
          async submitTransaction() {
            throw new Error("unreachable");
          },
          async getUtxosByAddresses() {
            throw new Error("unreachable");
          },
        };
      }
      return {
        async connect() {},
        async disconnect() {},
        async getServerInfo() {
          return { networkId: "testnet-10", isSynced: true };
        },
        async submitTransaction() {
          return { transactionId: exact.txid };
        },
        async getUtxosByAddresses() {
          return { entries: [pnnPaymentUtxo(exact)] };
        },
      };
    });

    await expect(
      new KaspaPnnClient({
        endpoints: [
          "wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json",
          "wss://pnn-b.example.test/kaspa/testnet-10/wrpc/json",
        ],
        timeoutMs: 50,
        attempts: 1,
        rpcFactory,
        sleep: async () => undefined,
      }).submitTransaction(exact.artifact, book),
    ).resolves.toEqual(pnnObservedBroadcast(exact.txid));
    expect(endpoints).toEqual([
      "wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json",
      "wss://pnn-b.example.test/kaspa/testnet-10/wrpc/json",
    ]);
  });

  it("waits for evidence when PNN reports the transaction was already accepted", async () => {
    const exact = exactTransactionFixture();
    const book = new ScriptAddressBook();
    book.record(exact.payToScriptPublicKey, exact.payTo);
    const rpcFactory = mockPnnRpcFactory(() => ({
      async connect() {},
      async disconnect() {},
      async getServerInfo() {
        return { networkId: "testnet-10", isSynced: true };
      },
      async submitTransaction() {
        throw new Error("transaction already accepted");
      },
      async getUtxosByAddresses() {
        return { entries: [pnnPaymentUtxo(exact)] };
      },
    }));

    await expect(
      new KaspaPnnClient({
        endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
        timeoutMs: 50,
        attempts: 1,
        rpcFactory,
        sleep: async () => undefined,
      }).submitTransaction(exact.artifact, book),
    ).resolves.toEqual(pnnObservedBroadcast(exact.txid));
  });

  it.each([29, 30])("promotes REST acceptance only after PNN proves %i selected positions", async (selectedDepth) => {
    const transactionId = "d1".repeat(32);
    const acceptingBlockHash = "d2".repeat(32);
    const selectedParentHash = "d3".repeat(32);
    const checkpoint = {
      blockHash: "d4".repeat(32),
      blueScore: "1005",
      daaScore: "1005",
    };
    let selectedCalls = 0;
    const rpcFactory = mockPnnRpcFactory(() => ({
      async connect() {},
      async disconnect() {},
      async getServerInfo() {
        return { networkId: "testnet-10", isSynced: true };
      },
      async submitTransaction() {
        throw new Error("unused");
      },
      async getUtxosByAddresses() {
        throw new Error("unused");
      },
      async getBlockDagInfo() {
        return { sink: checkpoint.blockHash };
      },
      async getBlock({ hash }) {
        if (hash === acceptingBlockHash) {
          return {
            block: {
              header: { blueScore: "971", daaScore: "971" },
              verboseData: {
                hash: acceptingBlockHash,
                selectedParentHash,
                isChainBlock: true,
              },
            },
          };
        }
        expect(hash).toBe(checkpoint.blockHash);
        return {
          block: {
            header: {
              blueScore: checkpoint.blueScore,
              daaScore: checkpoint.daaScore,
            },
            verboseData: {
              hash: checkpoint.blockHash,
              isChainBlock: true,
            },
          },
        };
      },
      async getVirtualChainFromBlock(request) {
        expect(request.minConfirmationCount).toBe(0);
        expect(request.includeAcceptedTransactionIds).toBe(true);
        selectedCalls += 1;
        expect(request.startHash).toBe(selectedParentHash);
        const intermediate = Array.from({ length: selectedDepth - 2 }, (_, index) =>
          (index + 1).toString(16).padStart(64, "0"));
        return { removedChainBlockHashes: [],
          addedChainBlockHashes: [acceptingBlockHash, ...intermediate, checkpoint.blockHash],
          acceptedTransactionIds: [{ acceptingBlockHash, acceptedTransactionIds: [transactionId] }],
        };
      },
    }));
    const evidence: AcceptedTransactionEvidence = {
      status: "accepted",
      transactionId,
      acceptingBlockHash,
      acceptingBlockBlueScore: "971",
      confirmationCount: 1,
      checkpoint,
    };

    const confirmed = new KaspaPnnClient({
      endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
      timeoutMs: 50, rpcFactory,
    }).confirmAcceptedTransaction(evidence, 30);
    if (selectedDepth < 30) await expect(confirmed).rejects.toThrow("configured selected-chain depth");
    else await expect(confirmed).resolves.toEqual({ ...evidence, confirmationCount: 30, checkpoint });
  });

  it("discovers a confirmed covenant successor while the selected-chain tip advances", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(current);
    const update = await new KaspaPnnClient({
      endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
      timeoutMs: 50,
      rpcFactory: mockPnnRpcFactory(() => fixture.rpc),
    }).discoverCovenantLineage({
      network: "kaspa:testnet-10",
      covenantId: current.covenantId,
      templateId: current.channelConfig.templateId,
      lineage: current.lineage,
      minConfirmationCount: 30,
    });

    expect(update).toMatchObject({
      fromCheckpoint: current.lineage.checkpoint,
      checkpoint: fixture.checkpoint,
      continuity: "complete",
      removedChainBlockHashes: [],
      addedChainBlocks: [{
        blockHash: fixture.acceptingBlockHash,
        transitions: [{
          kind: "claim",
          transactionId: fixture.transactionId,
          consumedOutpoint: current.activeOutpoint,
          successor: {
            outpoint: { txid: fixture.transactionId, index: 0 },
            value: "900",
            claimedCumulativeAmount: "100",
          },
          acceptance: {
            confirmationCount: 30,
            checkpoint: fixture.checkpoint,
          },
        }],
      }],
    });
  });

  it("rejects a shallow covenant spend even when blue score jumps by more than 30", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(current, false, current.covenantId, undefined, undefined, 2);
    const requests: number[] = [];
    const rpc: MockPnnRpc = {
      ...fixture.rpc,
      async getVirtualChainFromBlockV2(request) {
        requests.push(request.minConfirmationCount);
        return fixture.rpc.getVirtualChainFromBlockV2!(request);
      },
    };
    await expect(new KaspaPnnClient({
      endpoints: ["wss://pnn.example.test/wrpc/json"],
      rpcFactory: mockPnnRpcFactory(() => rpc),
    }).discoverCovenantLineage({
      network: "kaspa:testnet-10", covenantId: current.covenantId,
      templateId: current.channelConfig.templateId, lineage: current.lineage,
      minConfirmationCount: 30,
    })).rejects.toThrow("required selected-chain depth");
    expect(requests).toContain(0); // Pinned Rusty Kaspa V2 filters by blue score; local ordered positions are authoritative.
  });

  it.each(["top-up", "refund"] as const)(
    "holds a shallow %s out of durable covenant state despite a large blue-score jump", async (kind) => {
      const current = batchChannel({});
      const fixture = pnnLineageFixture(current, false, current.covenantId,
        undefined, undefined, 29, kind);
      await expect(new KaspaPnnClient({
        endpoints: ["wss://pnn.example.test/wrpc/json"],
        rpcFactory: mockPnnRpcFactory(() => fixture.rpc),
      }).discoverCovenantLineage({ network: "kaspa:testnet-10", covenantId: current.covenantId,
        templateId: current.channelConfig.templateId, lineage: current.lineage,
        minConfirmationCount: 30 })).rejects.toThrow("required selected-chain depth");
      expect(current.lineage.currentHead?.value).toBe("1000");
    },
  );

  it("rejects a shallow genesis acceptance despite its large blue-score jump", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(current, false, current.covenantId,
      undefined, undefined, 29, "genesis");
    await expect(new KaspaPnnClient({
      endpoints: ["wss://pnn.example.test/wrpc/json"],
      rpcFactory: mockPnnRpcFactory(() => fixture.rpc),
    }).discoverCovenantLineage({ network: "kaspa:testnet-10", covenantId: current.covenantId,
      templateId: current.channelConfig.templateId, lineage: current.lineage,
      minConfirmationCount: 30 })).rejects.toThrow("required selected-chain depth");
  });

  it("reaccepts covenant genesis at exactly 30 measured selected positions after reorganization", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(current, false, current.covenantId,
      undefined, undefined, 30, "genesis");
    const rpc: MockPnnRpc = { ...fixture.rpc,
      async getVirtualChainFromBlockV2(request) {
        const response = await fixture.rpc.getVirtualChainFromBlockV2!(request) as Record<string, unknown>;
        return { ...response, removedChainBlockHashes: [
          current.lineage.manifest.genesis.acceptance.acceptingBlockHash,
        ] };
      },
    };
    const update = await new KaspaPnnClient({
      endpoints: ["wss://pnn.example.test/wrpc/json"],
      rpcFactory: mockPnnRpcFactory(() => rpc),
    }).discoverCovenantLineage({ network: "kaspa:testnet-10", covenantId: current.covenantId,
      templateId: current.channelConfig.templateId, lineage: current.lineage,
      minConfirmationCount: 30 });
    expect(update.addedChainBlocks[0]?.genesisAcceptance?.confirmationCount).toBe(30);
  });

  it.each(["top-up", "refund"] as const)(
    "records exactly 30 selected positions for a confirmed %s", async (kind) => {
      const current = batchChannel({});
      const fixture = pnnLineageFixture(current, false, current.covenantId,
        undefined, undefined, 30, kind);
      const update = await new KaspaPnnClient({
        endpoints: ["wss://pnn.example.test/wrpc/json"],
        rpcFactory: mockPnnRpcFactory(() => fixture.rpc),
      }).discoverCovenantLineage({ network: "kaspa:testnet-10", covenantId: current.covenantId,
        templateId: current.channelConfig.templateId, lineage: current.lineage,
        minConfirmationCount: 30 });
      expect(update.addedChainBlocks[0]?.transitions[0]).toMatchObject({
        kind, acceptance: { confirmationCount: 30 },
      });
    },
  );

  it("rejects branching covenant successors from selected-chain V2", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(current, true);
    await expect(
      new KaspaPnnClient({
        endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
        timeoutMs: 50,
        rpcFactory: mockPnnRpcFactory(() => fixture.rpc),
      }).discoverCovenantLineage({
        network: "kaspa:testnet-10",
        covenantId: current.covenantId,
        templateId: current.channelConfig.templateId,
        lineage: current.lineage,
        minConfirmationCount: 30,
      }),
    ).rejects.toThrow("ambiguous covenant successors");
  });

  it("holds an observed covenant transition until its selected-chain depth is sufficient", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(current);
    await expect(new KaspaPnnClient({
      endpoints: ["wss://pnn.example.test/wrpc/json"], rpcFactory: mockPnnRpcFactory(() => fixture.rpc),
    }).discoverCovenantLineage({ network: "kaspa:testnet-10", covenantId: current.covenantId,
      templateId: current.channelConfig.templateId, lineage: current.lineage, minConfirmationCount: 50,
    })).rejects.toThrow("required selected-chain depth");
  });

  it("rejects a durable-head spend carrying the wrong covenant identity", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(current, false, "f4".repeat(32));
    await expect(
      new KaspaPnnClient({
        endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
        timeoutMs: 50,
        rpcFactory: mockPnnRpcFactory(() => fixture.rpc),
      }).discoverCovenantLineage({
        network: "kaspa:testnet-10",
        covenantId: current.covenantId,
        templateId: current.channelConfig.templateId,
        lineage: current.lineage,
        minConfirmationCount: 30,
      }),
    ).rejects.toThrow("without the expected covenant identity");
  });

  it("rejects conflicting nested and flattened PNN covenant identities", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(
      current,
      false,
      current.covenantId,
      undefined,
      "f4".repeat(32),
    );
    await expect(
      new KaspaPnnClient({
        endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
        timeoutMs: 50,
        rpcFactory: mockPnnRpcFactory(() => fixture.rpc),
      }).discoverCovenantLineage({
        network: "kaspa:testnet-10",
        covenantId: current.covenantId,
        templateId: current.channelConfig.templateId,
        lineage: current.lineage,
        minConfirmationCount: 30,
      }),
    ).rejects.toThrow("conflicting identity aliases");
  });

  it("rejects selected-chain block data bound to a different header hash", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(
      current,
      false,
      current.covenantId,
      "f5".repeat(32),
    );
    await expect(
      new KaspaPnnClient({
        endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
        timeoutMs: 50,
        rpcFactory: mockPnnRpcFactory(() => fixture.rpc),
      }).discoverCovenantLineage({
        network: "kaspa:testnet-10",
        covenantId: current.covenantId,
        templateId: current.channelConfig.templateId,
        lineage: current.lineage,
        minConfirmationCount: 30,
      }),
    ).rejects.toThrow("header does not match its added-chain hash");
  });

  it("bounds cumulative PNN selected-chain data across pages", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(current);
    let page = 0;
    const rpc: MockPnnRpc = {
      ...fixture.rpc,
      async getVirtualChainFromBlockV2() {
        page += 1;
        const blockHash = page.toString(16).padStart(64, "0");
        return {
          ignoredPadding: "x".repeat(320 * 1024),
          removedChainBlockHashes: [],
          addedChainBlockHashes: [blockHash],
          chainBlockAcceptedTransactions: [
            {
              chainBlockHeader: {
                hash: blockHash,
                blueScore: "1071",
                daaScore: "1071",
              },
              acceptedTransactions: [],
            },
          ],
        };
      },
    };

    await expect(
      new KaspaPnnClient({
        endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
        timeoutMs: 50,
        rpcFactory: mockPnnRpcFactory(() => rpc),
      }).discoverCovenantLineage({
        network: "kaspa:testnet-10",
        covenantId: current.covenantId,
        templateId: current.channelConfig.templateId,
        lineage: current.lineage,
        minConfirmationCount: 30,
      }),
    ).rejects.toThrow("cumulative byte limit");
    expect(page).toBeGreaterThan(1);
  });

  it("stops selected-chain pagination after parent cancellation", async () => {
    const current = batchChannel({});
    const fixture = pnnLineageFixture(current);
    const controller = new AbortController();
    let release!: () => void;
    const firstPage = new Promise<void>((resolve) => { release = resolve; });
    let pages = 0;
    const rpc: MockPnnRpc = {
      ...fixture.rpc,
      async getVirtualChainFromBlockV2() {
        pages += 1;
        if (pages === 1) await firstPage;
        return {
          removedChainBlockHashes: [],
          addedChainBlockHashes: pages === 1 ? ["ab".repeat(32)] : [],
          chainBlockAcceptedTransactions: pages === 1 ? [{
            chainBlockHeader: { hash: "ab".repeat(32), blueScore: "1090", daaScore: "1090" },
            acceptedTransactions: [],
          }] : [],
        };
      },
    };
    const request = { network: "kaspa:testnet-10" as const,
      covenantId: current.covenantId,
      templateId: current.channelConfig.templateId,
      lineage: current.lineage, minConfirmationCount: 30,
      signal: controller.signal };
    const pending = new KaspaPnnClient({
      endpoints: ["wss://pnn.example.test"], timeoutMs: 100,
      rpcFactory: mockPnnRpcFactory(() => rpc),
    }).discoverCovenantLineage(request);
    await vi.waitFor(() => expect(pages).toBe(1));
    controller.abort(new Error("parent cancelled"));
    release();
    await expect(pending).rejects.toThrow();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pages).toBe(1);
  });

  it("rejects PNN endpoints on the wrong network", async () => {
    const rpcFactory = mockPnnRpcFactory(() => ({
      async connect() {},
      async disconnect() {},
      async getServerInfo() {
        return { networkId: "mainnet", isSynced: true };
      },
      async submitTransaction() {
        throw new Error("unreachable");
      },
      async getUtxosByAddresses() {
        throw new Error("unreachable");
      },
    }));

    await expect(
      new KaspaPnnClient({
        endpoints: ["wss://pnn-a.example.test/kaspa/testnet-10/wrpc/json"],
        timeoutMs: 50,
        attempts: 1,
        rpcFactory,
        sleep: async () => undefined,
      }).health(),
    ).rejects.toThrow("Kaspa PNN request failed");
  });

  it("bounds PNN UTXO responses and redacts endpoint paths from errors", async () => {
    const exact = exactTransactionFixture();
    const book = new ScriptAddressBook();
    book.record(exact.payToScriptPublicKey, exact.payTo);
    const rpcFactory = mockPnnRpcFactory(() => ({
      async connect() {},
      async disconnect() {},
      async getServerInfo() {
        return { networkId: "testnet-10", isSynced: true };
      },
      async submitTransaction() {
        return { transactionId: exact.txid };
      },
      async getUtxosByAddresses() {
        return { entries: Array.from({ length: 4_097 }, () => ({})) };
      },
    }));

    let message = "";
    try {
      await new KaspaPnnClient({
        endpoints: ["wss://pnn.example.test/private/path?token=secret"],
        timeoutMs: 5,
        attempts: 1,
        rpcFactory,
        sleep: async () => undefined,
      }).submitTransaction(exact.artifact, book);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("too many UTXO entries");
    expect(message).not.toContain("private/path");
    expect(message).not.toContain("token=secret");
  });
});

describe("VerifiedExactTransactionVerifier", () => {
  it("verifies the Rust-consensus standard-native vector from trusted UTXOs and Schnorr signatures", async () => {
    const vector = JSON.parse(
      await fs.promises.readFile(
        fileURLToPath(
          new URL(
            "../../../vectors/exact/consensus-profiles.json",
            import.meta.url,
          ).toString(),
        ),
        "utf8",
      ),
    ) as {
      expected: {
        standardNative: {
          amount: string;
          transactionId: string;
          transaction: {
            version: 0;
            inputs: Array<{
              previousOutpoint: { txid: string; index: number };
              signatureScript: string;
              sequence: string;
              sigOpCount: number;
              computeBudget: null;
              utxo: { amount: string; scriptPublicKey: string };
            }>;
            outputs: Array<{
              amount: string;
              scriptPublicKey: string;
              covenant: null;
            }>;
            lockTime: string;
            subnetworkId: string;
            gas: string;
            payload: string;
            storageMass: string;
          };
        };
      };
    };
    const standard = vector.expected.standardNative;
    const input = standard.transaction.inputs[0]!;
    const merchant = standard.transaction.outputs[0]!;
    const artifact = JSON.stringify({
      id: standard.transactionId,
      ...standard.transaction,
      inputs: standard.transaction.inputs.map(
        ({ computeBudget: _computeBudget, previousOutpoint, ...entry }) => ({
          ...entry,
          previousOutpoint: {
            transactionId: previousOutpoint.txid,
            index: previousOutpoint.index,
          },
        }),
      ),
      outputs: standard.transaction.outputs.map(({ amount, ...output }) => ({
        ...output,
        value: amount,
      })),
    });
    const safeArtifact = JSON.parse(artifact) as {
      id: string;
      version: number;
      inputs: Array<{
        previousOutpoint: { transactionId: string; index: number };
        signatureScript: string;
        sequence: string;
        sigOpCount: number;
      }>;
      outputs: Array<{ value: string; scriptPublicKey: string }>;
      lockTime: string;
      subnetworkId: string;
      gas: string;
      payload: string;
    };
    let candidateAccepted = false;
    let acceptedComputeBudget: number | null | "absent" = "absent";
    let acceptedPaymentCovenant: string | null = null;
    let inputUnspent = true;
    const fetchMock = vi.fn(async (request: Parameters<typeof fetch>[0]) => {
      const url = new URL(request.toString());
      if (url.pathname === `/transactions/${input.previousOutpoint.txid}`) {
        return Response.json({
          transaction_id: input.previousOutpoint.txid,
          is_accepted: true,
          outputs: [
            {
              index: input.previousOutpoint.index,
              amount: input.utxo.amount,
              script_public_key: input.utxo.scriptPublicKey.slice(4),
            },
          ],
        });
      }
      if (
        url.pathname.startsWith("/addresses/") &&
        url.pathname.endsWith("/utxos")
      ) {
        return Response.json(
          inputUnspent
            ? [
                {
                  outpoint: {
                    transactionId: input.previousOutpoint.txid,
                    index: input.previousOutpoint.index,
                  },
                  utxoEntry: {
                    amount: input.utxo.amount,
                    scriptPublicKey: {
                      scriptPublicKey: input.utxo.scriptPublicKey.slice(4),
                    },
                  },
                },
              ]
            : [],
        );
      }
      if (url.pathname === `/transactions/${standard.transactionId}`) {
        if (candidateAccepted) {
          return Response.json({
            transaction_id: safeArtifact.id,
            version: safeArtifact.version,
            lock_time: safeArtifact.lockTime,
            subnetwork_id: safeArtifact.subnetworkId,
            gas: safeArtifact.gas,
            payload: safeArtifact.payload,
            is_accepted: true,
            inputs: safeArtifact.inputs.map((entry) => ({
              previous_outpoint_hash: entry.previousOutpoint.transactionId,
              previous_outpoint_index: entry.previousOutpoint.index,
              signature_script: entry.signatureScript,
              sequence: entry.sequence,
              sig_op_count: entry.sigOpCount,
              ...(acceptedComputeBudget === "absent"
                ? {}
                : { compute_budget: acceptedComputeBudget }),
            })),
            outputs: safeArtifact.outputs.map((entry, index) => ({
              index,
              amount: entry.value,
              script_public_key: entry.scriptPublicKey.slice(4),
              ...(index === 0 && acceptedPaymentCovenant
                ? {
                    covenant_authorizing_input: 0,
                    covenant_id: acceptedPaymentCovenant,
                  }
                : {}),
            })),
          });
        }
        return new Response(
          JSON.stringify({ detail: "Transaction not found" }),
          { status: 404 },
        );
      }
      throw new Error(`unexpected REST request ${url.pathname}`);
    });
    const verifier = new VerifiedExactTransactionVerifier(
      new KaspaRestClient("https://api.example.test", {
        fetch: restFetch(fetchMock) as typeof fetch,
      }),
    );
    const payTo = addressForScriptPublicKey(
      merchant.scriptPublicKey,
      "kaspa:testnet-10",
    );
    const request = {
      network: "kaspa:testnet-10" as const,
      profile: "standard-native" as const,
      transaction: artifact,
      transactionEncoding: "kaspa-sdk-safe-json-v2.0.0" as const,
      paymentOutputIndex: 0,
      amount: standard.amount,
      payTo,
      payToScriptPublicKey: merchant.scriptPublicKey,
      requiredFinality: "accepted" as const,
      ...exactAuthorizationFields({
        profile: "standard-native",
        transactionId: standard.transactionId,
        paymentOutputIndex: 0,
        amount: standard.amount,
        payTo,
        payToScriptPublicKey: merchant.scriptPublicKey,
        inputIndex: 0,
      }),
    };

    await expect(verifier.verifyExactPayment(request)).resolves.toMatchObject({
      transactionId: standard.transactionId,
      paymentOutput: {
        amount: standard.amount,
        scriptPublicKey: merchant.scriptPublicKey,
        address: payTo,
      },
    });

    // The PNN adapter verifies this same canonical vector with the REST service unavailable.
    const pnn = new KaspaPnnClient({ endpoints: ["wss://pnn.example.test"] });
    const origin = { outpoint: { txid: input.previousOutpoint.txid, index: input.previousOutpoint.index },
      amount: input.utxo.amount, scriptPublicKey: input.utxo.scriptPublicKey, covenantId: null };
    const checkpoint = { blockHash: "ee".repeat(32), blueScore: "1000", daaScore: "1000" };
    const snapshotSpy = vi.spyOn(pnn, "snapshotHashChainUtxos").mockResolvedValue({ utxos: [origin], checkpoint });
    const receipt = acceptedEvidence(standard.transactionId);
    const findSpy = vi.spyOn(pnn, "findAcceptedTransaction").mockResolvedValue({
      raw: { ...safeArtifact,
        outputs: safeArtifact.outputs.map(output => ({ ...output, scriptPublicKey: { version: 0, script: output.scriptPublicKey.slice(4) } })),
      }, evidence: receipt,
    });
    const confirmSpy = vi.spyOn(pnn, "confirmAcceptedTransaction").mockResolvedValue(receipt);
    const durable = new MemoryEvidenceStore();
    const book = new ScriptAddressBook();
    const selected = selectPnnChainEvidenceClient({ mode: "trusted-single-source", verification: pnn });
    const nodeVerifier = new PnnChainEvidence(selected, book, durable);
    const firstVerification = await nodeVerifier.verifyExactPayment(request);
    expect(firstVerification.transactionId).toBe(standard.transactionId);
    expect(findSpy).not.toHaveBeenCalled();
    expect(await durable.loadPnnEvidence(standard.transactionId)).toBeUndefined();
    await durable.savePnnEvidence(firstVerification.evidenceReceipt);
    expect((await durable.loadPnnEvidence(standard.transactionId))?.origins).toEqual([origin]);

    let releaseLateRead!: () => void;
    const lateRead = new Promise<void>((resolve) => { releaseLateRead = resolve; });
    const lateStore = new MemoryEvidenceStore();
    const canceled = new AbortController();
    snapshotSpy.mockImplementationOnce(async () => {
      await lateRead;
      return { utxos: [origin], checkpoint };
    });
    const lateVerification = new PnnChainEvidence(selected, book, lateStore)
      .verifyExactPayment({ ...request, signal: canceled.signal });
    canceled.abort();
    releaseLateRead();
    await expect(lateVerification).rejects.toThrow();
    expect(await lateStore.loadPnnEvidence(standard.transactionId)).toBeUndefined();

    snapshotSpy.mockResolvedValue({ utxos: [{ ...origin, amount: String(BigInt(origin.amount) + 1n) }], checkpoint });
    await expect(new PnnChainEvidence(selected, book, durable).verifyExactPayment(request)).rejects.toThrow("does not match trusted chain state");
    snapshotSpy.mockResolvedValue({ utxos: [], checkpoint });
    await expect(nodeVerifier.getTransaction(standard.transactionId)).resolves.toMatchObject({ transaction_id: standard.transactionId });
    await expect(nodeVerifier.acceptedTransactionEvidence(standard.transactionId)).resolves.toEqual(receipt);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    await nodeVerifier.persistOwnedEvidence(standard.transactionId, firstVerification.evidenceReceipt);
    expect((await durable.loadPnnEvidence(standard.transactionId))?.evidence).toEqual(receipt);
    const restarted = new PnnChainEvidence(selected, book, durable);
    const resumedVerification = await restarted.verifyExactPayment(request);
    expect(resumedVerification).toMatchObject({ transactionId: standard.transactionId, finality: "accepted" });
    await restarted.persistOwnedEvidence(standard.transactionId, resumedVerification.evidenceReceipt);
    expect(findSpy).toHaveBeenCalledWith(standard.transactionId, { from: checkpoint, recoverRemovedCheckpoint: true }, undefined);
    expect((await durable.loadPnnEvidence(standard.transactionId))?.evidence).toEqual(receipt);
    confirmSpy.mockRejectedValue(new Error("accepting block left the selected chain"));
    await expect(restarted.verifyExactPayment(request)).rejects.toThrow("left the selected chain");
    confirmSpy.mockResolvedValue(receipt);
    findSpy.mockClear();
    await expect(new PnnChainEvidence(selected, book, new MemoryEvidenceStore()).verifyExactPayment(request))
      .rejects.toThrow("no accepted candidate output or durable receipt");
    expect(findSpy).not.toHaveBeenCalled();
    const saveSpy = vi.spyOn(durable, "savePnnEvidence");
    await expect(new PnnChainEvidence(selected, book, durable).verifyExactPayment({ ...request,
      authorization: { ...request.authorization, signature: "00".repeat(64) } })).rejects.toThrow();
    expect(saveSpy).not.toHaveBeenCalled();

    const sdkSafeArtifact = JSON.parse(artifact) as {
      inputs: Array<{ computeBudget?: number }>;
    };
    sdkSafeArtifact.inputs[0]!.computeBudget = 0;
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(sdkSafeArtifact),
      }),
    ).resolves.toMatchObject({ transactionId: standard.transactionId });

    sdkSafeArtifact.inputs[0]!.computeBudget = 1;
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(sdkSafeArtifact),
      }),
    ).rejects.toThrow("cannot carry a non-zero compute budget");

    const duplicateInput = JSON.parse(artifact) as {
      inputs: Array<Record<string, unknown>>;
    };
    duplicateInput.inputs.push(structuredClone(duplicateInput.inputs[0]!));
    const readsBeforeDuplicate = fetchMock.mock.calls.length;
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(duplicateInput),
      }),
    ).rejects.toThrow("duplicate input outpoint");
    expect(fetchMock).toHaveBeenCalledTimes(readsBeforeDuplicate);

    const excessiveInputs = JSON.parse(artifact) as {
      inputs: Array<{
        previousOutpoint: { transactionId: string; index: number };
      }>;
    };
    excessiveInputs.inputs = Array.from({ length: 17 }, (_, index) => ({
      ...structuredClone(excessiveInputs.inputs[0]!),
      previousOutpoint: {
        transactionId: index.toString(16).padStart(64, "0"),
        index,
      },
    }));
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(excessiveInputs),
      }),
    ).rejects.toThrow("too many inputs");
    expect(fetchMock).toHaveBeenCalledTimes(readsBeforeDuplicate);

    await expect(
      verifier.verifyExactPayment({
        ...request,
        requestHash: "94".repeat(32),
      }),
    ).rejects.toThrow("request authorization signature is invalid");
    await expect(
      verifier.verifyExactPayment({
        ...request,
        paymentRequirementsHash: "95".repeat(32),
      }),
    ).rejects.toThrow("request authorization signature is invalid");

    const readsBeforeInvalidSignature = fetchMock.mock.calls.length;
    const invalidSignature = JSON.parse(artifact) as {
      inputs: Array<{ signatureScript: string }>;
    };
    const invalidSignatureBytes = Uint8Array.from(
      Buffer.from(invalidSignature.inputs[0]!.signatureScript, "hex"),
    );
    invalidSignatureBytes[1] ^= 1;
    invalidSignature.inputs[0]!.signatureScript = Buffer.from(
      invalidSignatureBytes,
    ).toString("hex");
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(invalidSignature),
      }),
    ).rejects.toThrow("standard-native funding signature is invalid");
    expect(fetchMock).toHaveBeenCalledTimes(readsBeforeInvalidSignature);

    const forgedUtxo = JSON.parse(artifact) as {
      inputs: Array<{ utxo: { scriptPublicKey: string } }>;
    };
    forgedUtxo.inputs[0]!.utxo.scriptPublicKey = `${forgedUtxo.inputs[0]!.utxo.scriptPublicKey.slice(0, -2)}00`;
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(forgedUtxo),
      }),
    ).rejects.toThrow(
      "standard-native funding input must be a version-0 Schnorr P2PK script",
    );

    const wrongStorageMass = JSON.parse(artifact) as { storageMass: string };
    wrongStorageMass.storageMass = "0";
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(wrongStorageMass),
      }),
    ).rejects.toThrow(
      "standard-native transaction storage mass does not match contextual KIP-9 mass",
    );

    // A payer whose funds live in a covenant (an agent spending from a
    // budget-limited vault) can hand the merchant a coin that still carries
    // the covenant lineage. Such a coin pays the right script and the right
    // amount, but it is not free money: reject it before any chain read.
    const markedCoinReads = fetchMock.mock.calls.length;
    for (const version of [0, 1]) {
      const markedCoin = JSON.parse(artifact) as {
        version: number;
        outputs: Array<{
          covenant: { authorizingInput: number; covenantId: string } | null;
        }>;
      };
      markedCoin.version = version;
      markedCoin.outputs[0]!.covenant = {
        authorizingInput: 0,
        covenantId: "c0".repeat(32),
      };
      await expect(
        verifier.verifyExactPayment({
          ...request,
          transaction: JSON.stringify(markedCoin),
        }),
      ).rejects.toThrow("transaction output 0 covenant must be null");
    }
    expect(fetchMock).toHaveBeenCalledTimes(markedCoinReads);

    candidateAccepted = true;
    inputUnspent = false;
    await expect(verifier.verifyExactPayment(request)).resolves.toMatchObject({
      transactionId: standard.transactionId,
      finality: "accepted",
    });

    // Same coin, other door: the artifact hides the binding but the accepted
    // transaction reported for that id carries it.
    acceptedPaymentCovenant = "c0".repeat(32);
    await expect(verifier.verifyExactPayment(request)).rejects.toThrow(
      "accepted transaction output 0 carries a covenant binding",
    );
    acceptedPaymentCovenant = null;

    sdkSafeArtifact.inputs[0]!.computeBudget = 0;
    acceptedComputeBudget = "absent";
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(sdkSafeArtifact),
      }),
    ).resolves.toMatchObject({ transactionId: standard.transactionId });

    acceptedComputeBudget = null;
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(sdkSafeArtifact),
      }),
    ).resolves.toMatchObject({ transactionId: standard.transactionId });

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2100-01-01T00:00:00.000Z"));
    try {
      await expect(verifier.verifyExactPayment(request)).rejects.toThrow(
        "exact request authorization has expired",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("verifies the corrected additive vector as an exact head delta without a second merchant output", async () => {
    const vector = JSON.parse(
      await fs.promises.readFile(
        fileURLToPath(
          new URL(
            "../../../vectors/exact/consensus-profiles.json",
            import.meta.url,
          ).toString(),
        ),
        "utf8",
      ),
    ) as {
      expected: {
        additive: {
          amount: string;
          transactionId: string;
          transaction: {
            version: 1;
            inputs: Array<{
              previousOutpoint: { txid: string; index: number };
              signatureScript: string;
              sequence: string;
              computeBudget: number;
              utxo: { amount: string; scriptPublicKey: string };
            }>;
            outputs: Array<{
              amount: string;
              scriptPublicKey: string;
              covenant: null;
            }>;
            lockTime: string;
            subnetworkId: string;
            gas: string;
            payload: string;
            storageMass: string;
          };
        };
      };
    };
    const additive = vector.expected.additive;
    const artifactObject: AdditiveSafeArtifact = {
      id: additive.transactionId,
      ...additive.transaction,
      inputs: additive.transaction.inputs.map(
        ({ previousOutpoint, ...entry }) => ({
          ...entry,
          previousOutpoint: {
            transactionId: previousOutpoint.txid,
            index: previousOutpoint.index,
          },
          sigOpCount: 0,
        }),
      ),
      outputs: additive.transaction.outputs.map(({ amount, ...output }) => ({
        ...output,
        value: amount,
      })),
    };
    const artifact = JSON.stringify(artifactObject);
    let candidateAccepted = false;
    let includeAcceptedComputeBudget = true;
    const fetchMock = vi.fn(async (request: Parameters<typeof fetch>[0]) => {
      const url = new URL(request.toString());
      const input = additive.transaction.inputs.find(
        (candidate) =>
          url.pathname === `/transactions/${candidate.previousOutpoint.txid}`,
      );
      if (input) {
        return Response.json({
          transaction_id: input.previousOutpoint.txid,
          is_accepted: true,
          outputs: [
            {
              index: input.previousOutpoint.index,
              amount: input.utxo.amount,
              script_public_key: input.utxo.scriptPublicKey.slice(4),
            },
          ],
        });
      }
      if (
        candidateAccepted &&
        url.pathname === `/transactions/${additive.transactionId}`
      ) {
        return Response.json({
          transaction_id: artifactObject.id,
          version: artifactObject.version,
          lock_time: artifactObject.lockTime,
          subnetwork_id: artifactObject.subnetworkId,
          gas: artifactObject.gas,
          payload: artifactObject.payload,
          is_accepted: true,
          inputs: artifactObject.inputs.map((entry) => ({
            previous_outpoint_hash: entry.previousOutpoint.transactionId,
            previous_outpoint_index: entry.previousOutpoint.index,
            signature_script: entry.signatureScript,
            sequence: entry.sequence,
            sig_op_count: entry.sigOpCount,
            ...(includeAcceptedComputeBudget
              ? { compute_budget: entry.computeBudget }
              : {}),
          })),
          outputs: artifactObject.outputs.map((entry, index) => ({
            index,
            amount: entry.value,
            script_public_key: entry.scriptPublicKey.slice(4),
          })),
        });
      }
      if (url.pathname.startsWith("/transactions/")) {
        return new Response(
          JSON.stringify({ detail: "Transaction not found" }),
          { status: 404 },
        );
      }
      if (
        url.pathname.startsWith("/addresses/") &&
        url.pathname.endsWith("/utxos")
      ) {
        const address = decodeURIComponent(
          url.pathname.slice("/addresses/".length, -"/utxos".length),
        );
        const matched = additive.transaction.inputs.find(
          (candidate) =>
            addressForScriptPublicKey(
              candidate.utxo.scriptPublicKey,
              "kaspa:testnet-10",
            ) === address,
        );
        if (!matched) throw new Error(`unexpected UTXO address ${address}`);
        return Response.json([
          {
            outpoint: {
              transactionId: matched.previousOutpoint.txid,
              index: matched.previousOutpoint.index,
            },
            utxoEntry: {
              amount: matched.utxo.amount,
              scriptPublicKey: {
                scriptPublicKey: matched.utxo.scriptPublicKey.slice(4),
              },
            },
          },
        ]);
      }
      throw new Error(`unexpected REST request ${url.pathname}`);
    }) as typeof fetch;
    const verifier = new VerifiedExactTransactionVerifier(
      new KaspaRestClient("https://api.example.test", { fetch: restFetch(fetchMock) }),
    );
    const headInput = additive.transaction.inputs[0]!;
    const redeemScript = headInput.signatureScript.slice(4);
    const payTo = addressForScriptPublicKey(
      headInput.utxo.scriptPublicKey,
      "kaspa:testnet-10",
    );

    await expect(
      verifier.verifyExactPayment({
        network: "kaspa:testnet-10",
        profile: "additive",
        transaction: artifact,
        transactionEncoding: "kaspa-sdk-safe-json-v2.0.0",
        paymentOutputIndex: 0,
        amount: additive.amount,
        payTo,
        payToScriptPublicKey: headInput.utxo.scriptPublicKey,
        requiredFinality: "accepted",
        ...exactAuthorizationFields({
          profile: "additive",
          transactionId: additive.transactionId,
          paymentOutputIndex: 0,
          amount: additive.amount,
          payTo,
          payToScriptPublicKey: headInput.utxo.scriptPublicKey,
          challengeId: "91".repeat(32),
          inputIndex: 1,
        }),
        head: {
          headId: "90".repeat(32),
          headVersion: "0",
          templateId: "kaspa-x402-kip10-additive-v1",
          transactionEncoding: "kaspa-sdk-safe-json-v2.0.0",
          expectedHeadOutpoint: headInput.previousOutpoint,
          headAmount: headInput.utxo.amount,
          headScriptPublicKey: headInput.utxo.scriptPublicKey,
          headRedeemScript: redeemScript,
          additiveThresholdSompi: "10000000",
          paymentOutputIndex: 0,
          challengeId: "91".repeat(32),
          expiresAt: "2099-01-01T00:00:00.000Z",
        },
      }),
    ).resolves.toMatchObject({
      transactionId: additive.transactionId,
      paymentOutput: {
        amount: additive.amount,
        scriptPublicKey: headInput.utxo.scriptPublicKey,
        address: payTo,
      },
      continuation: {
        outpoint: { txid: additive.transactionId, index: 0 },
        amount: additive.transaction.outputs[0]!.amount,
        scriptPublicKey: headInput.utxo.scriptPublicKey,
      },
    });
    expect(
      additive.transaction.outputs.filter(
        (output) => output.scriptPublicKey === headInput.utxo.scriptPublicKey,
      ),
    ).toHaveLength(1);

    const request = {
      network: "kaspa:testnet-10",
      profile: "additive",
      transaction: artifact,
      transactionEncoding: "kaspa-sdk-safe-json-v2.0.0",
      paymentOutputIndex: 0,
      amount: additive.amount,
      payTo,
      payToScriptPublicKey: headInput.utxo.scriptPublicKey,
      requiredFinality: "accepted",
      ...exactAuthorizationFields({
        profile: "additive",
        transactionId: additive.transactionId,
        paymentOutputIndex: 0,
        amount: additive.amount,
        payTo,
        payToScriptPublicKey: headInput.utxo.scriptPublicKey,
        challengeId: "91".repeat(32),
        inputIndex: 1,
      }),
      head: {
        headId: "90".repeat(32),
        headVersion: "0",
        templateId: "kaspa-x402-kip10-additive-v1",
        transactionEncoding: "kaspa-sdk-safe-json-v2.0.0",
        expectedHeadOutpoint: headInput.previousOutpoint,
        headAmount: headInput.utxo.amount,
        headScriptPublicKey: headInput.utxo.scriptPublicKey,
        headRedeemScript: redeemScript,
        additiveThresholdSompi: "10000000",
        paymentOutputIndex: 0,
        challengeId: "91".repeat(32),
        expiresAt: "2099-01-01T00:00:00.000Z",
      },
    } as const;

    const excessiveDelta = structuredClone(artifactObject);
    excessiveDelta.outputs[0]!.value = (
      BigInt(excessiveDelta.outputs[0]!.value) + 1n
    ).toString();
    excessiveDelta.outputs[1]!.value = (
      BigInt(excessiveDelta.outputs[1]!.value) - 1n
    ).toString();
    refreshAdditiveArtifact(excessiveDelta);
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(excessiveDelta),
      }),
    ).rejects.toThrow("successor delta must equal the advertised amount");

    const duplicateMerchantBenefit = structuredClone(artifactObject);
    duplicateMerchantBenefit.outputs.push({
      value: "1",
      scriptPublicKey: headInput.utxo.scriptPublicKey,
      covenant: null,
    });
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(duplicateMerchantBenefit),
      }),
    ).rejects.toThrow("permits only the successor and optional payer change");

    const overbudget = structuredClone(artifactObject);
    overbudget.inputs[0]!.computeBudget = 1;
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(overbudget),
      }),
    ).rejects.toThrow("input 0 compute budget must be 0");

    const wrongMass = structuredClone(artifactObject);
    wrongMass.storageMass = (BigInt(wrongMass.storageMass) + 1n).toString();
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(wrongMass),
      }),
    ).rejects.toThrow("storage mass does not match contextual KIP-9 mass");

    const forgedUtxo = structuredClone(artifactObject);
    forgedUtxo.inputs[1]!.utxo.amount = (
      BigInt(forgedUtxo.inputs[1]!.utxo.amount) + 1n
    ).toString();
    refreshAdditiveArtifact(forgedUtxo);
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(forgedUtxo),
      }),
    ).rejects.toThrow("additive exact payer signature is invalid");

    const invalidSignature = structuredClone(artifactObject);
    const signature = Uint8Array.from(
      Buffer.from(invalidSignature.inputs[1]!.signatureScript, "hex"),
    );
    signature[1] ^= 1;
    invalidSignature.inputs[1]!.signatureScript =
      Buffer.from(signature).toString("hex");
    await expect(
      verifier.verifyExactPayment({
        ...request,
        transaction: JSON.stringify(invalidSignature),
      }),
    ).rejects.toThrow("payer signature is invalid");

    candidateAccepted = true;
    await expect(verifier.verifyExactPayment(request)).resolves.toMatchObject({
      transactionId: additive.transactionId,
      finality: "accepted",
    });

    includeAcceptedComputeBudget = false;
    await expect(verifier.verifyExactPayment(request)).rejects.toThrow(
      "accepted transaction computeBudget does not match exact artifact",
    );
    includeAcceptedComputeBudget = true;

    vi.useFakeTimers();
    vi.setSystemTime(new Date("2100-01-01T00:00:00.000Z"));
    try {
      await expect(verifier.verifyExactPayment(request)).rejects.toThrow(
        "exact request authorization has expired",
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("NativeAddressCodec", () => {
  it("encodes the configured testnet address as the standard pay-to-pubkey script", () => {
    const address =
      "kaspatest:qzlws9lm7uyt0tftzffshnyeu2zcqk4kf7hw5ghk6v0zh093vnkljcy2fl0fh";

    expect(scriptPublicKeyForAddress(address, "kaspa:testnet-10")).toBe(
      "000020bee817fbf708b7ad2b12530bcc99e285805ab64faeea22f6d31e2bbcb164edf9ac",
    );
  });

  it("encodes a standard script-hash public key as the upstream testnet address format", () => {
    const serializedScriptPublicKey =
      "0000aa202f26140ec42a61dc73b33ad8880ae5d713764d5830d3cc5809fc2b2eebc9d8aa87";

    expect(
      encodeScriptAddress({
        network: "kaspa:testnet-10",
        scriptPublicKey: {
          version: 0,
          script: serializedScriptPublicKey.slice(4),
        },
        serializedScriptPublicKey,
      }),
    ).toBe(
      "kaspatest:pqhjv9qwcs4xrhrnkvad3zq2uht3xajdtqcd8nzcp87zkthte8v25dg8gv4tq",
    );
  });

  it("records generated addresses for fallback UTXO lookups", () => {
    const book = new ScriptAddressBook();
    const codec = new NativeAddressCodec(book);

    const address = codec.encodeScriptAddress({
      network: "kaspa:testnet-10",
      scriptPublicKey: {
        version: 0,
        script:
          "aa202f26140ec42a61dc73b33ad8880ae5d713764d5830d3cc5809fc2b2eebc9d8aa87",
      },
      serializedScriptPublicKey:
        "0000aa202f26140ec42a61dc73b33ad8880ae5d713764d5830d3cc5809fc2b2eebc9d8aa87",
    });

    expect(book.addresses()).toEqual([address]);
  });

  it("rejects non-standard script public keys", () => {
    expect(() =>
      encodeScriptAddress({
        network: "kaspa:testnet-10",
        scriptPublicKey: {
          version: 0,
          script: "51",
        },
        serializedScriptPublicKey: "000051",
      }),
    ).toThrow("not a standard address script");
  });
});

describe("NativeVoucherVerifier", () => {
  it("verifies raw digest Schnorr voucher signatures", () => {
    const secretKey = Uint8Array.from([
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x03,
    ]);
    const publicKey = Buffer.from(schnorr.getPublicKey(secretKey)).toString(
      "hex",
    );
    const digest = "21".repeat(32);
    const signature = Buffer.from(
      schnorr.sign(Buffer.from(digest, "hex"), secretKey, new Uint8Array(32)),
    ).toString("hex");

    expect(
      new NativeVoucherVerifier().verifyVoucher({
        channelId: "11".repeat(32),
        clientPublicKey: publicKey,
        digest,
        preimage: "22".repeat(32),
        voucher: {
          covenantId: "23".repeat(32),
          authorizedCumulativeAmount: "100",
          signature,
        },
      }),
    ).toBe(true);
    expect(
      new NativeVoucherVerifier().verifyVoucher({
        channelId: "11".repeat(32),
        clientPublicKey: publicKey,
        digest: "22".repeat(32),
        preimage: "22".repeat(32),
        voucher: {
          covenantId: "23".repeat(32),
          authorizedCumulativeAmount: "100",
          signature,
        },
      }),
    ).toBe(false);
  });

  it("rejects the old personal-message voucher signature scheme", () => {
    const secretKey = Uint8Array.from([
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x04,
    ]);
    const publicKey = Buffer.from(schnorr.getPublicKey(secretKey)).toString(
      "hex",
    );
    const digest = "21".repeat(32);
    const oldSchemeHash = blake2b(new TextEncoder().encode(digest), {
      dkLen: 32,
      key: new TextEncoder().encode("PersonalMessageSigningHash"),
    });
    const signature = Buffer.from(
      schnorr.sign(oldSchemeHash, secretKey, new Uint8Array(32)),
    ).toString("hex");

    expect(
      new NativeVoucherVerifier().verifyVoucher({
        channelId: "11".repeat(32),
        clientPublicKey: publicKey,
        digest,
        preimage: "22".repeat(32),
        voucher: {
          covenantId: "23".repeat(32),
          authorizedCumulativeAmount: "100",
          signature,
        },
      }),
    ).toBe(false);
  });
});

function batchChannel(
  overrides: Partial<ServerChannelRecord>,
): ServerChannelRecord {
  const covenantId = overrides.covenantId ?? "c0".repeat(32);
  const activeOutpoint = overrides.activeOutpoint ?? {
    txid: "c1".repeat(32),
    index: 0,
  };
  const activeScriptPublicKey =
    overrides.activeScriptPublicKey ?? `0000${"c2".repeat(34)}`;
  const fundingAmount = overrides.fundingAmount ?? "1000";
  const base = {
    channelId: "c3".repeat(32),
    covenantId,
    version: "0",
    genesisEvidence: {
      covenantId,
      authorizingInput: { txid: "c4".repeat(32), index: 0 },
      genesisOutpoint: activeOutpoint,
      genesisScriptPublicKey: activeScriptPublicKey,
      genesisAmount: "1000",
      totalOutputCount: 1,
      authorizedOutputCount: 1,
      acceptance: acceptedEvidence(activeOutpoint.txid),
    },
    channelConfig: {
      network: "kaspa:testnet-10",
      asset: "KAS",
      templateId: "kaspa-x402-escrow-v5",
      clientPublicKey: "c6".repeat(32),
      serverPublicKey: "c7".repeat(32),
      payTo: "kaspatest:payout",
      refundAddress: "kaspatest:refund",
      refundTimeoutDaa: "2000",
      salt: "c8".repeat(32),
    },
    escrowAddress: "kaspatest:escrow",
    activeOutpoint,
    activeScriptPublicKey,
    fundingAmount,
    chargedCumulativeAmount: "0",
    claimedCumulativeAmount: "0",
    signedMaxClaimable: "0",
    status: "active",
  };
  const merged = { ...base, ...overrides } as Omit<
    ServerChannelRecord,
    "lineage"
  > & { lineage?: ServerChannelRecord["lineage"] };
  const lineage = overrides.lineage ?? createCovenantLineageState({
    format: "kaspa-x402-covenant-launch-v1",
    network: merged.channelConfig.network,
    compiler: structuredClone(ESCROW_V5_LAUNCH_IDENTITY.compiler),
    source: structuredClone(ESCROW_V5_LAUNCH_IDENTITY.source),
    bytecode: structuredClone(ESCROW_V5_LAUNCH_IDENTITY.bytecode),
    constructorSlots: structuredClone(ESCROW_V5_LAUNCH_IDENTITY.constructorSlots),
    abi: structuredClone(ESCROW_V5_LAUNCH_IDENTITY.abi),
    selectors: structuredClone(ESCROW_V5_LAUNCH_IDENTITY.selectors),
    identitySha256: ESCROW_V5_LAUNCH_IDENTITY.identitySha256,
    genesis: {
      derivation: "kip20-covenant-id-v1",
      covenantId: merged.covenantId,
      authorizingInput: merged.genesisEvidence.authorizingInput,
      transactionId: merged.activeOutpoint.txid,
      outpoint: merged.activeOutpoint,
      scriptPublicKey: merged.activeScriptPublicKey,
      value: merged.fundingAmount,
      claimedCumulativeAmount: merged.claimedCumulativeAmount,
      acceptance: acceptedEvidence(merged.activeOutpoint.txid),
    },
  });
  return { ...merged, lineage };
}

type MockPnnRpc = {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  getServerInfo(): Promise<{
    networkId?: unknown;
    isSynced?: unknown;
    virtualDaaScore?: unknown;
  }>;
  submitTransaction(request: {
    transaction: unknown;
    allowOrphan: boolean;
  }): Promise<{ transactionId?: unknown }>;
  getUtxosByAddresses(addresses: string[]): Promise<{ entries?: unknown[] }>;
  getVirtualChainFromBlock?(request: {
    startHash: string;
    includeAcceptedTransactionIds: boolean;
    minConfirmationCount: number;
  }): Promise<unknown>;
  getVirtualChainFromBlockV2?(request: {
    startHash: string;
    dataVerbosityLevel: "Low" | "High";
    minConfirmationCount: number;
  }): Promise<unknown>;
  getBlockDagInfo?(): Promise<unknown>;
  getBlock?(request: {
    hash: string;
    includeTransactions: boolean;
  }): Promise<unknown>;
};

function mockPnnRpcFactory(factory: (endpoint: string) => MockPnnRpc) {
  const bounded = (endpoint: string) => factory(endpoint);
  Object.defineProperty(bounded, Symbol.for("kaspa-x402:bounded-pnn-rpc:v1"), { value: true });
  return bounded;
}

function pnnPaymentUtxo(exact: ReturnType<typeof exactTransactionFixture>) {
  return {
    outpoint: { transactionId: exact.txid, index: 0 },
    utxoEntry: {
      amount: "120000000",
      scriptPublicKey: exact.payToScriptPublicKey,
    },
  };
}

function pnnLineageFixture(
  current: ServerChannelRecord,
  branching = false,
  inputCovenantId = current.covenantId,
  headerHash?: string,
  flattenedInputCovenantId?: string,
  selectedDepth = 30,
  transitionKind: "genesis" | "claim" | "top-up" | "refund" = "claim",
) {
  const proofCheckpoint = {
    blockHash: "f0".repeat(32),
    blueScore: "1100",
    daaScore: "1100",
  };
  const checkpoint = {
    blockHash: "f5".repeat(32),
    blueScore: "1105",
    daaScore: "1105",
  };
  const acceptingBlockHash = "f1".repeat(32);
  const transactionId = transitionKind === "genesis"
    ? current.lineage.manifest.genesis.transactionId : "f2".repeat(32);
  const successorScript = "0000" + "f3".repeat(34);
  let checkpointCalls = 0;
  let selectedCalls = 0;
  const successor = {
    value: transitionKind === "top-up" ? "1100" : "900",
    scriptPublicKey: successorScript,
    covenant: {
      covenantId: current.covenantId,
      authorizingInput: 0,
    },
  };
  const rpc: MockPnnRpc = {
    async connect() {},
    async disconnect() {},
    async getServerInfo() {
      return { networkId: "testnet-10", isSynced: true };
    },
    async submitTransaction() {
      throw new Error("unused");
    },
    async getUtxosByAddresses() {
      throw new Error("unused");
    },
    async getBlockDagInfo() {
      checkpointCalls += 1;
      return {
        sink: checkpointCalls === 1
          ? proofCheckpoint.blockHash
          : checkpoint.blockHash,
      };
    },
    async getBlock({ hash, includeTransactions }) {
      expect([proofCheckpoint.blockHash, checkpoint.blockHash]).toContain(hash);
      expect(includeTransactions).toBe(false);
      const requestedCheckpoint = hash === proofCheckpoint.blockHash
        ? proofCheckpoint
        : checkpoint;
      return {
        block: {
          header: {
            blueScore: requestedCheckpoint.blueScore,
            daaScore: requestedCheckpoint.daaScore,
          },
          verboseData: {
            hash: requestedCheckpoint.blockHash,
            isChainBlock: true,
          },
        },
      };
    },
    async getVirtualChainFromBlockV2(request) {
      expect(request.dataVerbosityLevel).toBe("High");
      expect(request.minConfirmationCount).toBe(0);
      selectedCalls += 1;
      if (selectedCalls > 1) {
        expect(request.startHash).toBe(acceptingBlockHash);
        return {
          removedChainBlockHashes: [],
          addedChainBlockHashes: [],
          chainBlockAcceptedTransactions: [],
        };
      }
      expect(request.startHash).toBe(current.lineage.checkpoint.blockHash);
      const intermediateHashes = Array.from({ length: selectedDepth - 2 }, (_, index) =>
        (index + 1).toString(16).padStart(64, "0"));
      return {
        removedChainBlockHashes: [],
        addedChainBlockHashes: [acceptingBlockHash, ...intermediateHashes, proofCheckpoint.blockHash],
        chainBlockAcceptedTransactions: [{
          chainBlockHeader: {
            ...(headerHash ? { hash: headerHash } : {}),
            blueScore: "1060",
            daaScore: "1060",
          },
          acceptedTransactions: [{
            transactionId,
            inputs: [{
              previousOutpoint: {
                transactionId: current.activeOutpoint.txid,
                index: current.activeOutpoint.index,
              },
              verboseData: {
                utxoEntry: { covenantId: inputCovenantId },
              },
              ...(flattenedInputCovenantId
                ? { covenantId: flattenedInputCovenantId }
                : {}),
            }],
            outputs: transitionKind === "refund"
              ? [{ value: "900", scriptPublicKey: "000020" + "e1".repeat(32) + "ac" }]
              : branching ? [successor, { ...successor }] : [successor],
          }],
        }, ...intermediateHashes.map((hash, index) => ({
          chainBlockHeader: { hash, blueScore: String(1061 + index), daaScore: String(1061 + index) },
          acceptedTransactions: [],
        })), { chainBlockHeader: { hash: proofCheckpoint.blockHash, blueScore: "1100", daaScore: "1100" }, acceptedTransactions: [] }],
      };
    },
  };
  return { rpc, checkpoint: proofCheckpoint, acceptingBlockHash, transactionId };
}

function exactTransactionFixture() {
  const headRedeemScript = buildKip10AdditiveRedeemScript({
    ownerPublicKey: "55".repeat(32),
    amount: "10000000",
  });
  const headScriptPublicKey = serializedScriptPublicKey(
    payToScriptHashScript(headRedeemScript),
  ).toLowerCase();
  const payTo = addressForScriptPublicKey(
    headScriptPublicKey,
    "kaspa:testnet-10",
  );
  const payToScriptPublicKey = headScriptPublicKey;
  const txid = "11".repeat(32);
  const headTxid = "22".repeat(32);
  const fundingTxid = "33".repeat(32);
  const artifact = JSON.stringify({
    id: txid,
    version: 1,
    inputs: [
      {
        transactionId: headTxid,
        index: 0,
        sequence: "0",
        sigOpCount: 0,
        computeBudget: 10,
        signatureScript:
          buildKip10AdditiveBorrowSignatureScript(headRedeemScript),
        utxo: {
          amount: "100000000",
          scriptPublicKey: headScriptPublicKey,
        },
      },
      {
        transactionId: fundingTxid,
        index: 1,
        sequence: "0",
        sigOpCount: 0,
        computeBudget: 10,
        signatureScript: "51",
        utxo: {
          amount: "40000000",
          scriptPublicKey: payToScriptPublicKey,
        },
      },
    ],
    outputs: [
      {
        value: "120000000",
        scriptPublicKey: headScriptPublicKey,
      },
      {
        value: "19800000",
        scriptPublicKey:
          "000020bee817fbf708b7ad2b12530bcc99e285805ab64faeea22f6d31e2bbcb164edf9ac",
      },
    ],
    subnetworkId: "00".repeat(20),
    lockTime: "0",
    gas: "0",
    storageMass: "0",
    payload: "",
  });
  return {
    txid,
    headTxid,
    headScriptPublicKey,
    headRedeemScript,
    payTo,
    payToScriptPublicKey,
    artifact,
    restTransaction: {
      transaction_id: txid,
      version: 1,
      is_accepted: true,
      accepting_block_hash: "ed".repeat(32),
      accepting_block_blue_score: "971",
      inputs: [
        {
          previous_outpoint_hash: headTxid,
          previous_outpoint_index: "0",
          signature_script:
            buildKip10AdditiveBorrowSignatureScript(headRedeemScript),
          sig_op_count: "0",
          compute_budget: 10,
        },
        {
          previous_outpoint_hash: fundingTxid,
          previous_outpoint_index: "1",
          signature_script: "51",
          sig_op_count: "0",
          compute_budget: 10,
        },
      ],
      outputs: [
        {
          index: 0,
          amount: "120000000",
          script_public_key: headScriptPublicKey.slice(4),
        },
        {
          index: 1,
          amount: "19800000",
          script_public_key:
            "20bee817fbf708b7ad2b12530bcc99e285805ab64faeea22f6d31e2bbcb164edf9ac",
        },
      ],
    },
  };
}

function exactHeadFixture(
  exact: ReturnType<typeof exactTransactionFixture>,
): ExactHeadRecord {
  return {
    headId: "90".repeat(32),
    network: "kaspa:testnet-10",
    payTo: exact.payTo,
    templateId: "kaspa-x402-kip10-additive-v1",
    transactionEncoding: "kaspa-sdk-safe-json-v2.0.0",
    currentOutpoint: { txid: exact.headTxid, index: 0 },
    currentAmount: "100000000",
    scriptPublicKey: exact.headScriptPublicKey,
    redeemScript: exact.headRedeemScript,
    additiveThresholdSompi: "10000000",
    version: "0",
    status: "available",
    createdAt: "2026-07-14T00:00:00.000Z",
    updatedAt: "2026-07-14T00:00:00.000Z",
  };
}

function exactSettlementAttemptFixture(
  exact: ReturnType<typeof exactTransactionFixture>,
): ExactSettlementAttemptRecord {
  return {
    transactionId: exact.txid,
    profile: "additive",
    amount: "20000000",
    paymentOutputIndex: 0,
    requestFingerprint: "44".repeat(32),
    paymentRequirementsHash: "55".repeat(32),
    paymentPayloadHash: "66".repeat(32),
    requestAuthorizationId: "77".repeat(32),
    authorizationExpiresAt: "2099-01-01T00:00:00.000Z",
    payToScriptPublicKey: exact.headScriptPublicKey,
    transaction: exact.artifact,
    requiredFinality: "accepted",
    payerId: "88".repeat(32),
    status: "broadcast",
    createdAt: "2026-09-09T00:00:00.000Z",
    updatedAt: "2026-09-09T00:00:00.000Z",
    head: {
      headId: "90".repeat(32),
      expectedVersion: "0",
      expectedOutpoint: { txid: exact.headTxid, index: 0 },
      expectedAmount: "100000000",
      successor: {
        outpoint: { txid: exact.txid, index: 0 },
        amount: "120000000",
        scriptPublicKey: exact.headScriptPublicKey,
      },
    },
  };
}

type AdditiveSafeArtifact = {
  id: string;
  version: 1;
  inputs: Array<{
    previousOutpoint: { transactionId: string; index: number };
    signatureScript: string;
    sequence: string;
    sigOpCount: number;
    computeBudget: number;
    utxo: { amount: string; scriptPublicKey: string };
  }>;
  outputs: Array<{ value: string; scriptPublicKey: string; covenant: null }>;
  lockTime: string;
  subnetworkId: string;
  gas: string;
  storageMass: string;
  payload: string;
};

function refreshAdditiveArtifact(artifact: AdditiveSafeArtifact): void {
  artifact.storageMass = calculateKaspaStorageMass({
    inputs: artifact.inputs.map((input) => ({
      amount: input.utxo.amount,
      scriptPublicKey: input.utxo.scriptPublicKey,
      hasCovenant: false,
    })),
    outputs: artifact.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      hasCovenant: false,
    })),
  }).toString();
  const reference: TxV1ReferenceTransaction = {
    version: 1,
    inputs: artifact.inputs.map((input) => ({
      previousOutpoint: {
        txid: input.previousOutpoint.transactionId,
        index: input.previousOutpoint.index,
      },
      signatureScript: input.signatureScript,
      sequence: input.sequence,
      computeBudget: input.computeBudget,
      utxo: {
        amount: input.utxo.amount,
        scriptPublicKey: input.utxo.scriptPublicKey,
        blockDaaScore: "0",
        isCoinbase: false,
        covenantId: null,
      },
    })),
    outputs: artifact.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      covenant: output.covenant,
    })),
    lockTime: artifact.lockTime,
    subnetworkId: artifact.subnetworkId,
    gas: artifact.gas,
    payload: artifact.payload,
    mass: artifact.storageMass,
    estimatedSerializedSize: 0,
  };
  artifact.id = transactionV1Id(reference);
}

function offlineExactVerifier(): VerifiedExactTransactionVerifier {
  return new VerifiedExactTransactionVerifier(
    new KaspaRestClient("https://api.example.test", {
      fetch: restFetch(vi.fn(
        async () =>
          new Response(JSON.stringify({ detail: "Transaction not found" }), {
            status: 404,
          }),
      ) as typeof fetch),
    }),
  );
}

function exactAuthorizationFields(input: {
  profile: "standard-native" | "additive";
  transactionId: string;
  paymentOutputIndex: number;
  amount: string;
  payTo: string;
  payToScriptPublicKey: string;
  challengeId?: string;
  inputIndex: number;
}) {
  const requestHash = "92".repeat(32);
  const paymentRequirementsHash = "93".repeat(32);
  const expiresAt = "2099-01-01T00:00:00.000Z";
  const digest = exactRequestAuthorizationDigest({
    network: "kaspa:testnet-10",
    profile: input.profile,
    transactionId: input.transactionId,
    paymentOutputIndex: input.paymentOutputIndex,
    amount: input.amount,
    payTo: input.payTo,
    payToScriptPublicKey: input.payToScriptPublicKey,
    paymentRequirementsHash,
    requestHash,
    paymentIdentifier: "adapter_exact_payment_0001",
    challengeId: input.challengeId,
    inputIndex: input.inputIndex,
    expiresAt,
  });
  return {
    requestHash,
    paymentRequirementsHash,
    paymentIdentifier: "adapter_exact_payment_0001",
    authorization: {
      version: "kaspa-x402-exact-request-authorization-v2" as const,
      inputIndex: input.inputIndex,
      expiresAt,
      digest,
      signature: Buffer.from(
        schnorr.sign(Buffer.from(digest, "hex"), new Uint8Array(32).fill(7)),
      ).toString("hex"),
    },
  };
}
