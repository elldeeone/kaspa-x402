import {
  applyCovenantSelectedChainUpdate,
  MAX_LINEAGE_REMOVED_BLOCKS,
  exactRequestAuthorizationDigest,
  exactRequestAuthorizationId,
  KaspaX402Error,
  assertMainnetAllowed,
  parseKaspaNetwork,
  type AcceptedTransactionEvidence,
  type ChainCheckpoint,
  type CovenantLineageTransition,
  type CovenantSelectedChainUpdate,
  type FundingOutpoint,
  type Hash32Hex,
  type NetworkId,
  type SompiString,
} from "@kaspa-x402/core";
import type {
  AddressCodec,
  BatchPresentationVerificationRequest,
  BatchPresentationVerifier,
  ChainUtxo,
  ExactHeadReconciler,
  ExactHeadReconciliation,
  ExactHeadRecord,
  ExactSettlementAttemptRecord,
  ExactSettlementReconciler,
  ExactSettlementReconciliation,
  PreparedTransaction,
  ExactTransactionVerification,
  ExactTransactionVerificationRequest,
  ExactTransactionVerifier,
  ServerChainProvider,
  TopUpVerificationRequest,
  TopUpVerificationResult,
  TopUpVerifier,
  TransactionBroadcast,
  VoucherVerificationRequest,
  VoucherVerifier,
  HashChainSelectedTransaction,
} from "@kaspa-x402/server";
import {
  KIP10_EXACT_TRANSACTION_ENCODING,
  buildKip10AdditiveBorrowSignatureScript,
  calculateKaspaStorageMass,
  exactV0SchnorrSignatureEvidence,
  exactV0TransactionId,
  parseKip10AdditiveRedeemScript,
  payToScriptHashScript,
  serializedScriptPublicKey,
  transactionV1CovenantId,
  transactionV1Id,
  transactionV1SchnorrSignatureEvidence,
  type DeriveEscrowAddressInput,
  type ExactV0ReferenceTransaction,
  type TxV1ReferenceTransaction,
} from "@kaspa-x402/covenant";
import {
  addressForScriptPublicKey,
  encodeScriptAddress,
  scriptPublicKeyForAddress,
  verifyKaspaSchnorrDigest,
} from "./kaspa-native.js";
import { trustedNodeUrl } from "./trusted-node-url.js";
import { assertPolicySelectedPnnClient, type PolicySelectedPnnClient } from "./pnn-trust-boundary.js";

export type ChainEvidenceClient = Pick<KaspaRestClient, "getTransaction" | "getUtxosForAddress" | "getVirtualDaaScore" | "observeAcceptedUtxo" | "acceptedTransactionEvidence" | "submitTransaction" | "waitForTransactionAccepted"> & { readonly network?: NetworkId };

type FetchLike = typeof fetch;
type SleepLike = (ms: number) => Promise<void>;

const NATIVE_SUBNETWORK_ID = "00".repeat(20);
const MAX_SAFE_TRANSACTION_ARTIFACT_CHARS = 128 * 1024;
const MAX_SAFE_TRANSACTION_INPUTS = 16;
const MAX_SAFE_TRANSACTION_OUTPUTS = 64;
const MAX_SAFE_TRANSACTION_FEE_SOMPI = 100_000_000n;
const MAX_KASPA_REST_RESPONSE_BYTES = 512 * 1024;
const MAX_PNN_SELECTED_CHAIN_BYTES = 4 * 1024 * 1024;
const MAX_PNN_MESSAGE_BYTES = MAX_PNN_SELECTED_CHAIN_BYTES + 64 * 1024;
const MAX_PNN_UTXO_ENTRIES = 4_096;
const MAX_KASPA_REST_UTXOS_PER_ADDRESS = 512;
const U64_MAX = 0xffff_ffff_ffff_ffffn;

type TrustedInputReadCache = {
  transactions: Map<string, Promise<RestTransaction | null>>;
  utxosByAddress: Map<string, Promise<RestObservedUtxo[]>>;
};

type PnnRpc = {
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
  getVirtualChainFromBlockV2?(request: {
    startHash: string;
    dataVerbosityLevel: "Low" | "High" | "Full";
    minConfirmationCount: number;
  }): Promise<unknown>;
  getVirtualChainFromBlock?(request: {
    startHash: string;
    includeAcceptedTransactionIds: boolean;
    minConfirmationCount: number;
  }): Promise<unknown>;
  getBlockDagInfo?(): Promise<unknown>;
  getBlock?(request: {
    hash: string;
    includeTransactions: boolean;
  }): Promise<unknown>;
};

type PnnRpcFactory = (endpoint: string, timeoutMs: number) => PnnRpc;

type KaspaPnnClientOptions = {
  network?: NetworkId;
  allowMainnet?: boolean;
  endpoints: string[];
  allowInsecureLoopback?: boolean;
  /** Must enforce frame and reassembled-message limits before message delivery. */
  boundedWebSocketFactory?: (endpoint: string, maxBytes: number) => WebSocket;
  timeoutMs?: number;
  attempts?: number;
  rpcFactory?: PnnRpcFactory;
  sleep?: SleepLike;
};

export class ScriptAddressBook {
  readonly #scriptToAddress = new Map<string, string>();
  readonly #outpointToAddress = new Map<string, string>();
  #network?: NetworkId;

  constructor(network?: NetworkId) { if (network !== undefined) this.bindNetwork(network); }

  get network(): NetworkId | undefined { return this.#network; }

  bindNetwork(network: NetworkId): void {
    parseKaspaNetwork(network);
    if (this.#network !== undefined && this.#network !== network) throw new Error("address book network mismatch");
    this.#network = network;
  }

  record(scriptPublicKey: string, address: string): void {
    const network = address.startsWith("kaspa:") ? "kaspa:mainnet"
      : address.startsWith("kaspatest:") ? "kaspa:testnet-10" : undefined;
    if (network === undefined && this.#network === "kaspa:mainnet") throw new Error("mainnet address book requires a network-prefixed address");
    this.bindNetwork(network ?? "kaspa:testnet-10");
    this.#scriptToAddress.set(scriptPublicKey.toLowerCase(), address);
  }

  recordOutpoint(
    outpoint: FundingOutpoint,
    scriptPublicKey: string,
    address: string,
  ): void {
    this.record(scriptPublicKey, address);
    this.#outpointToAddress.set(outpointKey(outpoint), address);
  }

  addresses(): string[] {
    return Array.from(new Set(this.#scriptToAddress.values()));
  }

  addressForScriptPublicKey(scriptPublicKey: string): string | undefined {
    return this.#scriptToAddress.get(scriptPublicKey.toLowerCase());
  }

  addressForOutpoint(outpoint: FundingOutpoint): string | undefined {
    return this.#outpointToAddress.get(outpointKey(outpoint));
  }
}

export class NativeAddressCodec implements AddressCodec {
  readonly #book: ScriptAddressBook;
  readonly #allowMainnet: boolean;

  constructor(book: ScriptAddressBook, options: { allowMainnet?: boolean } = {}) {
    this.#book = book;
    this.#allowMainnet = options.allowMainnet === true;
  }

  scriptPublicKeyForAddress(address: string, network: NetworkId): string {
    assertMainnetAllowed(parseKaspaNetwork(network), this.#allowMainnet, "NativeAddressCodec");
    const serialized = scriptPublicKeyForAddress(address, network);
    this.#book.record(serialized, address);
    return serialized;
  }

  encodeScriptAddress(input: DeriveEscrowAddressInput): string {
    assertMainnetAllowed(parseKaspaNetwork(input.network), this.#allowMainnet, "NativeAddressCodec");
    const address = encodeScriptAddress(input);
    this.#book.record(input.serializedScriptPublicKey, address);
    return address;
  }
}

export class VerifiedKaspaChainProvider
  implements ServerChainProvider, TopUpVerifier
{
  readonly #client: ChainEvidenceClient;
  readonly #book: ScriptAddressBook;
  readonly #claimFeeSompi: SompiString;
  readonly #network: NetworkId;
  get network(): NetworkId { return this.#network; }

  constructor(
    client: ChainEvidenceClient,
    book: ScriptAddressBook,
    claimFeeSompi: SompiString,
    options: { network?: NetworkId; allowMainnet?: boolean } = {},
  ) {
    this.#client = client;
    this.#book = book;
    this.#claimFeeSompi = claimFeeSompi;
    this.#network = boundNetwork(client, options, "VerifiedKaspaChainProvider");
    book.bindNetwork(this.#network);
  }

  async getUtxo(
    outpoint: FundingOutpoint,
    network: NetworkId,
  ): Promise<ChainUtxo | null> {
    assertBoundNetwork(network, this.#network);
    let address = this.#book.addressForOutpoint(outpoint);
    if (!address) {
      const transaction = await this.#client.getTransaction(outpoint.txid);
      const output = transactionOutputAt(transaction, outpoint);
      if (!output) return null;
      address = this.#book.addressForScriptPublicKey(
        normalizeRestScript(requiredRestScript(output)),
      );
    }
    if (!address) {
      throw invalidTransaction(
        "current covenant output script has no derived address",
      );
    }
    const observed = await this.#client.observeAcceptedUtxo(address, outpoint);
    if (!observed) return null;
    const { transaction, output, utxo: match, evidence: acceptance } = observed;
    if (!transaction || !output) {
      throw invalidTransaction(
        "current covenant outpoint lacks accepted transaction evidence",
      );
    }
    if (
      String(output.amount) !== match.amount ||
      normalizeRestScript(requiredRestScript(output)).toLowerCase() !==
        match.scriptPublicKey.toLowerCase()
    ) {
      throw invalidTransaction(
        "current covenant outpoint conflicts with its transaction output",
      );
    }
    this.#book.recordOutpoint(outpoint, match.scriptPublicKey, address);
    const covenantId = restOutputCovenant(output)?.covenantId;
    return {
      ...match,
      ...(covenantId ? { covenantId } : {}),
      acceptance,
      finality: "accepted",
    };
  }

  async verifyCovenantGenesis(
    request: Parameters<ServerChainProvider["verifyCovenantGenesis"]>[0],
  ): Promise<
    Awaited<ReturnType<ServerChainProvider["verifyCovenantGenesis"]>>
  > {
    const covenantId = request.utxo.covenantId;
    if (!isNonzeroHash32(covenantId)) return null;
    const transaction = await this.#client.getTransaction(
      request.utxo.outpoint.txid,
    );
    if (
      !transaction?.is_accepted ||
      transaction.version !== 1 ||
      transaction.transaction_id?.toLowerCase() !==
        request.utxo.outpoint.txid.toLowerCase() ||
      !Array.isArray(transaction.inputs) ||
      !Array.isArray(transaction.outputs) ||
      transaction.outputs.length !== 1
    ) {
      return null;
    }
    const genesisOutput = transactionOutputAt(
      transaction,
      request.utxo.outpoint,
    );
    const binding = genesisOutput
      ? restOutputCovenant(genesisOutput)
      : undefined;
    if (
      !genesisOutput ||
      !binding ||
      binding.covenantId !== covenantId ||
      String(genesisOutput.amount) !== request.utxo.amount ||
      normalizeRestScript(requiredRestScript(genesisOutput)) !==
        request.utxo.scriptPublicKey.toLowerCase()
    ) {
      return null;
    }
    const authorizingInput = transaction.inputs[binding.authorizingInput];
    if (
      !authorizingInput ||
      restInputCovenantId(authorizingInput) !== undefined
    ) {
      return null;
    }
    const authorizingOutpoint = restInputOutpoint(authorizingInput);
    if (!authorizingOutpoint) return null;
    const authorizedOutputs = transaction.outputs
      .map((output, position) => ({
        index: restOutputIndex(output, position),
        output,
        binding: restOutputCovenant(output),
      }))
      .filter(
        (item) =>
          item.binding?.covenantId === covenantId &&
          item.binding.authorizingInput === binding.authorizingInput,
      )
      .sort((left, right) => left.index - right.index);
    if (
      authorizedOutputs.length !== 1 ||
      authorizedOutputs[0]?.index !== request.utxo.outpoint.index
    ) {
      return null;
    }
    const computed = transactionV1CovenantId(
      authorizingOutpoint,
      authorizedOutputs.map(({ index, output }) => ({
        index,
        output: {
          amount: String(output.amount),
          scriptPublicKey: normalizeRestScript(requiredRestScript(output)),
          covenant: null,
        },
      })),
    );
    if (computed !== covenantId) return null;
    void request.payment;
    return {
      covenantId,
      authorizingInput: authorizingOutpoint,
      genesisOutpoint: structuredClone(request.utxo.outpoint),
      genesisScriptPublicKey: request.utxo.scriptPublicKey.toLowerCase(),
      genesisAmount: request.utxo.amount,
      totalOutputCount: transaction.outputs.length,
      authorizedOutputCount: authorizedOutputs.length,
      acceptance: request.utxo.acceptance,
    };
  }

  async verifyTopUp(
    request: TopUpVerificationRequest,
  ): Promise<TopUpVerificationResult | null> {
    const covenantId = request.utxo.covenantId;
    if (
      !isNonzeroHash32(covenantId) ||
      covenantId !== request.previous.covenantId.toLowerCase() ||
      covenantId !== request.next.covenantId.toLowerCase()
    ) {
      return null;
    }
    const transaction = await this.#client.getTransaction(
      request.next.activeOutpoint.txid,
    );
    if (
      !transaction?.is_accepted ||
      transaction.version !== 1 ||
      transaction.transaction_id?.toLowerCase() !==
        request.next.activeOutpoint.txid.toLowerCase() ||
      !Array.isArray(transaction.inputs) ||
      !Array.isArray(transaction.outputs)
    ) {
      return null;
    }
    const covenantInputs = transaction.inputs
      .map((input, index) => ({
        index,
        input,
        covenantId: restInputCovenantId(input),
      }))
      .filter((item) => item.covenantId === covenantId);
    if (covenantInputs.length !== 1) return null;
    const covenantInput = covenantInputs[0]!;
    const spentOutpoint = restInputOutpoint(covenantInput.input);
    if (
      !spentOutpoint ||
      !sameOutpoint(spentOutpoint, request.previous.activeOutpoint)
    ) {
      return null;
    }
    const successors = transaction.outputs
      .map((output, position) => ({
        index: restOutputIndex(output, position),
        output,
        binding: restOutputCovenant(output),
      }))
      .filter((item) => item.binding?.covenantId === covenantId);
    if (successors.length !== 1) return null;
    const successor = successors[0]!;
    if (
      successor.binding?.authorizingInput !== covenantInput.index ||
      successor.index !== request.next.activeOutpoint.index ||
      String(successor.output.amount) !== request.next.fundingAmount ||
      normalizeRestScript(requiredRestScript(successor.output)) !==
        request.next.activeScriptPublicKey.toLowerCase()
    ) {
      return null;
    }
    void request.payment;
    return {
      covenantId,
      spentOutpoint,
      successorOutpoint: structuredClone(request.next.activeOutpoint),
      successorScriptPublicKey:
        request.next.activeScriptPublicKey.toLowerCase(),
      successorAmount: request.next.fundingAmount,
      authorizedSuccessorCount: successors.length,
      authorizingInput: covenantInput.index,
      acceptance: request.utxo.acceptance,
    };
  }

  async discoverCovenantLineage(
    _request: Parameters<ServerChainProvider["discoverCovenantLineage"]>[0],
  ): Promise<CovenantSelectedChainUpdate> {
    throw invalidTransaction(
      "authoritative covenant lineage discovery requires Kaspa PNN GetVirtualChainFromBlockV2",
    );
  }

  async getVirtualDaaScore(): Promise<SompiString> {
    return this.#client.getVirtualDaaScore();
  }

  async estimateClaimFee(): Promise<SompiString> {
    return this.#claimFeeSompi;
  }

  async sendTransaction(
    transaction: PreparedTransaction,
  ): Promise<TransactionBroadcast> {
    const parsed = parseSafeTransactionArtifact(transaction);
    const accepted = await this.#client.getTransaction(parsed.id);
    if (accepted?.is_accepted) {
      assertChainTransactionMatchesSafe(accepted, parsed);
      return {
        transactionId: parsed.id,
        finality: "accepted",
        evidence: await this.#client.acceptedTransactionEvidence(parsed.id),
      };
    }

    let transactionId: string;
    try {
      transactionId = await this.#client.submitTransaction(transaction);
    } catch (error) {
      if (!isDuplicateTransactionError(error)) throw error;
      transactionId = parsed.id;
    }
    if (transactionId.toLowerCase() !== parsed.id) {
      throw new KaspaX402Error(
        "invalid_kaspa_transaction",
        "Kaspa REST returned a transaction id that does not match the exact artifact",
      );
    }
    const acceptedTransaction = await this.#client.waitForTransactionAccepted(
      parsed,
    );
    return {
      transactionId: parsed.id,
      finality: "accepted",
      evidence:
        await this.#client.acceptedTransactionEvidence(
          acceptedTransaction.transaction_id ?? parsed.id,
        ),
    };
  }
}

export class VerifiedExactHeadReconciler implements ExactHeadReconciler {
  readonly #client: ChainEvidenceClient;
  readonly #network: NetworkId;

  constructor(client: ChainEvidenceClient, options: { network?: NetworkId; allowMainnet?: boolean } = {}) {
    this.#client = client;
    this.#network = boundNetwork(client, options, "VerifiedExactHeadReconciler");
  }

  async reconcileExactHead(
    head: ExactHeadRecord,
    candidateTransactionIds: readonly Hash32Hex[] = [],
  ): Promise<ExactHeadReconciliation> {
    assertBoundNetwork(head.network, this.#network);
    const current = (await this.#client.getUtxosForAddress(head.payTo)).find(
      (utxo) => sameOutpoint(utxo.outpoint, head.currentOutpoint),
    );
    if (current) {
      if (
        current.amount !== head.currentAmount ||
        current.scriptPublicKey.toLowerCase() !==
          head.scriptPublicKey.toLowerCase()
      ) {
        return {
          status: "unknown",
          reason:
            "current head outpoint conflicts with durable amount or script",
        };
      }
      return {
        status: "current",
        outpoint: current.outpoint,
        amount: current.amount,
        scriptPublicKey: current.scriptPublicKey,
        finality: "accepted",
      };
    }
    if (candidateTransactionIds.length === 0) {
      return {
        status: "unknown",
        reason:
          "current head outpoint is spent or missing and no trusted successor lineage was supplied",
      };
    }

    const steps = [];
    let expectedOutpoint = head.currentOutpoint;
    for (const candidateId of candidateTransactionIds) {
      const transaction = await this.#client.getTransaction(candidateId);
      if (!transaction?.is_accepted) {
        return {
          status: "unknown",
          reason: `candidate head transaction ${candidateId} is not accepted`,
        };
      }
      if (
        transaction.transaction_id?.toLowerCase() !== candidateId.toLowerCase()
      ) {
        return {
          status: "unknown",
          reason:
            "candidate head transaction id does not match trusted evidence",
        };
      }
      const spendsExpected = (transaction.inputs ?? []).some(
        (input) =>
          input.previous_outpoint_hash?.toLowerCase() ===
            expectedOutpoint.txid.toLowerCase() &&
          Number(input.previous_outpoint_index) === expectedOutpoint.index,
      );
      const successor = (transaction.outputs ?? []).find(
        (output, index) =>
          Number(output.index ?? index) === expectedOutpoint.index,
      );
      if (
        !spendsExpected ||
        !successor ||
        successor.amount === undefined ||
        typeof successor.script_public_key !== "string"
      ) {
        return {
          status: "unknown",
          reason:
            "candidate transaction does not prove the expected same-index successor",
        };
      }
      const step = {
        transactionId: candidateId.toLowerCase(),
        spentOutpoint: structuredClone(expectedOutpoint),
        successor: {
          outpoint: {
            txid: candidateId.toLowerCase(),
            index: expectedOutpoint.index,
          },
          amount: String(successor.amount),
          scriptPublicKey: normalizeRestScript(successor.script_public_key),
        },
        finality: "accepted" as const,
      };
      steps.push(step);
      expectedOutpoint = step.successor.outpoint;
    }

    const finalStep = steps.at(-1)!;
    const finalUtxo = (await this.#client.getUtxosForAddress(head.payTo)).find(
      (utxo) => sameOutpoint(utxo.outpoint, finalStep.successor.outpoint),
    );
    if (
      !finalUtxo ||
      finalUtxo.amount !== finalStep.successor.amount ||
      finalUtxo.scriptPublicKey.toLowerCase() !==
        finalStep.successor.scriptPublicKey.toLowerCase()
    ) {
      return {
        status: "unknown",
        reason: "proven successor is not the current unspent head",
      };
    }
    return { status: "advanced", steps };
  }
}

export class VerifiedExactSettlementReconciler
  implements ExactSettlementReconciler
{
  readonly #client: ChainEvidenceClient;
  readonly #network: NetworkId;

  constructor(client: ChainEvidenceClient, options: { network?: NetworkId; allowMainnet?: boolean } = {}) {
    this.#client = client;
    this.#network = boundNetwork(client, options, "VerifiedExactSettlementReconciler");
  }

  async reconcileExactSettlement(
    attempt: ExactSettlementAttemptRecord,
  ): Promise<ExactSettlementReconciliation> {
    assertBoundNetwork(attempt.network ?? "kaspa:testnet-10", this.#network);
    const transaction = await this.#client.getTransaction(
      attempt.transactionId,
    );
    if (!transaction?.is_accepted) {
      return {
        status: "unknown",
        transactionId: attempt.transactionId,
        reason: "exact transaction is not yet accepted by the trusted REST source",
      };
    }

    const artifact = parseSafeTransactionArtifact(attempt.transaction);
    assertChainTransactionMatchesSafe(transaction, artifact);
    const artifactOutput = artifact.outputs[attempt.paymentOutputIndex];
    const chainOutput = transactionOutputAt(transaction, {
      txid: attempt.transactionId,
      index: attempt.paymentOutputIndex,
    });
    if (!artifactOutput || !chainOutput) {
      throw invalidTransaction(
        "accepted exact transaction is missing the persisted payment output",
      );
    }
    const chainScript = normalizeRestScript(requiredRestScript(chainOutput));
    if (
      artifactOutput.scriptPublicKey.toLowerCase() !==
        attempt.payToScriptPublicKey.toLowerCase() ||
      chainScript !== attempt.payToScriptPublicKey.toLowerCase()
    ) {
      throw invalidTransaction(
        "accepted exact transaction payment script does not match the persisted attempt",
      );
    }

    if (!attempt.head) {
      if (artifactOutput.value !== attempt.amount) {
        throw invalidTransaction(
          "accepted exact transaction payment amount does not match the persisted attempt",
        );
      }
      return {
        status: "accepted",
        transactionId: attempt.transactionId,
        finality: "accepted",
        paymentOutput: {
          amount: attempt.amount,
          scriptPublicKey: attempt.payToScriptPublicKey,
        },
      };
    }

    const successor = attempt.head.successor;
    if (
      successor.outpoint.txid.toLowerCase() !==
        attempt.transactionId.toLowerCase() ||
      successor.outpoint.index !== attempt.paymentOutputIndex ||
      successor.amount !== artifactOutput.value ||
      successor.scriptPublicKey.toLowerCase() !==
        artifactOutput.scriptPublicKey.toLowerCase()
    ) {
      throw invalidTransaction(
        "accepted exact transaction successor does not match the persisted attempt",
      );
    }
    return {
      status: "accepted",
      transactionId: attempt.transactionId,
      finality: "accepted",
      // For additive exact the charged payment is the delta, while the chain
      // output is the cumulative successor amount validated immediately above.
      paymentOutput: {
        amount: attempt.amount,
        scriptPublicKey: attempt.payToScriptPublicKey,
      },
      continuation: structuredClone(successor),
    };
  }
}

export class PnnBroadcastChainProvider
  implements ServerChainProvider, TopUpVerifier
{
  readonly #reads: VerifiedKaspaChainProvider;
  readonly #book: ScriptAddressBook;
  readonly #pnn: PolicySelectedPnnClient;
  readonly #requiredConfirmations: number;

  constructor(
    reads: VerifiedKaspaChainProvider,
    book: ScriptAddressBook,
    pnn: PolicySelectedPnnClient,
    requiredConfirmations: number,
  ) {
    assertPolicySelectedPnnClient(pnn);
    if ((reads.network ?? "kaspa:testnet-10") !== pnn.network)
      throw new Error("chain reads and PNN broadcast network mismatch");
    book.bindNetwork(pnn.network);
    this.#reads = reads;
    this.#book = book;
    this.#pnn = pnn;
    this.#requiredConfirmations = requiredConfirmations;
  }

  async getUtxo(
    outpoint: FundingOutpoint,
    network: NetworkId,
  ): Promise<ChainUtxo | null> {
    const utxo = await this.#reads.getUtxo(outpoint, network);
    if (!utxo?.acceptance) return utxo;
    return {
      ...utxo,
      acceptance: await this.#pnn.confirmAcceptedTransaction(
        utxo.acceptance,
        this.#requiredConfirmations,
      ),
    };
  }

  getVirtualDaaScore(): Promise<SompiString> {
    return this.#reads.getVirtualDaaScore();
  }

  verifyCovenantGenesis(
    request: Parameters<ServerChainProvider["verifyCovenantGenesis"]>[0],
  ): ReturnType<ServerChainProvider["verifyCovenantGenesis"]> {
    return this.#reads.verifyCovenantGenesis(request);
  }

  verifyTopUp(
    request: TopUpVerificationRequest,
  ): Promise<TopUpVerificationResult | null> {
    return this.#reads.verifyTopUp(request);
  }

  discoverCovenantLineage(
    request: Parameters<ServerChainProvider["discoverCovenantLineage"]>[0],
  ): Promise<CovenantSelectedChainUpdate> {
    return this.#pnn.discoverCovenantLineage(request);
  }

  estimateClaimFee(): Promise<SompiString> {
    return this.#reads.estimateClaimFee();
  }

  sendTransaction(
    transaction: PreparedTransaction,
  ): Promise<TransactionBroadcast> {
    return this.#pnn.submitTransaction(transaction, this.#book);
  }
}

export class KaspaPnnClient {
  readonly #network: NetworkId;
  get network(): NetworkId { return this.#network; }
  readonly #endpoints: string[];
  readonly #timeoutMs: number;
  readonly #attempts: number;
  readonly #rpcFactory: PnnRpcFactory;
  readonly #sleep: SleepLike;

  constructor(options: KaspaPnnClientOptions) {
    this.#network = parseKaspaNetwork(options.network ?? "kaspa:testnet-10");
    assertMainnetAllowed(this.#network, options.allowMainnet, "KaspaPnnClient");
    if (options.rpcFactory &&
        (options.rpcFactory as unknown as Record<symbol, unknown>)[
          Symbol.for("kaspa-x402:bounded-pnn-rpc:v1")] !== true)
      throw new Error("Kaspa PNN RPC factory lacks bounded transport authority");
    if (options.boundedWebSocketFactory &&
        (options.boundedWebSocketFactory as unknown as Record<symbol, unknown>)[
          Symbol.for("kaspa-x402:bounded-pnn-websocket:v1")] !== true)
      throw new Error("Kaspa PNN transport lacks a pre-delivery limit authority");
    this.#endpoints = options.endpoints.map((endpoint) =>
      trustedNodeUrl(endpoint, "pnn", options.allowInsecureLoopback).href);
    this.#timeoutMs = options.timeoutMs ?? 15_000;
    this.#attempts = options.attempts ?? 2;
    this.#rpcFactory =
      options.rpcFactory ??
      ((endpoint, timeoutMs) => {
        if (!options.boundedWebSocketFactory)
          throw new Error("Kaspa PNN requires a pre-delivery bounded WebSocket transport");
        return new JsonPnnRpc(endpoint, timeoutMs, options.boundedWebSocketFactory);
      });
    this.#sleep = options.sleep ?? sleep;
  }

  async health(): Promise<{
    ok: true;
    networkId: string;
    endpoint: string;
    virtualDaaScore?: string;
  }> {
    return this.#withRpc(async ({ rpc, endpoint }) => {
      const info = await this.#checkedServerInfo(rpc, endpoint);
      return {
        ok: true,
        networkId: this.#network === "kaspa:mainnet" ? "mainnet" : "testnet-10",
        endpoint,
        ...(info.virtualDaaScore !== undefined
          ? { virtualDaaScore: String(info.virtualDaaScore) }
          : {}),
      };
    });
  }

  /** Snapshot origins before the browser receives a one-time signing grant. */
  async snapshotHashChainUtxos(addresses: string[], signal?: AbortSignal): Promise<{
    utxos: PnnUtxo[];
    checkpoint: ChainCheckpoint;
  }> {
    for (const address of addresses) scriptPublicKeyForAddress(address, this.#network);
    return this.#withRpc(async ({ rpc, endpoint, signal }) => {
      await this.#checkedServerInfo(rpc, endpoint);
      signal.throwIfAborted();
      if (!rpc.getBlockDagInfo || !rpc.getBlock) throw invalidTransaction("PNN checkpoint methods are required");
      // A tip can leave the chain during the UTXO read. Try its selected parent
      // once, then reserve the last attempt for a fresh tip.
      let parentHash: string | undefined;
      for (let attempt = 0; attempt < 3; attempt++) {
        let block: unknown;
        try {
          let checkpoint: ChainCheckpoint;
          if (parentHash === undefined) {
            checkpoint = await pnnChainCheckpoint(rpc, this.#timeoutMs, signal);
          } else {
            block = await withTimeout(
              rpc.getBlock({ hash: parentHash, includeTransactions: false }),
              this.#timeoutMs, "pnn read origin checkpoint parent");
            checkpoint = pnnSelectedBlockCheckpoint(block, parentHash, "origin checkpoint parent");
          }
          signal.throwIfAborted();
          const result = await withTimeout(rpc.getUtxosByAddresses(addresses), this.#timeoutMs, "pnn snapshot hash-chain origins");
          signal.throwIfAborted();
          if (!Array.isArray(result.entries) || result.entries.length > MAX_PNN_UTXO_ENTRIES) {
            throw invalidTransaction("PNN origin snapshot is incomplete or exceeds the UTXO limit");
          }
          block = await withTimeout(
            rpc.getBlock({ hash: checkpoint.blockHash, includeTransactions: false }), this.#timeoutMs,
            "pnn recheck origin checkpoint");
          signal.throwIfAborted();
          const verified = pnnSelectedBlockCheckpoint(block, checkpoint.blockHash, "origin checkpoint");
          if (!sameChainCheckpoint(checkpoint, verified)) throw invalidTransaction("PNN origin checkpoint changed");
          return { utxos: result.entries.map(pnnUtxo), checkpoint };
        } catch (error) {
          signal.throwIfAborted();
          if (!(error instanceof PnnCheckpointMovedError) || attempt === 2) throw error;
          if (attempt === 1) {
            parentHash = undefined;
            continue;
          }
          const moved = unwrapRecord(block, "block");
          const verbose = requiredRecord(moved.verboseData ?? moved.verbose_data, "PNN origin block data");
          const parent = verbose.selectedParentHash ?? verbose.selected_parent_hash;
          parentHash = parent === undefined ? undefined : hashValue(parent, "PNN origin selected parent");
        }
      }
      throw invalidTransaction("PNN origin checkpoint did not stabilize");
    }, signal);
  }

  /** Read full accepted data from the same node and selected-chain checkpoint. */
  async findAcceptedTransaction(transactionId: string, options: {
    from?: ChainCheckpoint;
    originDaaScore?: string;
    recoverRemovedCheckpoint?: boolean;
  } = {}, signal?: AbortSignal): Promise<{
    raw: unknown;
    evidence: AcceptedTransactionEvidence;
    recoveredFromRemovedCheckpoint?: true;
  } | null> {
    return this.#withRpc(async ({ rpc, endpoint, signal }) => {
      await this.#checkedServerInfo(rpc, endpoint);
      signal.throwIfAborted();
      return retryPnnCheckpointRead(signal, async () => {
        if (!rpc.getBlock || !rpc.getBlockDagInfo || !rpc.getVirtualChainFromBlock || !rpc.getVirtualChainFromBlockV2) {
          throw invalidTransaction("PNN selected-chain methods are required");
        }
        const before = await pnnChainCheckpoint(rpc, this.#timeoutMs, signal);
        let from = options.from;
        if (!from) {
          let hash = before.blockHash;
          const deadline = Date.now() + this.#timeoutMs;
          for (let count = 0; count < 1024; count++) {
            signal.throwIfAborted();
            if (Date.now() > deadline) throw invalidTransaction("PNN origin discovery deadline exceeded");
            const block = unwrapRecord(await withTimeout(rpc.getBlock({ hash, includeTransactions: false }),
              this.#timeoutMs, "pnn origin checkpoint"), "block");
            signal.throwIfAborted();
            const checkpoint = pnnSelectedBlockCheckpoint({ block }, hash, "origin discovery");
            if (count > 0 && (options.originDaaScore !== undefined
              ? BigInt(checkpoint.daaScore!) < BigInt(options.originDaaScore)
              : count >= 64)) {
              from = checkpoint;
              break;
            }
            hash = hashValue(requiredRecord(block.verboseData, "PNN origin block data").selectedParentHash,
              "PNN origin selected parent");
          }
          if (!from) throw invalidTransaction("PNN origin discovery exceeded the bounded history window");
        }
        let recoveredFromRemovedCheckpoint = false;
        let acceptingHash: string | null;
        try {
          acceptingHash = await pnnFindAcceptingBlock(rpc, transactionId, from.blockHash, this.#timeoutMs, signal);
        } catch (error) {
          if (!options.from || !options.recoverRemovedCheckpoint || !(error instanceof PnnOriginCheckpointRemovedError))
            throw error;
          from = await pnnRecoverSelectedAncestor(rpc, from, this.#timeoutMs, signal);
          recoveredFromRemovedCheckpoint = true;
          acceptingHash = await pnnFindAcceptingBlock(rpc, transactionId, from.blockHash, this.#timeoutMs, signal);
        }
        if (!acceptingHash) return null;
        const acceptingRaw = await withTimeout(rpc.getBlock({ hash: acceptingHash, includeTransactions: false }),
          this.#timeoutMs, "pnn accepting block");
        signal.throwIfAborted();
        const accepting = pnnSelectedBlockCheckpoint(acceptingRaw, acceptingHash, "accepting block");
        const parent = hashValue(requiredRecord(unwrapRecord(acceptingRaw, "block").verboseData,
          "PNN accepting block data").selectedParentHash, "PNN accepting block parent");
        const positions = await pnnSelectedChainPositions(rpc, parent, before.blockHash, this.#timeoutMs, signal);
        const acceptingPosition = positions.addedChainBlocks.findIndex(block => block.blockHash === acceptingHash);
        if (acceptingPosition < 0 || positions.removedChainBlockHashes.includes(from.blockHash))
          throw invalidTransaction("PNN origin checkpoint left the selected chain");
        const confirmationCount = positions.addedChainBlocks.length - acceptingPosition;
        const selected = await pnnSelectedChainFromCheckpoint(rpc, parent,
          await pnnAcceptanceRangeFilter(rpc, accepting.blueScore, this.#timeoutMs, signal),
          this.#timeoutMs, "Full", acceptingHash, undefined, signal);
        const [rawFinal, rawOrigin] = await Promise.all([
          withTimeout(rpc.getBlock({ hash: before.blockHash, includeTransactions: false }),
            this.#timeoutMs, "pnn final checkpoint"),
          recoveredFromRemovedCheckpoint
            ? withTimeout(rpc.getBlock({ hash: from.blockHash, includeTransactions: false }),
              this.#timeoutMs, "pnn recheck recovered origin checkpoint")
            : undefined,
        ]);
        signal.throwIfAborted();
        const verified = pnnSelectedBlockCheckpoint(rawFinal, before.blockHash, "final checkpoint");
        if (!sameChainCheckpoint(before, verified)) throw invalidTransaction("PNN acceptance checkpoint changed");
        if (recoveredFromRemovedCheckpoint &&
          !sameChainCheckpoint(from, pnnSelectedBlockCheckpoint(rawOrigin, from.blockHash, "recovered origin checkpoint")))
          throw invalidTransaction("PNN recovered origin checkpoint changed");
        const raw = selected.addedChainBlocks.find(block => block.blockHash === acceptingHash)?.transactions
          .find(transaction => pnnAcceptedTransactionId(transaction) === transactionId.toLowerCase());
        if (!raw) return null;
        return { raw, ...(recoveredFromRemovedCheckpoint ? { recoveredFromRemovedCheckpoint: true as const } : {}),
          evidence: { status: "accepted", transactionId: transactionId.toLowerCase(),
          acceptingBlockHash: acceptingHash, acceptingBlockBlueScore: accepting.blueScore,
          confirmationCount, checkpoint: before } };
      });
    }, signal);
  }

  /** Read the accepted transaction itself, including its covenant successor. */
  async findHashChainPayment(transactionId: string, from: ChainCheckpoint, signal?: AbortSignal): Promise<{
    transaction: HashChainSelectedTransaction;
    evidence: AcceptedTransactionEvidence;
  } | null> {
    return this.#withRpc(async ({ rpc, endpoint, signal: active }) => {
      await this.#checkedServerInfo(rpc, endpoint);
      active.throwIfAborted();
      if (!rpc.getBlockDagInfo || !rpc.getBlock || !rpc.getVirtualChainFromBlockV2 || !rpc.getVirtualChainFromBlock) {
        throw invalidTransaction("PNN selected-chain V2 methods are required");
      }
      const before = await pnnChainCheckpoint(rpc, this.#timeoutMs, active);
      const acceptingHash = await pnnFindAcceptingBlock(rpc, transactionId, from.blockHash, this.#timeoutMs, active);
      if (!acceptingHash) return null;
      const rawAccepting = await withTimeout(rpc.getBlock({ hash: acceptingHash, includeTransactions: false }),
        this.#timeoutMs, "pnn read hash-chain accepting block");
      active.throwIfAborted();
      const accepting = pnnSelectedBlockCheckpoint(rawAccepting, acceptingHash, "hash-chain accepting block");
      const verbose = requiredRecord(unwrapRecord(rawAccepting, "block").verboseData, "PNN accepting block verbose data");
      const parent = hashValue(verbose.selectedParentHash, "PNN accepting block selected parent");
      const positions = await pnnSelectedChainPositions(rpc, parent, before.blockHash, this.#timeoutMs, active);
      const acceptingPosition = positions.addedChainBlocks.findIndex(block => block.blockHash === acceptingHash);
      if (acceptingPosition < 0 || positions.removedChainBlockHashes.includes(from.blockHash))
        throw invalidTransaction("PNN hash-chain payment left the selected chain");
      const confirmationCount = positions.addedChainBlocks.length - acceptingPosition;
      // Limit full transaction data to the accepting block, as in cached-payment confirmation.
      const selected = await pnnSelectedChainFromCheckpoint(rpc, parent,
        await pnnAcceptanceRangeFilter(rpc, accepting.blueScore, this.#timeoutMs, active), this.#timeoutMs, "High", acceptingHash, undefined, active);
      const after = await pnnChainCheckpoint(rpc, this.#timeoutMs, active);
      const verified = pnnSelectedBlockCheckpoint(await withTimeout(
        rpc.getBlock({ hash: before.blockHash, includeTransactions: false }), this.#timeoutMs,
        "pnn recheck hash-chain checkpoint"), before.blockHash, "hash-chain checkpoint");
      active.throwIfAborted();
      if (selected.removedChainBlockHashes.includes(from.blockHash) || !sameChainCheckpoint(before, verified) ||
        BigInt(after.blueScore) < BigInt(before.blueScore)) throw invalidTransaction("PNN hash-chain checkpoint changed");
      for (const block of selected.addedChainBlocks) {
        if (block.blockHash !== acceptingHash) continue;
        const raw = block.transactions.find((item) => pnnAcceptedTransactionId(item) === transactionId);
        if (!raw) continue;
        const tx = unwrapRecord(raw, "transaction");
        const input = requiredRecord(optionalArray(tx.inputs, "hash-chain inputs")[0], "hash-chain head input");
        const output = requiredRecord(optionalArray(tx.outputs, "hash-chain outputs")[0], "hash-chain successor");
        const covenant = pnnOutputCovenant(output);
        const blueScore = uintStringValue(block.header.blueScore, "hash-chain accepting block blue score");
        if (!covenant || covenant.authorizingInput !== 0 || BigInt(blueScore) > BigInt(after.blueScore)) {
          throw invalidTransaction("PNN hash-chain successor or accepting block is invalid");
        }
        return {
          transaction: { transactionId, finality: "accepted", spentHead: pnnInputOutpoint(input),
            successor: { amount: uintStringValue(output.value ?? output.amount, "hash-chain successor amount"),
              scriptPublicKey: serializeSdkScriptPublicKey(output.scriptPublicKey),
              covenantId: covenant.covenantId, authorizingInput: 0 } },
          evidence: { status: "accepted", transactionId, acceptingBlockHash: block.blockHash,
            acceptingBlockBlueScore: blueScore, confirmationCount, checkpoint: before },
        };
      }
      return null;
    }, signal);
  }

  async submitTransaction(
    transaction: PreparedTransaction,
    book: ScriptAddressBook,
  ): Promise<TransactionBroadcast> {
    book.bindNetwork(this.#network);
    const safe = parseSafeTransactionArtifact(transaction);
    const evidence = pnnPaymentEvidence(safe, book);
    return this.#withRpc(async ({ rpc, endpoint }) => {
      await this.#checkedServerInfo(rpc, endpoint);
      const parsed = pnnTransactionFromSafe(safe);
      let transactionId = safe.id;
      try {
        const result = await withTimeout(
          rpc.submitTransaction({ transaction: parsed, allowOrphan: false }),
          this.#timeoutMs,
          "pnn submitTransaction",
        );
        if (
          typeof result.transactionId !== "string" ||
          !/^[0-9a-fA-F]{64}$/.test(result.transactionId)
        ) {
          throw invalidTransaction("Kaspa PNN did not return a transaction id");
        }
        transactionId = result.transactionId.toLowerCase();
      } catch (error) {
        if (!isDuplicateTransactionError(error)) throw error;
      }
      if (transactionId !== safe.id) {
        throw invalidTransaction(
          "Kaspa PNN returned a transaction id that does not match the exact artifact",
        );
      }
      await this.#waitForAcceptedPayment(rpc, safe.id, evidence);
      return {
        transactionId: safe.id,
        finality: "accepted",
        evidence: {
          status: "unknown",
          transactionId: safe.id,
          reason:
            "PNN UTXO observation lacks an accepting-block checkpoint; reconcile through selected-chain V2",
        },
      };
    });
  }

  async discoverCovenantLineage(
    request: Parameters<ServerChainProvider["discoverCovenantLineage"]>[0],
  ): Promise<CovenantSelectedChainUpdate> {
    if (request.network !== this.#network) throw invalidTransaction("PNN request network does not match configured network");
    if (!Number.isSafeInteger(request.minConfirmationCount) || request.minConfirmationCount < 1) {
      throw invalidTransaction("Kaspa PNN confirmation threshold is invalid");
    }
    return this.#withRpc(async ({ rpc, endpoint, signal }) => {
      await this.#checkedServerInfo(rpc, endpoint);
      signal.throwIfAborted();
      if (
        !rpc.getVirtualChainFromBlockV2 ||
        !rpc.getBlockDagInfo ||
        !rpc.getBlock
      ) {
        throw invalidTransaction(
          "Kaspa PNN endpoint does not expose selected-chain V2 checkpoint methods",
        );
      }
      for (let attempt = 0; attempt < 3; attempt += 1) {
        signal.throwIfAborted();
        const before = await pnnChainCheckpoint(rpc, this.#timeoutMs, signal);
        const selected = await pnnSelectedChainFromCheckpoint(
          rpc,
          request.lineage.checkpoint.blockHash,
          0,
          this.#timeoutMs,
          "High",
          before.blockHash,
          MAX_LINEAGE_REMOVED_BLOCKS,
          signal,
        );
        const after = await pnnChainCheckpoint(rpc, this.#timeoutMs, signal);
        const rawVerifiedCheckpoint = await withTimeout(
          rpc.getBlock({ hash: before.blockHash, includeTransactions: false }),
          this.#timeoutMs,
          "pnn recheck lineage checkpoint",
        );
        signal.throwIfAborted();
        const verifiedCheckpoint = pnnSelectedBlockCheckpoint(
          rawVerifiedCheckpoint,
          before.blockHash,
          "lineage proof checkpoint",
        );
        if (
          sameChainCheckpoint(before, verifiedCheckpoint) &&
          BigInt(after.blueScore) >= BigInt(before.blueScore) &&
          BigInt(after.daaScore) >= BigInt(before.daaScore)
        ) {
          return covenantUpdateFromPnnSelection(request, selected, before);
        }
      }
      throw invalidTransaction(
        "Kaspa PNN lineage proof checkpoint changed during every bounded read",
      );
    }, request.signal);
  }

  async confirmAcceptedTransaction(
    evidence: AcceptedTransactionEvidence,
    minConfirmationCount: number,
    signal?: AbortSignal,
  ): Promise<AcceptedTransactionEvidence> {
    if (!Number.isSafeInteger(minConfirmationCount) || minConfirmationCount < 1) {
      throw invalidTransaction("Kaspa PNN confirmation threshold is invalid");
    }
    return this.#withRpc(async ({ rpc, endpoint, signal: active }) => {
      await this.#checkedServerInfo(rpc, endpoint);
      active.throwIfAborted();
      return retryPnnCheckpointRead(active, async () => {
        if (
          !rpc.getVirtualChainFromBlock ||
          !rpc.getBlockDagInfo ||
          !rpc.getBlock
        ) {
          throw invalidTransaction(
            "Kaspa PNN endpoint does not expose selected-chain confirmation methods",
          );
        }
        const before = await pnnChainCheckpoint(rpc, this.#timeoutMs, active);
        const rawAcceptingBlock = await withTimeout(
          rpc.getBlock({
            hash: evidence.acceptingBlockHash,
            includeTransactions: false,
          }),
          this.#timeoutMs,
          "pnn getBlock accepting block",
        );
        active.throwIfAborted();
        const acceptingBlock = unwrapRecord(rawAcceptingBlock, "block");
        const verbose = requiredRecord(
          acceptingBlock.verboseData ?? acceptingBlock.verbose_data,
          "Kaspa PNN accepting block verbose data",
        );
        if (
          hashValue(
            verbose.hash,
            "Kaspa PNN accepting block response hash",
          ) !== evidence.acceptingBlockHash.toLowerCase()
        ) {
          throw invalidTransaction(
            "Kaspa PNN accepting block response does not match transaction evidence",
          );
        }
        const isChainBlock = verbose.isChainBlock ?? verbose.is_chain_block;
        if (isChainBlock === false) throw new PnnCheckpointMovedError("accepting block");
        if (isChainBlock !== true) {
          throw invalidTransaction(
            "Kaspa PNN accepting block is not a selected-chain block",
          );
        }
        const acceptingBlockBlueScore = uintStringValue(
          requiredRecord(
            acceptingBlock.header,
            "Kaspa PNN accepting block header",
          ).blueScore,
          "Kaspa PNN accepting block blue score",
        );
        if (acceptingBlockBlueScore !== evidence.acceptingBlockBlueScore) {
          throw invalidTransaction(
            "Kaspa PNN accepting block score conflicts with transaction evidence",
          );
        }
        if (BigInt(before.blueScore) < BigInt(acceptingBlockBlueScore)) {
          throw invalidTransaction(
            "Kaspa PNN accepting block exceeds the selected-chain checkpoint",
          );
        }
        const selectedParent = hashValue(
          verbose.selectedParentHash ?? verbose.selected_parent_hash,
          "Kaspa PNN accepting block selected parent",
        );
        const selected = await pnnSelectedChainPositions(
          rpc, selectedParent, before.blockHash, this.#timeoutMs, active,
        );
        const proofBlock = selected.addedChainBlocks.find(
          (block) => block.blockHash === evidence.acceptingBlockHash.toLowerCase(),
        );
        const transactionAccepted = proofBlock?.transactionIds.includes(evidence.transactionId.toLowerCase());
        // V1 supplies selected-chain hashes/accepted IDs without transaction
        // bodies. The accepting header/score was checked above and is rechecked
        // below; confirmation depth comes only from the ordered hash positions.
        if (!proofBlock || !transactionAccepted) {
          throw invalidTransaction(
            "Kaspa PNN did not prove the accepted transaction at the configured selected-chain depth",
          );
        }
        const acceptingPosition = selected.addedChainBlocks.findIndex(
          (block) => block.blockHash === evidence.acceptingBlockHash.toLowerCase());
        const confirmationCount = selected.addedChainBlocks.length - acceptingPosition;
        if (confirmationCount < minConfirmationCount) {
          throw invalidTransaction("Kaspa PNN accepting block has not reached the configured selected-chain depth");
        }
        const [rawVerifiedAcceptingBlock, rawVerifiedCheckpointBlock] =
          await Promise.all([
            withTimeout(
              rpc.getBlock({
                hash: evidence.acceptingBlockHash,
                includeTransactions: false,
              }),
              this.#timeoutMs,
              "pnn recheck accepting block",
            ),
            withTimeout(
              rpc.getBlock({
                hash: before.blockHash,
                includeTransactions: false,
              }),
              this.#timeoutMs,
              "pnn recheck proof checkpoint",
            ),
          ]);
        active.throwIfAborted();
        const verifiedAcceptingBlock = pnnSelectedBlockCheckpoint(
          rawVerifiedAcceptingBlock,
          evidence.acceptingBlockHash,
          "accepting block",
        );
        const verifiedCheckpoint = pnnSelectedBlockCheckpoint(
          rawVerifiedCheckpointBlock,
          before.blockHash,
          "proof checkpoint",
        );
        if (
          verifiedAcceptingBlock.blueScore !== acceptingBlockBlueScore ||
          !sameChainCheckpoint(verifiedCheckpoint, before)
        ) {
          throw invalidTransaction(
            "Kaspa PNN selected-chain proof changed during its bounded read",
          );
        }
        return {
          ...structuredClone(evidence),
          acceptingBlockBlueScore,
          confirmationCount,
          checkpoint: before,
        };
      });
    }, signal);
  }

  async #withRpc<T>(
    fn: (input: { rpc: PnnRpc; endpoint: string; signal: AbortSignal }) => Promise<T>,
    signal?: AbortSignal,
  ): Promise<T> {
    const total = AbortSignal.timeout(55_000);
    const parent = signal ? AbortSignal.any([signal, total]) : total;
    parent.throwIfAborted();
    if (this.#endpoints.length === 0)
      throw invalidTransaction("Kaspa PNN endpoints are not configured");
    const errors: string[] = [];
    for (const endpoint of this.#endpoints) {
      parent.throwIfAborted();
      const rpc = this.#rpcFactory(endpoint, this.#timeoutMs);
      const attempt = new AbortController();
      const active = AbortSignal.any([parent, attempt.signal]);
      const endpointLabel = pnnEndpointLabel(endpoint);
      const rawInFlight = new Set<Promise<unknown>>();
      const trackedRpc = new Proxy(rpc, {
        get(target, property) {
          const method = Reflect.get(target, property, target);
          if (property === "disconnect" || typeof method !== "function") return method;
          return (...args: unknown[]) => {
            const raw = Reflect.apply(method, target, args);
            const settled = Promise.resolve(raw);
            rawInFlight.add(settled);
            void settled.then(
              () => { rawInFlight.delete(settled); },
              () => { rawInFlight.delete(settled); },
            );
            return raw;
          };
        },
      });
      let onAbort: (() => void) | undefined;
      let disconnecting: Promise<void> | undefined;
      let workPromise: Promise<T> | undefined;
      const disconnect = () => {
        if (!disconnecting) {
          try { disconnecting = Promise.resolve(rpc.disconnect()); }
          catch (error) { disconnecting = Promise.reject(error); }
        }
        return disconnecting;
      };
      const aborted = new Promise<never>((_resolve, reject) => {
        onAbort = () => {
          // JsonPnnRpc closes the socket and rejects its pending reads
          // synchronously; await asynchronous adapters before releasing admission.
          // Observe rejection now; the original promise is checked in finally.
          void disconnect().catch(() => undefined);
          try { active.throwIfAborted(); } catch (error) { reject(error); }
        };
        active.addEventListener("abort", onAbort, { once: true });
        if (active.aborted) onAbort();
      });
      try {
        const work = async () => {
          active.throwIfAborted();
          await withTimeout(
            trackedRpc.connect(),
            this.#timeoutMs,
            `pnn connect ${endpointLabel}`,
          );
          active.throwIfAborted();
          return fn({ rpc: trackedRpc, endpoint: endpointLabel, signal: active });
        };
        workPromise = work();
        const result = await Promise.race([workPromise, aborted]);
        active.throwIfAborted();
        return result;
      } catch (error) {
        attempt.abort(error);
        parent.throwIfAborted();
        errors.push(`${endpointLabel}: ${safePnnErrorMessage(error)}`);
      } finally {
        if (onAbort) active.removeEventListener("abort", onAbort);
        try {
          await disconnect();
        } catch (error) {
          // A failed disconnect cannot confirm cancellation. Keep the caller's
          // admission occupied until the in-flight operation actually settles.
          if (workPromise) {
            try { await workPromise; } catch { /* The disconnect failure is decisive. */ }
          }
          // withTimeout may have settled workPromise before the raw RPC call.
          await Promise.allSettled(rawInFlight);
          throw invalidTransaction(
            `Kaspa PNN disconnect failed at ${endpointLabel}: ${safePnnErrorMessage(error)}`,
          );
        }
      }
    }
    throw invalidTransaction(`Kaspa PNN request failed: ${errors.join(" | ")}`);
  }

  async #checkedServerInfo(
    rpc: PnnRpc,
    endpoint: string,
  ): Promise<{ virtualDaaScore?: unknown }> {
    const info = await withTimeout(
      rpc.getServerInfo(),
      this.#timeoutMs,
      `pnn getServerInfo ${endpoint}`,
    );
    if (info.networkId !== (this.#network === "kaspa:mainnet" ? "mainnet" : "testnet-10"))
      throw invalidTransaction(
        `Kaspa PNN endpoint returned network ${String(info.networkId)}`,
      );
    if (info.isSynced === false)
      throw invalidTransaction("Kaspa PNN endpoint is not synced");
    return info;
  }

  async #waitForAcceptedPayment(
    rpc: PnnRpc,
    txid: string,
    evidence: PnnPaymentEvidence,
  ): Promise<void> {
    let last = "not checked";
    for (let attempt = 0; attempt < this.#attempts; attempt += 1) {
      const match = await this.#findAcceptedPayment(rpc, txid, evidence);
      if (match) return;
      last = `attempt ${attempt + 1} found no matching payment output`;
      await this.#sleep(Math.min(1_000 * (attempt + 1), this.#timeoutMs));
    }
    const deadline = Date.now() + this.#timeoutMs;
    while (Date.now() <= deadline) {
      const match = await this.#findAcceptedPayment(rpc, txid, evidence);
      if (match) return;
      last = "payment output not accepted yet";
      await this.#sleep(1_000);
    }
    throw invalidTransaction(
      `exact transaction did not reach accepted finality through PNN: ${last}`,
    );
  }

  async #findAcceptedPayment(
    rpc: PnnRpc,
    txid: string,
    evidence: PnnPaymentEvidence,
  ): Promise<boolean> {
    const result = await withTimeout(
      rpc.getUtxosByAddresses([evidence.address]),
      this.#timeoutMs,
      "pnn getUtxosByAddresses",
    );
    const entries = Array.isArray(result.entries) ? result.entries : [];
    if (entries.length > MAX_PNN_UTXO_ENTRIES) {
      throw invalidTransaction("Kaspa PNN returned too many UTXO entries");
    }
    return entries.some((entry) => {
      const utxo = pnnUtxo(entry);
      if (
        utxo.outpoint.txid !== txid ||
        utxo.outpoint.index !== evidence.outputIndex
      ) {
        return false;
      }
      // Exact artifacts never carry covenant bindings. If the node reports one
      // on the payment output, the merchant did not receive an ordinary coin:
      // fail now rather than wait for a match that must never be accepted.
      if (utxo.covenantId !== null) {
        throw invalidTransaction(
          "accepted payment output carries a covenant binding",
        );
      }
      return (
        utxo.amount === evidence.amount &&
        utxo.scriptPublicKey === evidence.scriptPublicKey
      );
    });
  }
}

export class JsonPnnRpc implements PnnRpc {
  readonly #endpoint: string;
  readonly #timeoutMs: number;
  readonly #socketFactory: (endpoint: string, maxBytes: number) => WebSocket;
  #ws: WebSocket | undefined;
  #receivedBytes = 0;
  #receivedMessages = 0;
  #unsolicitedMessages = 0;
  #nextId = 1;
  readonly #pending = new Map<
    number,
    {
      resolve: (value: unknown) => void;
      reject: (error: Error) => void;
      timeoutId: ReturnType<typeof setTimeout>;
      preserveSequences: boolean;
    }
  >();

  constructor(endpoint: string, timeoutMs: number,
    socketFactory: (endpoint: string, maxBytes: number) => WebSocket) {
    this.#endpoint = endpoint;
    this.#timeoutMs = timeoutMs;
    this.#socketFactory = socketFactory;
  }

  connect(): Promise<void> {
    if (this.#ws && this.#ws.readyState === 1)
      return Promise.resolve();
    return new Promise((resolve, reject) => {
      const ws = this.#socketFactory(this.#endpoint, MAX_PNN_MESSAGE_BYTES);
      this.#ws = ws;
      let settled = false;
      const cleanup = () => {
        ws.removeEventListener("open", handleOpen);
        ws.removeEventListener("error", handleError);
        ws.removeEventListener("close", handleClose);
      };
      const timeoutId = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          ws.close();
        } catch {
          // Ignore close failures while failing the connection attempt.
        }
        reject(
          new Error(
            `pnn websocket connect timed out after ${this.#timeoutMs}ms`,
          ),
        );
      }, this.#timeoutMs);
      const handleOpen = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        cleanup();
        ws.addEventListener("message", (event) => this.#handleMessage(event));
        ws.addEventListener("close", () =>
          this.#rejectPending("pnn websocket closed"),
        );
        ws.addEventListener("error", () =>
          this.#failConnection("pnn websocket error"),
        );
        resolve();
      };
      const handleError = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        cleanup();
        reject(new Error("pnn websocket error"));
      };
      const handleClose = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        cleanup();
        reject(new Error("pnn websocket closed before connect"));
      };
      ws.addEventListener("open", handleOpen);
      ws.addEventListener("error", handleError);
      ws.addEventListener("close", handleClose);
    });
  }

  disconnect(): Promise<void> {
    this.#rejectPending("pnn websocket disconnected");
    if (
      this.#ws &&
      this.#ws.readyState !== 3 &&
      this.#ws.readyState !== 2
    ) {
      this.#ws.close();
    }
    this.#ws = undefined;
    return Promise.resolve();
  }

  getServerInfo(): Promise<{
    networkId?: unknown;
    isSynced?: unknown;
    virtualDaaScore?: unknown;
  }> {
    return this.#request("getServerInfo", {});
  }

  submitTransaction(request: {
    transaction: unknown;
    allowOrphan: boolean;
  }): Promise<{ transactionId?: unknown }> {
    return this.#request("submitTransaction", request);
  }

  getUtxosByAddresses(addresses: string[]): Promise<{ entries?: unknown[] }> {
    return this.#request("getUtxosByAddresses", { addresses });
  }

  getVirtualChainFromBlockV2(request: {
    startHash: string;
    dataVerbosityLevel: "Low" | "High" | "Full";
    minConfirmationCount: number;
  }): Promise<unknown> {
    return this.#request("getVirtualChainFromBlockV2", request, true);
  }

  getVirtualChainFromBlock(request: {
    startHash: string;
    includeAcceptedTransactionIds: boolean;
    minConfirmationCount: number;
  }): Promise<unknown> {
    return this.#request("getVirtualChainFromBlock", request);
  }

  getBlockDagInfo(): Promise<unknown> {
    return this.#request("getBlockDagInfo", {});
  }

  getBlock(request: {
    hash: string;
    includeTransactions: boolean;
  }): Promise<unknown> {
    return this.#request("getBlock", request, request.includeTransactions);
  }

  #request<T>(method: string, params: unknown, preserveSequences = false): Promise<T> {
    const ws = this.#ws;
    if (!ws || ws.readyState !== 1)
      return Promise.reject(new Error("pnn websocket is not connected"));
    const id = this.#nextId;
    this.#nextId += 1;
    return new Promise<T>((resolve, reject) => {
      const replacer = method === "submitTransaction" ? encodePnnSequence : undefined;
      const body = JSON.stringify({ id, method, params }, replacer);
      const timeoutId = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`pnn ${method} timed out after ${this.#timeoutMs}ms`));
      }, this.#timeoutMs);
      this.#pending.set(id, {
        resolve: resolve as (value: unknown) => void,
        reject,
        timeoutId,
        preserveSequences,
      });
      ws.send(body);
    });
  }

  #handleMessage(event: MessageEvent): void {
    if (typeof event.data !== "string") {
      this.#failConnection("pnn websocket returned a non-text message");
      return;
    }
    const bytes = boundedUtf8Length(event.data, MAX_PNN_MESSAGE_BYTES);
    this.#receivedMessages += 1;
    this.#receivedBytes += bytes;
    if (bytes > MAX_PNN_MESSAGE_BYTES || this.#receivedBytes > 16 * MAX_PNN_MESSAGE_BYTES ||
        this.#receivedMessages > 256) {
      this.#failConnection("pnn websocket response exceeded the connection limit");
      return;
    }
    const message = parseJson(event.data);
    if (!isRecord(message)) {
      this.#failConnection("pnn websocket returned malformed JSON");
      return;
    }
    const id = typeof message.id === "number" ? message.id : undefined;
    const pending = id === undefined ? undefined : this.#pending.get(id);
    if (!pending) {
      this.#unsolicitedMessages += 1;
      if (this.#unsolicitedMessages > 4)
        this.#failConnection("pnn websocket sent unsolicited messages");
      return;
    }
    // Match the response to our request before choosing the decoder. UTXO
    // snapshots and header-only reads only need the plain JSON parse.
    let params = message.params;
    if (pending.preserveSequences && message.error === undefined) {
      const decoded = parseJson(event.data, decodePnnSequence);
      if (!isRecord(decoded)) {
        this.#failConnection("pnn websocket returned malformed JSON");
        return;
      }
      params = decoded.params;
    }
    this.#pending.delete(id!);
    clearTimeout(pending.timeoutId);
    if (message.error !== undefined) {
      pending.reject(new Error(pnnErrorMessage(message.error)));
      return;
    }
    pending.resolve(params);
  }

  #rejectPending(message: string): void {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(pending.timeoutId);
      pending.reject(new Error(message));
    }
  }

  #failConnection(message: string): void {
    this.#rejectPending(message);
    try { this.#ws?.close(1009, "pnn transport limit"); } catch { /* already closed */ }
  }
}

function boundedUtf8Length(value: string, limit: number): number {
  let bytes = 0;
  for (let index = 0; index < value.length && bytes <= limit; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 0x80) bytes += 1;
    else if (code < 0x800) bytes += 2;
    else if (code >= 0xd800 && code <= 0xdbff && index + 1 < value.length &&
      value.charCodeAt(index + 1) >= 0xdc00 && value.charCodeAt(index + 1) <= 0xdfff) {
      bytes += 4; index += 1;
    } else bytes += 3;
  }
  return bytes;
}

function pnnEndpointLabel(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "pnn endpoint";
  }
}

function safePnnErrorMessage(error: unknown): string {
  return errorMessage(error).replace(/(?:wss?|https?):\/\/[^\s"'<>]+/gi, "[endpoint]");
}

export class VerifiedExactTransactionVerifier implements ExactTransactionVerifier {
  readonly #client: ChainEvidenceClient;
  readonly #maxFeeSompi: bigint;
  readonly #network: NetworkId;

  constructor(
    client: ChainEvidenceClient,
    options: { maxFeeSompi?: bigint | string; network?: NetworkId; allowMainnet?: boolean } = {},
  ) {
    this.#client = client;
    this.#network = boundNetwork(client, options, "VerifiedExactTransactionVerifier");
    this.#maxFeeSompi = BigInt(
      options.maxFeeSompi ?? MAX_SAFE_TRANSACTION_FEE_SOMPI,
    );
    if (this.#maxFeeSompi < 0n || this.#maxFeeSompi > U64_MAX) {
      throw new Error("maxFeeSompi must fit in uint64");
    }
  }

  async verifyExactPayment(
    request: ExactTransactionVerificationRequest,
  ): Promise<ExactTransactionVerification> {
    assertBoundNetwork(request.network, this.#network);
    if (request.transactionEncoding !== KIP10_EXACT_TRANSACTION_ENCODING) {
      throw invalidTransaction("unsupported exact transaction encoding");
    }
    if (request.profile === "standard-native") {
      return this.#verifyStandardNative(request);
    }
    if (!request.head)
      throw invalidTransaction(
        "additive exact verification requires head challenge terms",
      );
    return this.#verifyAdditiveHead(request);
  }

  async #verifyAdditiveHead(
    request: ExactTransactionVerificationRequest,
  ): Promise<ExactTransactionVerification> {
    const head = request.head!;
    if (request.paymentOutputIndex !== 0 || head.paymentOutputIndex !== 0) {
      throw invalidTransaction(
        "additive exact successor must remain at output index 0",
      );
    }
    if (
      request.payToScriptPublicKey.toLowerCase() !==
      head.headScriptPublicKey.toLowerCase()
    ) {
      throw invalidTransaction(
        "additive exact payTo script must identify the head script",
      );
    }
    const template = parseKip10AdditiveRedeemScript(head.headRedeemScript);
    if (
      template.amount !== head.additiveThresholdSompi ||
      BigInt(head.additiveThresholdSompi) <= 0n
    ) {
      throw invalidTransaction(
        "additive exact KIP-10 threshold does not match the positive head threshold",
      );
    }
    if (BigInt(request.amount) < BigInt(head.additiveThresholdSompi)) {
      throw invalidTransaction(
        "additive exact payment is below the head threshold",
      );
    }
    const expectedHeadScript = serializedScriptPublicKey(
      payToScriptHashScript(head.headRedeemScript),
    ).toLowerCase();
    if (expectedHeadScript !== head.headScriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "additive exact redeem script does not derive the advertised head script",
      );
    }

    const transaction = parseSafeTransactionArtifact(request.transaction);
    assertAdditiveTransactionEnvelope(transaction, this.#maxFeeSompi);
    const reference = exactV1ReferenceTransaction(transaction);
    const transactionId = transactionV1Id(reference);
    if (transaction.id !== transactionId)
      throw invalidTransaction(
        "additive exact transaction id does not match canonical fields",
      );

    const headInput = transaction.inputs[0]!;
    if (
      !sameOutpoint(
        { txid: headInput.transactionId, index: headInput.index },
        head.expectedHeadOutpoint,
      )
    ) {
      throw invalidTransaction(
        "additive exact transaction does not spend the expected head outpoint at input 0",
      );
    }
    if (
      headInput.utxo.amount !== head.headAmount ||
      headInput.utxo.scriptPublicKey !== head.headScriptPublicKey.toLowerCase()
    ) {
      throw invalidTransaction(
        "additive exact embedded head evidence does not match challenge terms",
      );
    }
    if (
      headInput.signatureScript !==
      buildKip10AdditiveBorrowSignatureScript(head.headRedeemScript)
    ) {
      throw invalidTransaction(
        "additive exact head input does not select the canonical KIP-10 borrower branch",
      );
    }
    const successor = transaction.outputs[0]!;
    if (successor.scriptPublicKey !== head.headScriptPublicKey.toLowerCase()) {
      throw invalidTransaction(
        "additive exact successor script does not match the head",
      );
    }
    if (
      BigInt(successor.value) !==
      BigInt(head.headAmount) + BigInt(request.amount)
    ) {
      throw invalidTransaction(
        "additive exact successor delta must equal the advertised amount",
      );
    }

    // Reject forged funding signatures before any attacker-amplified chain
    // reads. The embedded UTXOs are not trusted for value, but they are the
    // canonical sighash inputs and can safely prove signature invalidity.
    const fundingEvidence = new Map<
      number,
      ReturnType<typeof transactionV1SchnorrSignatureEvidence>
    >();
    for (let index = 1; index < transaction.inputs.length; index += 1) {
      const evidence = transactionV1SchnorrSignatureEvidence(reference, index);
      if (!verifyKaspaSchnorrDigest(evidence))
        throw invalidTransaction("additive exact payer signature is invalid");
      fundingEvidence.set(index, evidence);
    }

    const accepted = await this.#client.getTransaction(transaction.id);
    const finality = accepted?.is_accepted ? "accepted" : undefined;
    if (accepted?.is_accepted)
      assertChainTransactionMatchesSafe(accepted, transaction);
    if (!finality && Date.parse(head.expiresAt) <= Date.now())
      throw invalidTransaction("additive exact challenge has expired");

    const readCache = trustedInputReadCache();
    const trustedHead = await this.#trustedInput(
      headInput,
      request.network,
      finality === "accepted",
      readCache,
    );
    if (
      trustedHead.amount !== head.headAmount ||
      trustedHead.scriptPublicKey !== head.headScriptPublicKey.toLowerCase()
    ) {
      throw invalidTransaction(
        "additive exact head challenge does not match trusted chain state",
      );
    }

    const payerScripts = new Set<string>();
    for (let index = 1; index < transaction.inputs.length; index += 1) {
      const input = transaction.inputs[index]!;
      const trusted = await this.#trustedInput(
        input,
        request.network,
        finality === "accepted",
        readCache,
      );
      if (
        trusted.amount !== input.utxo.amount ||
        trusted.scriptPublicKey !== input.utxo.scriptPublicKey
      ) {
        throw invalidTransaction(
          "additive exact embedded payer UTXO evidence does not match trusted chain state",
        );
      }
      payerScripts.add(trusted.scriptPublicKey);
    }
    if (
      request.authorization.inputIndex < 1 ||
      request.authorization.inputIndex >= transaction.inputs.length
    ) {
      throw invalidTransaction(
        "additive exact request authorization must select a payer input",
      );
    }
    const authorizationEvidence = fundingEvidence.get(
      request.authorization.inputIndex,
    );
    if (!authorizationEvidence)
      throw invalidTransaction(
        "additive exact request authorization input is not signed",
      );
    const requestAuthorization = verifyExactRequestAuthorization(
      request,
      transactionId,
      authorizationEvidence.publicKey,
    );
    const change = transaction.outputs[1];
    if (change && !payerScripts.has(change.scriptPublicKey)) {
      throw invalidTransaction(
        "additive exact change output is not controlled by a verified payer input",
      );
    }

    return {
      transactionId,
      paymentOutput: {
        amount: request.amount,
        scriptPublicKey: successor.scriptPublicKey,
        address: request.payTo,
      },
      continuation: {
        outpoint: { txid: transactionId, index: 0 },
        amount: successor.value,
        scriptPublicKey: successor.scriptPublicKey,
      },
      requestAuthorization,
      ...(finality ? { finality } : {}),
    };
  }

  async #verifyStandardNative(
    request: ExactTransactionVerificationRequest,
  ): Promise<ExactTransactionVerification> {
    const transaction = parseSafeTransactionArtifact(request.transaction);
    assertStandardNativeTransactionEnvelope(transaction, this.#maxFeeSompi);
    const reference = exactV0ReferenceTransaction(transaction);
    const transactionId = exactV0TransactionId(reference);
    if (transaction.id !== transactionId)
      throw invalidTransaction(
        "standard-native transaction id does not match canonical fields",
      );

    const merchantOutputs = transaction.outputs
      .map((output, index) => ({ output, index }))
      .filter(
        ({ output }) =>
          output.scriptPublicKey === request.payToScriptPublicKey.toLowerCase(),
      );
    if (merchantOutputs.length !== 1)
      throw invalidTransaction(
        "standard-native transaction must contain exactly one merchant output",
      );
    const merchant = merchantOutputs[0]!;
    if (merchant.index !== request.paymentOutputIndex)
      throw invalidTransaction(
        "standard-native payment output index is not canonical",
      );
    if (merchant.output.value !== request.amount)
      throw invalidTransaction(
        "standard-native merchant output must equal the accepted amount",
      );

    const fundingEvidence = transaction.inputs.map((_, index) => {
      const evidence = exactV0SchnorrSignatureEvidence(reference, index);
      if (!verifyKaspaSchnorrDigest(evidence))
        throw invalidTransaction(
          "standard-native funding signature is invalid",
        );
      return evidence;
    });

    const accepted = await this.#client.getTransaction(transaction.id);
    const finality = accepted?.is_accepted ? "accepted" : undefined;
    if (accepted?.is_accepted)
      assertChainTransactionMatchesSafe(accepted, transaction);

    const payerScripts = new Set<string>();
    const readCache = trustedInputReadCache();
    for (let index = 0; index < transaction.inputs.length; index += 1) {
      const input = transaction.inputs[index]!;
      const previous = await this.#trustedInput(
        input,
        request.network,
        finality === "accepted",
        readCache,
      );
      if (
        previous.amount !== input.utxo.amount ||
        previous.scriptPublicKey !== input.utxo.scriptPublicKey
      ) {
        throw invalidTransaction(
          "standard-native embedded UTXO evidence does not match trusted chain state",
        );
      }
      payerScripts.add(previous.scriptPublicKey);
    }
    if (
      request.authorization.inputIndex < 0 ||
      request.authorization.inputIndex >= transaction.inputs.length
    ) {
      throw invalidTransaction(
        "standard-native request authorization input is outside the transaction",
      );
    }
    const authorizationEvidence =
      fundingEvidence[request.authorization.inputIndex];
    if (!authorizationEvidence)
      throw invalidTransaction(
        "standard-native request authorization input is not signed",
      );
    const requestAuthorization = verifyExactRequestAuthorization(
      request,
      transactionId,
      authorizationEvidence.publicKey,
      finality === "accepted" || finality === "confirmed",
    );

    const changeOutputs = transaction.outputs.filter(
      (_, index) => index !== merchant.index,
    );
    if (changeOutputs.length > 1)
      throw invalidTransaction(
        "standard-native transaction may contain at most one payer change output",
      );
    if (
      changeOutputs[0] &&
      !payerScripts.has(changeOutputs[0].scriptPublicKey)
    ) {
      throw invalidTransaction(
        "standard-native change output is not controlled by a verified payer input",
      );
    }

    return {
      transactionId,
      paymentOutput: {
        amount: merchant.output.value,
        scriptPublicKey: merchant.output.scriptPublicKey,
        address: request.payTo,
      },
      requestAuthorization,
      ...(finality ? { finality } : {}),
    };
  }

  async #trustedInput(
    input: SafeTransactionInput,
    network: NetworkId,
    acceptedCandidateSpendsInput: boolean,
    cache: TrustedInputReadCache,
  ): Promise<{ amount: string; scriptPublicKey: string }> {
    const transactionKey = input.transactionId.toLowerCase();
    let previousRead = cache.transactions.get(transactionKey);
    if (!previousRead) {
      previousRead = this.#client.getTransaction(transactionKey);
      cache.transactions.set(transactionKey, previousRead);
    }
    const previous = await previousRead;
    if (!previous?.is_accepted || !Array.isArray(previous.outputs)) {
      throw invalidTransaction(
        "standard-native input origin is not accepted chain state",
      );
    }
    const output =
      previous.outputs.find((candidate) => candidate.index === input.index) ??
      previous.outputs[input.index];
    if (
      !output ||
      output.amount === undefined ||
      typeof output.script_public_key !== "string"
    ) {
      throw invalidTransaction(
        "standard-native input origin output is missing",
      );
    }
    const trusted = {
      amount: String(output.amount),
      scriptPublicKey: normalizeRestScript(output.script_public_key),
    };
    if (acceptedCandidateSpendsInput) return trusted;
    const address = addressForScriptPublicKey(trusted.scriptPublicKey, network);
    let utxoRead = cache.utxosByAddress.get(address);
    if (!utxoRead) {
      utxoRead = this.#client.getUtxosForAddress(address);
      cache.utxosByAddress.set(address, utxoRead);
    }
    const unspent = (await utxoRead).some(
      (utxo) =>
        sameOutpoint(utxo.outpoint, {
          txid: input.transactionId,
          index: input.index,
        }) &&
        utxo.amount === trusted.amount &&
        utxo.scriptPublicKey === trusted.scriptPublicKey,
    );
    if (!unspent)
      throw invalidTransaction(
        "standard-native input is not currently unspent",
      );
    return trusted;
  }
}

export class NativeVoucherVerifier
  implements VoucherVerifier, BatchPresentationVerifier
{
  verifyVoucher(request: VoucherVerificationRequest): boolean {
    return verifyKaspaSchnorrDigest({
      digest: request.digest,
      signature: request.voucher.signature,
      publicKey: request.clientPublicKey,
    });
  }

  verifyPresentation(request: BatchPresentationVerificationRequest): boolean {
    return verifyKaspaSchnorrDigest({
      digest: request.digest,
      signature: request.signature,
      publicKey: request.clientPublicKey,
    });
  }
}

function verifyExactRequestAuthorization(
  request: ExactTransactionVerificationRequest,
  transactionId: Hash32Hex,
  publicKey: string,
  acceptedOnChain = false,
): ExactTransactionVerification["requestAuthorization"] {
  const authorization = request.authorization;
  if (
    authorization.version !== "kaspa-x402-exact-request-authorization-v2" ||
    !Number.isInteger(authorization.inputIndex) ||
    authorization.inputIndex < 0 ||
    !/^[0-9a-fA-F]{128}$/.test(authorization.signature)
  ) {
    throw invalidTransaction("exact request authorization is malformed");
  }
  const expiresAt = Date.parse(authorization.expiresAt);
  if (!Number.isFinite(expiresAt))
    throw invalidTransaction("exact request authorization expiry is invalid");
  if (expiresAt <= Date.now() &&
      !(request.allowExpiredAuthorizationForRecovery && acceptedOnChain &&
        request.profile === "standard-native"))
    throw invalidTransaction("exact request authorization has expired");
  const digest = exactRequestAuthorizationDigest({
    network: request.network,
    profile: request.profile,
    transactionId,
    paymentOutputIndex: request.paymentOutputIndex,
    amount: request.amount,
    payTo: request.payTo,
    payToScriptPublicKey: request.payToScriptPublicKey,
    paymentRequirementsHash: request.paymentRequirementsHash,
    requestHash: request.requestHash,
    paymentIdentifier: request.paymentIdentifier,
    challengeId: request.head?.challengeId,
    inputIndex: authorization.inputIndex,
    expiresAt: authorization.expiresAt,
  });
  if (
    authorization.digest.toLowerCase() !== digest ||
    !verifyKaspaSchnorrDigest({
      digest,
      signature: authorization.signature,
      publicKey,
    })
  ) {
    throw invalidTransaction(
      "exact request authorization signature is invalid",
    );
  }
  return {
    authorizationId: exactRequestAuthorizationId(authorization),
    digest,
    inputIndex: authorization.inputIndex,
    publicKey,
  };
}

function trustedInputReadCache(): TrustedInputReadCache {
  return {
    transactions: new Map(),
    utxosByAddress: new Map(),
  };
}

export class KaspaRestClient {
  /** Legacy REST authority is Testnet-10 only. Mainnet uses selected PNN authorities. */
  get network(): "kaspa:testnet-10" { return "kaspa:testnet-10"; }
  readonly #baseUrl: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;
  readonly #acceptanceTimeoutMs: number;
  readonly #acceptancePollMs: number;
  readonly #maxResponseBytes: number;
  readonly #maxUtxosPerAddress: number;

  constructor(
    baseUrl: string,
    options: {
      fetch?: FetchLike;
      timeoutMs?: number;
      acceptanceTimeoutMs?: number;
      acceptancePollMs?: number;
      maxResponseBytes?: number;
      maxUtxosPerAddress?: number;
      allowInsecureLoopback?: boolean;
    } = {},
  ) {
    const approved = trustedNodeUrl(baseUrl, "rest", options.allowInsecureLoopback);
    if (approved.search) throw new Error("Kaspa REST base URL must not contain a query");
    this.#baseUrl = approved.href.replace(/\/+$/, "");
    this.#fetch =
      options.fetch ?? ((input, init) => globalThis.fetch(input, init));
    this.#timeoutMs = options.timeoutMs ?? 8_000;
    this.#acceptanceTimeoutMs = options.acceptanceTimeoutMs ?? 60_000;
    this.#acceptancePollMs = options.acceptancePollMs ?? 1_000;
    this.#maxResponseBytes =
      options.maxResponseBytes ?? MAX_KASPA_REST_RESPONSE_BYTES;
    this.#maxUtxosPerAddress =
      options.maxUtxosPerAddress ?? MAX_KASPA_REST_UTXOS_PER_ADDRESS;
    if (
      !Number.isSafeInteger(this.#maxResponseBytes) ||
      this.#maxResponseBytes <= 0
    )
      throw new Error("maxResponseBytes must be a positive safe integer");
    if (
      !Number.isSafeInteger(this.#maxUtxosPerAddress) ||
      this.#maxUtxosPerAddress <= 0
    )
      throw new Error("maxUtxosPerAddress must be a positive safe integer");
  }

  async health(): Promise<{
    ok: true;
    networkName: string;
    virtualDaaScore: SompiString;
  }> {
    const blockdag = await this.#json<RestBlockdag>("/info/blockdag");
    if (blockdag.networkName !== "kaspa-testnet-10") {
      throw new KaspaX402Error(
        "invalid_kaspa_x402_network",
        `unexpected Kaspa REST network ${blockdag.networkName}`,
      );
    }
    return {
      ok: true,
      networkName: blockdag.networkName,
      virtualDaaScore: String(blockdag.virtualDaaScore),
    };
  }

  async getVirtualDaaScore(): Promise<SompiString> {
    return (await this.health()).virtualDaaScore;
  }

  async getUtxosForAddress(address: string): Promise<RestObservedUtxo[]> {
    const utxos = await this.#json<RestUtxo[]>(
      `/addresses/${encodeURIComponent(address)}/utxos`,
      { headers: { "cache-control": "no-cache" } },
    );
    if (!Array.isArray(utxos))
      throw invalidTransaction("Kaspa REST UTXO response must be an array");
    if (utxos.length > this.#maxUtxosPerAddress)
      throw invalidTransaction(
        `Kaspa REST UTXO response exceeds ${this.#maxUtxosPerAddress} entries`,
      );
    return utxos.map((utxo) => ({
      outpoint: {
        txid: String(utxo.outpoint.transactionId).toLowerCase(),
        index: Number(utxo.outpoint.index),
      },
      amount: String(utxo.utxoEntry.amount),
      scriptPublicKey: normalizeRestScript(
        utxo.utxoEntry.scriptPublicKey.scriptPublicKey,
      ),
      finality: "accepted",
      ...optionalCovenantId(
        utxo.utxoEntry.covenantId ?? utxo.utxoEntry.covenant_id,
      ),
    }));
  }

  async submitTransaction(transaction: PreparedTransaction): Promise<string> {
    const parsed = parseSafeTransactionArtifact(transaction);
    const result = await this.#json<RestSubmitTransactionResponse>(
      "/transactions",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          transaction: restSubmitTransactionFromSafe(parsed),
          allowOrphan: false,
        }),
      },
    );
    if (typeof result.error === "string" && result.error)
      throw invalidTransaction(
        `Kaspa REST rejected transaction: ${result.error}`,
      );
    if (
      typeof result.transactionId !== "string" ||
      !/^[0-9a-fA-F]{64}$/.test(result.transactionId)
    ) {
      throw invalidTransaction("Kaspa REST did not return a transaction id");
    }
    return result.transactionId.toLowerCase();
  }

  async getTransaction(transactionId: string): Promise<RestTransaction | null> {
    try {
      return await this.#json<RestTransaction>(
        `/transactions/${encodeURIComponent(transactionId.toLowerCase())}?inputs=true&outputs=true&resolve_previous_outpoints=no`,
        { headers: { "cache-control": "no-cache" } },
      );
    } catch (error) {
      if (error instanceof RestNotFoundError) return null;
      throw error;
    }
  }

  async waitForTransactionAccepted(
    transaction: SafeTransaction,
  ): Promise<RestTransaction> {
    const deadline = Date.now() + this.#acceptanceTimeoutMs;
    let last = "not checked";
    while (Date.now() <= deadline) {
      const accepted = await this.getTransaction(transaction.id);
      if (accepted?.is_accepted) {
        assertChainTransactionMatchesSafe(accepted, transaction);
        return accepted;
      }
      const acceptance = await this.#transactionAccepted(transaction.id);
      if (acceptance)
        last =
          "acceptance endpoint returned true before transaction details were indexed";
      else last = "transaction not accepted yet";
      await sleep(this.#acceptancePollMs);
    }
    throw invalidTransaction(
      `exact transaction did not reach accepted finality: ${last}`,
    );
  }

  async observeAcceptedUtxo(
    address: string,
    outpoint: FundingOutpoint,
  ): Promise<{
    utxo: RestObservedUtxo;
    transaction: RestTransaction;
    output: RestTransactionOutput;
    evidence: AcceptedTransactionEvidence;
  } | null> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await this.#chainCheckpoint();
      let observation:
        | {
            utxo: RestObservedUtxo;
            transaction: RestTransaction;
            output: RestTransactionOutput;
            evidence: AcceptedTransactionEvidence;
          }
        | null = null;
      let observationError: unknown;
      try {
        const [utxos, transaction] = await Promise.all([
          this.getUtxosForAddress(address),
          this.getTransaction(outpoint.txid),
        ]);
        const utxo = utxos.find((candidate) =>
          sameOutpoint(candidate.outpoint, outpoint),
        );
        if (utxo && transaction) {
          const output = transactionOutputAt(transaction, outpoint);
          if (!output) {
            throw invalidTransaction(
              "current covenant outpoint lacks accepted transaction output",
            );
          }
          observation = {
            utxo,
            transaction,
            output,
            evidence: await this.#acceptedEvidenceAtCheckpoint(
              transaction,
              before,
            ),
          };
        }
      } catch (error) {
        observationError = error;
      }
      const after = await this.#chainCheckpoint();
      if (sameChainCheckpoint(before, after)) {
        if (observationError) throw observationError;
        return observation;
      }
    }
    throw invalidTransaction(
      "Kaspa REST UTXO checkpoint changed during every bounded read",
    );
  }

  async acceptedTransactionEvidence(
    transactionId: string,
  ): Promise<AcceptedTransactionEvidence> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await this.#chainCheckpoint();
      let evidence: AcceptedTransactionEvidence | undefined;
      let observationError: unknown;
      try {
        const transaction = await this.getTransaction(transactionId);
        if (!transaction) {
          throw invalidTransaction("Kaspa REST transaction is unavailable");
        }
        evidence = await this.#acceptedEvidenceAtCheckpoint(
          transaction,
          before,
        );
      } catch (error) {
        observationError = error;
      }
      const after = await this.#chainCheckpoint();
      if (sameChainCheckpoint(before, after)) {
        if (observationError) throw observationError;
        return evidence!;
      }
    }
    throw invalidTransaction(
      "Kaspa REST transaction checkpoint changed during every bounded read",
    );
  }

  async #acceptedEvidenceAtCheckpoint(
    transaction: RestTransaction,
    checkpoint: ChainCheckpoint,
  ): Promise<AcceptedTransactionEvidence> {
    const acceptingBlockHash = hashValue(
      transaction.accepting_block_hash,
      "Kaspa REST accepting block hash",
    );
    const block = await this.#json<RestBlock>(
      `/blocks/${acceptingBlockHash}?includeTransactions=false`,
      { headers: { "cache-control": "no-cache" } },
    );
    const reportedHash = hashValue(
      block.verboseData?.hash,
      "Kaspa REST accepting block response hash",
    );
    if (
      reportedHash !== acceptingBlockHash ||
      block.verboseData?.isChainBlock !== true
    ) {
      throw invalidTransaction(
        "Kaspa REST accepting block is not a selected-chain block",
      );
    }
    const evidence = restAcceptedTransactionEvidence(transaction, checkpoint);
    const blockBlueScore = uintStringValue(
      block.header?.blueScore,
      "Kaspa REST accepting block blue score",
    );
    if (blockBlueScore !== evidence.acceptingBlockBlueScore) {
      throw invalidTransaction(
        "Kaspa REST accepting block score conflicts with transaction evidence",
      );
    }
    return evidence;
  }

  async #chainCheckpoint(): Promise<ChainCheckpoint> {
    const blockdag = await this.#json<RestBlockdag>("/info/blockdag");
    if (blockdag.networkName !== "kaspa-testnet-10") {
      throw invalidTransaction(
        `unexpected Kaspa REST network ${blockdag.networkName}`,
      );
    }
    const sink = hashValue(blockdag.sink, "Kaspa REST selected-chain sink");
    const block = await this.#json<RestBlock>(
      `/blocks/${sink}?includeTransactions=false`,
    );
    const reportedHash = block.verboseData?.hash;
    if (
      reportedHash !== undefined &&
      hashValue(reportedHash, "Kaspa REST checkpoint block hash") !== sink
    ) {
      throw invalidTransaction(
        "Kaspa REST checkpoint block does not match the selected-chain sink",
      );
    }
    if (
      block.verboseData?.isChainBlock !== undefined &&
      block.verboseData.isChainBlock !== true
    ) {
      throw invalidTransaction(
        "Kaspa REST checkpoint is not a selected-chain block",
      );
    }
    return {
      blockHash: sink,
      blueScore: uintStringValue(
        block.header?.blueScore,
        "Kaspa REST checkpoint blue score",
      ),
      daaScore: uintStringValue(
        block.header?.daaScore,
        "Kaspa REST checkpoint DAA score",
      ),
    };
  }

  async #transactionAccepted(transactionId: string): Promise<boolean> {
    const result = await this.#json<RestTxAcceptanceResponse[]>(
      "/transactions/acceptance",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({ transactionIds: [transactionId.toLowerCase()] }),
      },
    );
    return result.some(
      (entry) =>
        entry.transactionId?.toLowerCase() === transactionId.toLowerCase() &&
        entry.accepted === true,
    );
  }

  async #json<T>(path: string, init: RequestInit = {}): Promise<T> {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.#timeoutMs);
    try {
      const requestedUrl = `${this.#baseUrl}${path}`;
      const response = await this.#fetch(requestedUrl, {
        ...init,
        redirect: "error",
        headers: { accept: "application/json" },
        ...("headers" in init
          ? { headers: { accept: "application/json", ...init.headers } }
          : {}),
        signal: controller.signal,
      });
      if (response.status >= 300 && response.status < 400)
        throw invalidTransaction("Kaspa REST redirect is forbidden");
      if (response.redirected || !response.url || response.url !== requestedUrl)
        throw invalidTransaction("Kaspa REST response URL differs from the requested URL");
      if (response.status === 404) throw new RestNotFoundError(path);
      const text = await readBoundedResponseText(
        response,
        this.#maxResponseBytes,
      );
      const body = parseJson(text);
      if (!response.ok) {
        const detail =
          isRecord(body) && typeof body.error === "string"
            ? `: ${body.error}`
            : "";
        throw invalidTransaction(
          `Kaspa REST request failed: ${response.status}${detail}`,
        );
      }
      return body as T;
    } finally {
      clearTimeout(timeout);
    }
  }
}

class RestNotFoundError extends Error {}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    /^\d+$/.test(declaredLength) &&
    Number(declaredLength) > maxBytes
  ) {
    throw invalidTransaction(`Kaspa REST response exceeds ${maxBytes} bytes`);
  }
  if (!response.body) return "";

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      throw invalidTransaction(`Kaspa REST response exceeds ${maxBytes} bytes`);
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

type RestBlockdag = {
  networkName: string;
  virtualDaaScore: string | number;
  sink?: unknown;
};

type RestBlock = {
  header?: {
    blueScore?: unknown;
    daaScore?: unknown;
  };
  verboseData?: {
    hash?: unknown;
    selectedParentHash?: unknown;
    isChainBlock?: unknown;
  };
};

export type RestObservedUtxo = {
  outpoint: FundingOutpoint;
  amount: SompiString;
  scriptPublicKey: string;
  covenantId?: Hash32Hex;
};

type RestUtxo = {
  outpoint: {
    transactionId: string;
    index: number;
  };
  utxoEntry: {
    amount: string;
    scriptPublicKey: {
      scriptPublicKey: string;
    };
    covenantId?: string | null;
    covenant_id?: string | null;
  };
};

type RestSubmitTransactionResponse = {
  transactionId?: string;
  error?: string;
};

type RestTxAcceptanceResponse = {
  transactionId?: string;
  accepted: boolean;
};

export type RestTransaction = {
  transaction_id?: string;
  version?: number;
  lock_time?: string | number | null;
  subnetwork_id?: string | null;
  gas?: string | number | null;
  payload?: string | null;
  is_accepted?: boolean;
  accepting_block_hash?: unknown;
  accepting_block_blue_score?: unknown;
  inputs?: RestTransactionInput[];
  outputs?: RestTransactionOutput[];
};

export type RestTransactionInput = {
  previous_outpoint_hash?: string;
  previous_outpoint_index?: string | number;
  signature_script?: string;
  sequence?: string | number | null;
  sig_op_count?: string | number;
  compute_budget?: string | number | null;
  covenant_id?: string | null;
  covenantId?: string | null;
};

export type RestTransactionOutput = {
  index?: number;
  amount?: string | number;
  script_public_key?: string;
  covenant_authorizing_input?: string | number | null;
  covenant_id?: string | null;
  covenant?: {
    authorizingInput?: string | number;
    covenantId?: string;
  } | null;
};

export type SafeTransaction = {
  id: string;
  version: number;
  inputs: SafeTransactionInput[];
  outputs: SafeTransactionOutput[];
  lockTime?: string;
  subnetworkId?: string;
  gas?: string;
  payload?: string;
  storageMass?: string;
};

export type SafeTransactionInput = {
  transactionId: string;
  index: number;
  sequence: string;
  sigOpCount: number;
  computeBudget?: number;
  signatureScript: string;
  utxo: {
    amount: string;
    scriptPublicKey: string;
  };
};

type SafeTransactionOutput = {
  value: string;
  scriptPublicKey: string;
  covenant: null;
};

type PnnPaymentEvidence = {
  address: string;
  outputIndex: number;
  amount: string;
  scriptPublicKey: string;
};

export type PnnUtxo = {
  outpoint: FundingOutpoint;
  amount: string;
  scriptPublicKey: string;
  covenantId: string | null;
  blockDaaScore?: string;
};

type PnnSelectedChain = {
  removedChainBlockHashes: Hash32Hex[];
  addedChainBlocks: Array<{
    blockHash: Hash32Hex;
    header: Record<string, unknown>;
    transactions: unknown[];
  }>;
};

function pnnPaymentEvidence(
  transaction: SafeTransaction,
  book: ScriptAddressBook,
): PnnPaymentEvidence {
  for (
    let outputIndex = 0;
    outputIndex < transaction.outputs.length;
    outputIndex += 1
  ) {
    const output = transaction.outputs[outputIndex];
    const address = book.addressForScriptPublicKey(output.scriptPublicKey);
    if (address) {
      return {
        address,
        outputIndex,
        amount: output.value,
        scriptPublicKey: output.scriptPublicKey,
      };
    }
  }
  throw invalidTransaction(
    "exact transaction artifact does not pay a known gateway address",
  );
}

function pnnUtxo(entry: unknown): PnnUtxo {
  if (!isRecord(entry))
    throw invalidTransaction("Kaspa PNN UTXO entry is not an object");
  const raw = isRecord(entry.entry) ? entry.entry : entry;
  const utxoEntry = isRecord(raw.utxoEntry)
    ? raw.utxoEntry
    : isRecord(raw.utxo)
      ? raw.utxo
      : raw;
  const outpoint = isRecord(raw.outpoint)
    ? raw.outpoint
    : isRecord(entry.outpoint)
      ? entry.outpoint
      : undefined;
  if (!outpoint)
    throw invalidTransaction("Kaspa PNN UTXO entry is missing outpoint");
  return {
    outpoint: {
      txid: hashValue(outpoint.transactionId, "Kaspa PNN UTXO transactionId"),
      index: uint32Value(outpoint.index, "Kaspa PNN UTXO index"),
    },
    amount: uintStringValue(
      utxoEntry.amount ?? raw.amount ?? entry.amount,
      "Kaspa PNN UTXO amount",
    ),
    scriptPublicKey: serializeSdkScriptPublicKey(
      utxoEntry.scriptPublicKey ?? raw.scriptPublicKey ?? entry.scriptPublicKey,
    ),
    covenantId: normalizeOptionalCovenantId(utxoEntry.covenantId ?? utxoEntry.covenant_id) ?? null,
    ...(utxoEntry.blockDaaScore !== undefined ? { blockDaaScore: uintStringValue(utxoEntry.blockDaaScore, "PNN UTXO DAA score") } : {}),
  };
}

async function pnnChainCheckpoint(
  rpc: PnnRpc,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<ChainCheckpoint> {
  signal?.throwIfAborted();
  const rawInfo = await withTimeout(
    rpc.getBlockDagInfo!(),
    timeoutMs,
    "pnn getBlockDagInfo",
  );
  signal?.throwIfAborted();
  const info = unwrapRecord(rawInfo, "blockDagInfo");
  const sink = hashValue(info.sink, "Kaspa PNN selected-chain sink");
  const rawBlock = await withTimeout(
    rpc.getBlock!({ hash: sink, includeTransactions: false }),
    timeoutMs,
    "pnn getBlock checkpoint",
  );
  signal?.throwIfAborted();
  const block = unwrapRecord(rawBlock, "block");
  const header = requiredRecord(
    block.header,
    "Kaspa PNN checkpoint block header",
  );
  const verbose = isRecord(block.verboseData) ? block.verboseData : undefined;
  const reportedHash = header.hash ?? verbose?.hash;
  if (
    reportedHash !== undefined &&
    hashValue(reportedHash, "Kaspa PNN checkpoint block hash") !== sink
  ) {
    throw invalidTransaction(
      "Kaspa PNN checkpoint block does not match the selected-chain sink",
    );
  }
  return {
    blockHash: sink,
    blueScore: uintStringValue(
      header.blueScore,
      "Kaspa PNN checkpoint blue score",
    ),
    daaScore: uintStringValue(
      header.daaScore,
      "Kaspa PNN checkpoint DAA score",
    ),
  };
}

class PnnCheckpointMovedError extends KaspaX402Error {
  constructor(label: string) {
    super("invalid_kaspa_transaction", `Kaspa PNN ${label} is not the expected selected-chain block`);
  }
}

class PnnOriginCheckpointRemovedError extends KaspaX402Error {
  constructor() {
    super("invalid_kaspa_transaction", "PNN origin checkpoint left the selected chain");
  }
}

async function pnnRecoverSelectedAncestor(
  rpc: PnnRpc,
  origin: ChainCheckpoint,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<ChainCheckpoint> {
  let hash = origin.blockHash;
  const seen = new Set<string>();
  for (let depth = 0; depth < 32; depth += 1) {
    signal.throwIfAborted();
    if (seen.has(hash)) throw invalidTransaction("PNN origin ancestry repeats a block");
    seen.add(hash);
    const raw = await withTimeout(rpc.getBlock!({ hash, includeTransactions: false }), timeoutMs,
      "pnn read removed origin ancestry");
    signal.throwIfAborted();
    try {
      const checkpoint = pnnSelectedBlockCheckpoint(raw, hash, "origin ancestor");
      if (depth === 0) throw invalidTransaction("PNN origin removal conflicts with its selected status");
      if (BigInt(checkpoint.daaScore) >= BigInt(origin.daaScore) ||
        BigInt(checkpoint.blueScore) >= BigInt(origin.blueScore))
        throw invalidTransaction("PNN recovered origin is not older than the removed checkpoint");
      return checkpoint;
    } catch (error) {
      if (!(error instanceof PnnCheckpointMovedError)) throw error;
    }
    const block = unwrapRecord(raw, "block");
    if (depth === 0) {
      const header = requiredRecord(block.header, "PNN removed origin header");
      if (uintStringValue(header.daaScore, "PNN removed origin DAA score") !== origin.daaScore ||
        uintStringValue(header.blueScore, "PNN removed origin blue score") !== origin.blueScore)
        throw invalidTransaction("PNN removed origin conflicts with the saved checkpoint");
    }
    const verbose = requiredRecord(block.verboseData ?? block.verbose_data, "PNN removed origin data");
    hash = hashValue(verbose.selectedParentHash ?? verbose.selected_parent_hash, "PNN removed origin selected parent");
  }
  throw invalidTransaction("PNN removed origin ancestry exceeds the recovery limit");
}

async function retryPnnCheckpointRead<T>(
  signal: AbortSignal,
  read: () => Promise<T>,
): Promise<T> {
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      return await read();
    } catch (error) {
      if (!(error instanceof PnnCheckpointMovedError) || attempt === 3)
        throw error;
    }
  }
}

function pnnSelectedBlockCheckpoint(
  rawBlock: unknown,
  expectedHash: string,
  label: string,
): ChainCheckpoint {
  const block = unwrapRecord(rawBlock, "block");
  const header = requiredRecord(
    block.header,
    `Kaspa PNN ${label} header`,
  );
  const verbose = requiredRecord(
    block.verboseData ?? block.verbose_data,
    `Kaspa PNN ${label} verbose data`,
  );
  const blockHash = hashValue(
    header.hash ?? verbose.hash,
    `Kaspa PNN ${label} hash`,
  );
  if (blockHash === expectedHash.toLowerCase() &&
      (verbose.isChainBlock ?? verbose.is_chain_block) === false) {
    throw new PnnCheckpointMovedError(label);
  }
  if (
    blockHash !== expectedHash.toLowerCase() ||
    (verbose.isChainBlock ?? verbose.is_chain_block) !== true
  ) {
    throw invalidTransaction(
      `Kaspa PNN ${label} is not the expected selected-chain block`,
    );
  }
  return {
    blockHash,
    blueScore: uintStringValue(
      header.blueScore ?? header.blue_score,
      `Kaspa PNN ${label} blue score`,
    ),
    daaScore: uintStringValue(
      header.daaScore ?? header.daa_score,
      `Kaspa PNN ${label} DAA score`,
    ),
  };
}

/** Trim unrelated later transaction bodies at the node, before WebSocket
 * delivery. This RPC option is a blue-score range filter, NOT confirmation
 * depth; the separate Low traversal still proves selected-parent depth.
 * Rusty Kaspa strips distance <= minConfirmationCount, hence the minus one.
 * A moving tip may append a few blocks; transport/cumulative caps still apply. */
async function pnnAcceptanceRangeFilter(rpc: PnnRpc, acceptingBlueScore: string,
  timeoutMs: number, signal?: AbortSignal): Promise<number> {
  // Refresh after the position traversal: using its earlier tip can include
  // many new transaction bodies on a slow connection.
  const tip = await pnnChainCheckpoint(rpc, timeoutMs, signal);
  const delta = BigInt(tip.blueScore) - BigInt(acceptingBlueScore);
  if (delta < 0n) throw invalidTransaction("PNN accepting block exceeds the checkpoint");
  const filter = delta > 0n ? delta - 1n : 0n;
  if (filter > BigInt(Number.MAX_SAFE_INTEGER)) throw invalidTransaction("PNN acceptance range exceeds the safe RPC filter");
  return Number(filter);
}

async function pnnSelectedChainFromCheckpoint(
  rpc: PnnRpc,
  initialHash: Hash32Hex,
  minConfirmationCount: number,
  timeoutMs: number,
  dataVerbosityLevel: "Low" | "High" | "Full",
  stopAfterBlockHash?: Hash32Hex,
  maxRemovedBlocks?: number,
  signal?: AbortSignal,
): Promise<PnnSelectedChain> {
  signal?.throwIfAborted();
  if (initialHash === stopAfterBlockHash) {
    return { removedChainBlockHashes: [], addedChainBlocks: [] };
  }
  if (
    !Number.isSafeInteger(minConfirmationCount) ||
    minConfirmationCount < 0
  ) {
    throw invalidTransaction("Kaspa PNN confirmation threshold is invalid");
  }
  const removedChainBlockHashes: Hash32Hex[] = [];
  const addedChainBlocks: PnnSelectedChain["addedChainBlocks"] = [];
  const seenRemoved = new Set<string>();
  const seenAdded = new Set<string>();
  let responseBytes = 0;
  let startHash = initialHash;
  for (let page = 0; page < 64; page += 1) {
    signal?.throwIfAborted();
    const raw = await withTimeout(
      rpc.getVirtualChainFromBlockV2!({
        startHash,
        dataVerbosityLevel,
        minConfirmationCount,
      }),
      timeoutMs,
      "pnn getVirtualChainFromBlockV2",
    );
    signal?.throwIfAborted();
    let encodedRaw: string | undefined;
    try {
      encodedRaw = JSON.stringify(raw);
    } catch {
      throw invalidTransaction(
        "Kaspa PNN selected-chain response is not serializable",
      );
    }
    if (encodedRaw === undefined) {
      throw invalidTransaction(
        "Kaspa PNN selected-chain response is not serializable",
      );
    }
    responseBytes += new TextEncoder().encode(encodedRaw).byteLength;
    if (responseBytes > MAX_PNN_SELECTED_CHAIN_BYTES) {
      throw invalidTransaction(
        "Kaspa PNN selected-chain response exceeds the cumulative byte limit",
      );
    }
    const response = unwrapRecord(raw, "virtualChainFromBlockV2Response");
    const removedValues = optionalArray(
      response.removedChainBlockHashes,
      "Kaspa PNN removed-chain blocks",
    );
    if (maxRemovedBlocks !== undefined &&
      removedChainBlockHashes.length + removedValues.length > maxRemovedBlocks) {
      throw invalidTransaction("PNN selected-chain removed block count exceeds the limit");
    }
    const removed = removedValues.map((value) => hashValue(value, "Kaspa PNN removed-chain block"));
    const added = optionalArray(
      response.addedChainBlockHashes,
      "Kaspa PNN added-chain blocks",
    ).map((value) => hashValue(value, "Kaspa PNN added-chain block"));
    const accepted = optionalArray(
      response.chainBlockAcceptedTransactions,
      "Kaspa PNN accepted-transaction blocks",
    );
    if (accepted.length !== added.length) {
      throw invalidTransaction(
        "Kaspa PNN selected-chain V2 block data is incomplete",
      );
    }
    const pageRemoved: Hash32Hex[] = [];
    const pageAdded: PnnSelectedChain["addedChainBlocks"] = [];
    for (const hash of removed) {
      if (seenRemoved.has(hash)) {
        throw invalidTransaction("Kaspa PNN repeats a removed-chain block");
      }
      seenRemoved.add(hash);
      pageRemoved.push(hash);
    }
    for (let index = 0; index < added.length; index += 1) {
      const blockHash = added[index]!;
      if (seenAdded.has(blockHash)) {
        throw invalidTransaction("Kaspa PNN repeats an added-chain block");
      }
      seenAdded.add(blockHash);
      const blockData = requiredRecord(
        accepted[index],
        "Kaspa PNN accepted-transaction block",
      );
      const header = requiredRecord(
        blockData.chainBlockHeader,
        "Kaspa PNN accepted-transaction block header",
      );
      const reportedHeaderHash =
        header.hash ?? header.blockHash ?? header.block_hash;
      if (
        reportedHeaderHash !== undefined &&
        hashValue(reportedHeaderHash, "Kaspa PNN accepted block header hash") !==
          blockHash
      ) {
        throw invalidTransaction(
          "Kaspa PNN accepted-transaction block header does not match its added-chain hash",
        );
      }
      pageAdded.push({
        blockHash,
        header,
        transactions: optionalArray(
          blockData.acceptedTransactions,
          "Kaspa PNN accepted transactions",
        ),
      });
      if (stopAfterBlockHash === blockHash) {
        removedChainBlockHashes.push(...pageRemoved);
        addedChainBlocks.push(...pageAdded);
        return { removedChainBlockHashes, addedChainBlocks };
      }
    }
    removedChainBlockHashes.push(...pageRemoved);
    addedChainBlocks.push(...pageAdded);
    if (stopAfterBlockHash && seenAdded.has(stopAfterBlockHash)) {
      return { removedChainBlockHashes, addedChainBlocks };
    }
    if (added.length === 0) {
      if (stopAfterBlockHash && !seenAdded.has(stopAfterBlockHash)) {
        throw invalidTransaction("PNN selected-chain data ended before the pinned checkpoint");
      }
      return { removedChainBlockHashes, addedChainBlocks };
    }
    if (addedChainBlocks.length > 4_096) {
      throw invalidTransaction(
        "Kaspa PNN selected-chain response exceeds the block limit",
      );
    }
    startHash = added.at(-1)!;
  }
  throw invalidTransaction("Kaspa PNN selected-chain response did not converge");
}

/** V2 Low still contains signature scripts and output bodies. Use V1 hash/ID
 * pages to count selected-parent positions without downloading those bodies. */
async function pnnSelectedChainPositions(rpc: PnnRpc, initialHash: string,
  stopHash: string, timeoutMs: number, signal?: AbortSignal): Promise<{
    removedChainBlockHashes: string[];
    addedChainBlocks: { blockHash: string; transactionIds: string[] }[];
  }> {
  const removedChainBlockHashes: string[] = [];
  const addedChainBlocks: { blockHash: string; transactionIds: string[] }[] = [];
  const seenAdded = new Set<string>();
  const seenRemoved = new Set<string>();
  let startHash = initialHash;
  let bytes = 0;
  for (let page = 0; page < 64; page++) {
    signal?.throwIfAborted();
    const raw = await withTimeout(rpc.getVirtualChainFromBlock!({ startHash,
      includeAcceptedTransactionIds: true, minConfirmationCount: 0 }), timeoutMs, "pnn selected-chain positions");
    signal?.throwIfAborted();
    bytes += new TextEncoder().encode(JSON.stringify(raw)).byteLength;
    if (bytes > MAX_PNN_SELECTED_CHAIN_BYTES) throw invalidTransaction("PNN selected-chain positions exceed the byte limit");
    const response = unwrapRecord(raw, "virtualChainFromBlockResponse");
    for (const value of optionalArray(response.removedChainBlockHashes, "PNN removed chain blocks")) {
      const hash = hashValue(value, "PNN removed chain block");
      if (seenRemoved.has(hash) || seenRemoved.size >= 4096) throw invalidTransaction("PNN removed-chain positions repeat or exceed the block limit");
      seenRemoved.add(hash); removedChainBlockHashes.push(hash);
    }
    const added = optionalArray(response.addedChainBlockHashes, "PNN added chain blocks")
      .map(value => hashValue(value, "PNN added chain block"));
    const ids = new Map<string, string[]>();
    for (const item of optionalArray(response.acceptedTransactionIds, "PNN accepted transaction ID blocks")) {
      const block = requiredRecord(item, "PNN accepted transaction ID block");
      const hash = hashValue(block.acceptingBlockHash, "PNN accepting block hash");
      if (!added.includes(hash) || ids.has(hash)) throw invalidTransaction("PNN acceptance IDs do not match unique added-chain blocks");
      ids.set(hash, optionalArray(block.acceptedTransactionIds, "PNN accepted transaction IDs")
        .map(value => hashValue(value, "PNN accepted transaction ID")));
    }
    for (const blockHash of added) {
      if (seenAdded.has(blockHash) || seenAdded.size >= 4096) throw invalidTransaction("PNN selected-chain positions repeat or exceed the block limit");
      seenAdded.add(blockHash); addedChainBlocks.push({ blockHash, transactionIds: ids.get(blockHash) ?? [] });
      if (blockHash === stopHash) return { removedChainBlockHashes, addedChainBlocks };
    }
    // The captured tip can leave the chain before the positions page arrives.
    // Confirm that change before restarting the proof from a new tip.
    const pinned = await withTimeout(
      rpc.getBlock!({ hash: stopHash, includeTransactions: false }),
      timeoutMs,
      "pnn recheck selected-chain position checkpoint",
    );
    signal?.throwIfAborted();
    pnnSelectedBlockCheckpoint(pinned, stopHash, "selected-chain position checkpoint");
    if (!added.length) throw invalidTransaction("PNN selected-chain positions ended before the pinned checkpoint");
    startHash = added.at(-1)!;
  }
  throw invalidTransaction("PNN selected-chain position traversal did not converge");
}

/** Locate acceptance using small ID lists before requesting covenant details. */
async function pnnFindAcceptingBlock(rpc: PnnRpc, transactionId: string, initialHash: string, timeoutMs: number, signal?: AbortSignal): Promise<string | null> {
  let startHash = initialHash;
  const seen = new Set<string>();
  let bytes = 0;
  for (let page = 0; page < 64; page++) {
    signal?.throwIfAborted();
    const raw = await withTimeout(rpc.getVirtualChainFromBlock!({ startHash,
      includeAcceptedTransactionIds: true, minConfirmationCount: 0 }), timeoutMs, "pnn locate hash-chain acceptance");
    signal?.throwIfAborted();
    bytes += new TextEncoder().encode(JSON.stringify(raw)).byteLength;
    if (bytes > MAX_PNN_SELECTED_CHAIN_BYTES) throw invalidTransaction("PNN acceptance ID lists exceed the byte limit");
    const response = unwrapRecord(raw, "virtualChainFromBlockResponse");
    const removed = optionalArray(response.removedChainBlockHashes, "PNN removed chain blocks")
      .map(value => hashValue(value, "PNN removed chain block"));
    if (removed.includes(initialHash)) throw new PnnOriginCheckpointRemovedError();
    const added = optionalArray(response.addedChainBlockHashes, "PNN added chain blocks")
      .map(value => hashValue(value, "PNN added chain block"));
    for (const hash of added) {
      if (seen.has(hash) || seen.size >= 4096) throw invalidTransaction("PNN acceptance traversal repeats or exceeds the block limit");
      seen.add(hash);
    }
    for (const item of optionalArray(response.acceptedTransactionIds, "PNN accepted transaction ID blocks")) {
      const block = requiredRecord(item, "PNN accepted transaction ID block");
      const hash = hashValue(block.acceptingBlockHash, "PNN accepting block hash");
      if (!added.includes(hash)) throw invalidTransaction("PNN accepting block is missing from the chain update");
      const ids = optionalArray(block.acceptedTransactionIds, "PNN accepted transaction IDs")
        .map(value => hashValue(value, "PNN accepted transaction ID"));
      if (ids.includes(transactionId)) return hash;
    }
    if (added.length === 0) return null;
    startHash = added.at(-1)!;
  }
  throw invalidTransaction("PNN acceptance ID traversal did not converge");
}

function covenantUpdateFromPnnSelection(
  request: Parameters<ServerChainProvider["discoverCovenantLineage"]>[0],
  selected: PnnSelectedChain,
  checkpoint: ChainCheckpoint,
): CovenantSelectedChainUpdate {
  let working = applyCovenantSelectedChainUpdate(request.lineage, {
    fromCheckpoint: request.lineage.checkpoint,
    checkpoint,
    continuity: "complete",
    removedChainBlockHashes: selected.removedChainBlockHashes,
    addedChainBlocks: [],
  });
  const addedChainBlocks: CovenantSelectedChainUpdate["addedChainBlocks"] = [];
  for (const [position, block] of selected.addedChainBlocks.entries()) {
    // The ordered V2 selected-chain response ends at the pinned checkpoint.
    // Rusty Kaspa 2.1.0's V2 minConfirmationCount filter uses blue-score
    // distance, so it cannot measure selected-parent confirmation depth.
    const confirmationCount = selected.addedChainBlocks.length - position;
    const acceptingBlockBlueScore = uintStringValue(
      block.header.blueScore,
      "Kaspa PNN accepting block blue score",
    );
    if (BigInt(acceptingBlockBlueScore) > BigInt(checkpoint.blueScore)) {
      throw invalidTransaction(
        "Kaspa PNN accepting block exceeds the durable checkpoint blue score",
      );
    }
    const transitions: CovenantLineageTransition[] = [];
    let head = working.currentHead;
    let genesisAcceptance: AcceptedTransactionEvidence | undefined;
    for (const transaction of block.transactions) {
      const transactionId = pnnAcceptedTransactionId(transaction);
      if (
        transactionId ===
        request.lineage.manifest.genesis.transactionId.toLowerCase()
      ) {
        assertPnnLineageDepth(confirmationCount, request.minConfirmationCount);
        genesisAcceptance = {
          status: "accepted",
          transactionId,
          acceptingBlockHash: block.blockHash,
          acceptingBlockBlueScore,
          confirmationCount,
          checkpoint: structuredClone(checkpoint),
        };
        continue;
      }
      const transition = pnnCovenantTransition(
        transaction,
        head,
        request.covenantId,
        request.templateId,
        block.blockHash,
        acceptingBlockBlueScore,
        confirmationCount,
        checkpoint,
      );
      if (!transition) continue;
      assertPnnLineageDepth(confirmationCount, request.minConfirmationCount);
      transitions.push(transition);
      head = transition.successor
        ? {
            outpoint: structuredClone(transition.successor.outpoint),
            scriptPublicKey: transition.successor.scriptPublicKey,
            value: transition.successor.value,
            claimedCumulativeAmount:
              transition.successor.claimedCumulativeAmount,
          }
        : null;
    }
    if (transitions.length === 0 && !genesisAcceptance) continue;
    const added = {
      blockHash: block.blockHash,
      ...(genesisAcceptance ? { genesisAcceptance } : {}),
      transitions,
    };
    working = applyCovenantSelectedChainUpdate(working, {
      fromCheckpoint: working.checkpoint,
      checkpoint,
      continuity: "complete",
      removedChainBlockHashes: [],
      addedChainBlocks: [added],
    });
    addedChainBlocks.push(added);
  }
  return {
    fromCheckpoint: request.lineage.checkpoint,
    checkpoint,
    continuity: "complete",
    removedChainBlockHashes: selected.removedChainBlockHashes,
    addedChainBlocks,
  };
}

function assertPnnLineageDepth(measured: number, required: number): void {
  if (measured < required) {
    throw invalidTransaction("PNN covenant transition has not reached the required selected-chain depth");
  }
}

function pnnCovenantTransition(
  rawTransaction: unknown,
  head: NonNullable<
    Parameters<ServerChainProvider["discoverCovenantLineage"]>[0]["lineage"]["currentHead"]
  > | null,
  covenantId: Hash32Hex,
  templateId: "kaspa-x402-escrow-v5",
  acceptingBlockHash: Hash32Hex,
  acceptingBlockBlueScore: string,
  confirmationCount: number,
  checkpoint: ChainCheckpoint,
): CovenantLineageTransition | undefined {
  const transaction = unwrapRecord(rawTransaction, "transaction");
  const transactionId = pnnAcceptedTransactionId(rawTransaction);
  const inputs = optionalArray(
    transaction.inputs,
    "Kaspa PNN transaction inputs",
  );
  const outputs = optionalArray(
    transaction.outputs,
    "Kaspa PNN transaction outputs",
  );
  const inputRecords = inputs
    .map((input, index) => ({
      index,
      input: requiredRecord(input, "Kaspa PNN transaction input"),
    }));
  const covenantInputs = inputRecords
    .filter(({ input }) => pnnInputCovenantId(input) === covenantId);
  const targetOutputs = outputs
    .map((output, index) => ({
      index,
      output: requiredRecord(output, "Kaspa PNN transaction output"),
    }))
    .filter(({ output }) => pnnOutputCovenant(output)?.covenantId === covenantId);
  const headSpends =
    head === null
      ? []
      : inputRecords.filter(({ input }) => {
          const outpoint = pnnOptionalInputOutpoint(input);
          return outpoint !== undefined && sameOutpoint(outpoint, head.outpoint);
        });
  if (covenantInputs.length === 0) {
    if (headSpends.length > 0) {
      throw invalidTransaction(
        "Kaspa PNN lineage spends the durable predecessor without the expected covenant identity",
      );
    }
    if (targetOutputs.length > 0) {
      throw invalidTransaction(
        "Kaspa PNN lineage contains an unauthorized covenant successor",
      );
    }
    return undefined;
  }
  if (covenantInputs.length !== 1 || head === null) {
    throw invalidTransaction(
      "Kaspa PNN lineage contains a branching covenant spend",
    );
  }
  if (headSpends.length !== 1 || headSpends[0]!.index !== covenantInputs[0]!.index) {
    throw invalidTransaction(
      "Kaspa PNN lineage contains an inconsistent durable predecessor spend",
    );
  }
  const covenantInput = covenantInputs[0]!;
  const spentOutpoint = pnnInputOutpoint(covenantInput.input);
  if (!sameOutpoint(spentOutpoint, head.outpoint)) {
    throw invalidTransaction(
      "Kaspa PNN lineage spend is missing the unique durable predecessor",
    );
  }
  const acceptance: AcceptedTransactionEvidence = {
    status: "accepted",
    transactionId,
    acceptingBlockHash,
    acceptingBlockBlueScore,
    confirmationCount,
    checkpoint: structuredClone(checkpoint),
  };
  if (targetOutputs.length === 0) {
    if (outputs.length !== 1) {
      throw invalidTransaction(
        "Kaspa PNN terminal covenant spend has ambiguous outputs",
      );
    }
    const terminal = requiredRecord(
      outputs[0],
      "Kaspa PNN terminal transaction output",
    );
    if (pnnOutputCovenant(terminal)) {
      throw invalidTransaction(
        "Kaspa PNN terminal covenant spend changes covenant identity",
      );
    }
    return {
      kind: "refund",
      covenantId,
      templateId,
      consumedOutpoint: spentOutpoint,
      transactionId,
      authorizedSuccessorCount: 0,
      successor: null,
      terminalOutput: {
        index: 0,
        scriptPublicKey: serializeSdkScriptPublicKey(
          terminal.scriptPublicKey,
        ),
        value: uintStringValue(
          terminal.value ?? terminal.amount,
          "Kaspa PNN terminal output value",
        ),
      },
      acceptance,
    };
  }
  if (targetOutputs.length !== 1) {
    throw invalidTransaction(
      "Kaspa PNN lineage contains ambiguous covenant successors",
    );
  }
  const target = targetOutputs[0]!;
  const binding = pnnOutputCovenant(target.output)!;
  if (binding.authorizingInput !== covenantInput.index) {
    throw invalidTransaction(
      "Kaspa PNN covenant successor has the wrong authorizing input",
    );
  }
  const successorValue = uintStringValue(
    target.output.value ?? target.output.amount,
    "Kaspa PNN covenant successor value",
  );
  const priorValue = BigInt(head.value);
  const nextValue = BigInt(successorValue);
  if (nextValue === priorValue) {
    throw invalidTransaction(
      "Kaspa PNN covenant successor does not change escrow value",
    );
  }
  const kind = nextValue > priorValue ? "top-up" : "claim";
  const claimedCumulativeAmount =
    kind === "top-up"
      ? head.claimedCumulativeAmount
      : (BigInt(head.claimedCumulativeAmount) + priorValue - nextValue).toString();
  return {
    kind,
    covenantId,
    templateId,
    consumedOutpoint: spentOutpoint,
    transactionId,
    authorizedSuccessorCount: 1,
    successor: {
      covenantId,
      authorizingInput: covenantInput.index,
      outpoint: { txid: transactionId, index: target.index },
      scriptPublicKey: serializeSdkScriptPublicKey(
        target.output.scriptPublicKey,
      ),
      value: successorValue,
      claimedCumulativeAmount,
    },
    terminalOutput: null,
    acceptance,
  };
}

export function pnnAcceptedTransactionId(rawTransaction: unknown): Hash32Hex {
  const transaction = unwrapRecord(rawTransaction, "transaction");
  const verbose = isRecord(transaction.verboseData)
    ? transaction.verboseData
    : isRecord(transaction.verbose_data)
      ? transaction.verbose_data
      : undefined;
  return hashValue(
    verbose?.transactionId ??
      verbose?.transaction_id ??
      transaction.transactionId ??
      transaction.transaction_id ??
      transaction.id,
    "Kaspa PNN accepted transaction id",
  );
}

export function pnnInputCovenantId(
  input: Record<string, unknown>,
): Hash32Hex | undefined {
  const verbose = isRecord(input.verboseData)
    ? input.verboseData
    : isRecord(input.verbose_data)
      ? input.verbose_data
      : undefined;
  const utxoEntry = isRecord(verbose?.utxoEntry)
    ? verbose.utxoEntry
    : isRecord(verbose?.utxo_entry)
      ? verbose.utxo_entry
      : undefined;
  const flattened = normalizeOptionalCovenantId(
    input.covenantId ?? input.covenant_id,
  );
  const nested = normalizeOptionalCovenantId(
    utxoEntry?.covenantId ?? utxoEntry?.covenant_id,
  );
  if (flattened && nested && flattened !== nested) {
    throw invalidTransaction(
      "Kaspa PNN covenant input contains conflicting identity aliases",
    );
  }
  return nested ?? flattened;
}

export function pnnInputOutpoint(input: Record<string, unknown>): FundingOutpoint {
  const outpoint = requiredRecord(
    input.previousOutpoint ?? input.previous_outpoint,
    "Kaspa PNN covenant input outpoint",
  );
  return {
    txid: hashValue(
      outpoint.transactionId ?? outpoint.transaction_id,
      "Kaspa PNN covenant input transaction id",
    ),
    index: uint32Value(
      outpoint.index,
      "Kaspa PNN covenant input output index",
    ),
  };
}

function pnnOptionalInputOutpoint(
  input: Record<string, unknown>,
): FundingOutpoint | undefined {
  const value = input.previousOutpoint ?? input.previous_outpoint;
  if (value === undefined || value === null) return undefined;
  return pnnInputOutpoint(input);
}

export function pnnOutputCovenant(
  output: Record<string, unknown>,
): { covenantId: Hash32Hex; authorizingInput: number } | undefined {
  const nested = isRecord(output.covenant) ? output.covenant : undefined;
  const covenantId = normalizeOptionalCovenantId(
    nested?.covenantId ?? output.covenantId ?? output.covenant_id,
  );
  if (!covenantId) return undefined;
  const authorizingInput = uint32Value(
    nested?.authorizingInput ??
      output.covenantAuthorizingInput ??
      output.covenant_authorizing_input,
    "Kaspa PNN covenant authorizing input",
  );
  return { covenantId, authorizingInput };
}

export function unwrapRecord(value: unknown, wrapper: string): Record<string, unknown> {
  const record = requiredRecord(value, `Kaspa PNN ${wrapper} response`);
  return isRecord(record[wrapper]) ? record[wrapper] : record;
}

export function requiredRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw invalidTransaction(`${label} is not an object`);
  return value;
}

export function optionalArray(value: unknown, label: string): unknown[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw invalidTransaction(`${label} is not an array`);
  return value;
}

function sameChainCheckpoint(
  left: ChainCheckpoint,
  right: ChainCheckpoint,
): boolean {
  return (
    left.blockHash === right.blockHash &&
    left.blueScore === right.blueScore &&
    left.daaScore === right.daaScore
  );
}

export function serializeSdkScriptPublicKey(value: unknown): string {
  if (typeof value === "string")
    return serializedScriptValue(value, "Kaspa PNN UTXO scriptPublicKey");
  if (!isRecord(value))
    throw invalidTransaction("Kaspa PNN UTXO scriptPublicKey is not an object");
  const script = hexValue(value.script, "Kaspa PNN UTXO script");
  const version = uint32Value(
    value.version ?? 0,
    "Kaspa PNN UTXO script version",
  );
  if (version > 0xffff)
    throw invalidTransaction("Kaspa PNN UTXO script version exceeds uint16");
  return `${((version >>> 8) & 0xff).toString(16).padStart(2, "0")}${(version & 0xff).toString(16).padStart(2, "0")}${script}`.toLowerCase();
}

function boundNetwork(client: ChainEvidenceClient, options: { network?: NetworkId; allowMainnet?: boolean }, component: string): NetworkId {
  const network = parseKaspaNetwork(options.network ?? client.network ?? "kaspa:testnet-10");
  assertMainnetAllowed(network, options.allowMainnet, component);
  if (network === "kaspa:mainnet" && client.network !== network) throw new Error("mainnet chain client needs an explicit matching network identity");
  if (client.network !== undefined && client.network !== network) throw new Error("chain client network mismatch");
  return network;
}

function assertBoundNetwork(network: NetworkId, expected: NetworkId): void {
  if (network !== expected) {
    throw new KaspaX402Error(
      "invalid_kaspa_x402_network",
      "chain request network does not match configured network",
    );
  }
}

function normalizeRestScript(script: string): string {
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(script))
    throw invalidTransaction("Kaspa REST script public key must be byte hex");
  const lower = script.toLowerCase();
  return lower.startsWith("0000") ? lower : `0000${lower}`;
}

function restAcceptedTransactionEvidence(
  transaction: RestTransaction,
  checkpoint: ChainCheckpoint,
): AcceptedTransactionEvidence {
  if (!transaction.is_accepted) {
    throw invalidTransaction("Kaspa REST transaction is not accepted");
  }
  const transactionId = hashValue(
    transaction.transaction_id,
    "Kaspa REST accepted transaction id",
  );
  const acceptingBlockHash = hashValue(
    transaction.accepting_block_hash,
    "Kaspa REST accepting block hash",
  );
  const acceptingBlockBlueScore = uintStringValue(
    transaction.accepting_block_blue_score,
    "Kaspa REST accepting block blue score",
  );
  if (BigInt(checkpoint.blueScore) < BigInt(acceptingBlockBlueScore)) {
    throw invalidTransaction(
      "Kaspa REST accepting block is inconsistent with the selected-chain checkpoint",
    );
  }
  return {
    status: "accepted",
    transactionId,
    acceptingBlockHash,
    acceptingBlockBlueScore,
    // REST proves selected-chain membership at a stable checkpoint, but it
    // does not expose selected-parent depth. Keep the conservative lower bound
    // at one; PNN promotes it only after GetVirtualChainFromBlockV2 proves the
    // configured minimum.
    confirmationCount: 1,
    checkpoint: structuredClone(checkpoint),
  };
}

function transactionOutputAt(
  transaction: RestTransaction | null,
  outpoint: FundingOutpoint,
): RestTransactionOutput | undefined {
  if (
    !transaction?.is_accepted ||
    transaction.transaction_id?.toLowerCase() !== outpoint.txid.toLowerCase() ||
    !Array.isArray(transaction.outputs)
  ) {
    return undefined;
  }
  return transaction.outputs.find(
    (output, position) => restOutputIndex(output, position) === outpoint.index,
  );
}

function restOutputIndex(
  output: RestTransactionOutput,
  position: number,
): number {
  const value = output.index ?? position;
  const index = Number(value);
  if (!Number.isSafeInteger(index) || index < 0 || index > 0xffff_ffff)
    throw invalidTransaction("Kaspa REST output index is invalid");
  return index;
}

function requiredRestScript(output: RestTransactionOutput): string {
  if (typeof output.script_public_key !== "string")
    throw invalidTransaction("Kaspa REST transaction output script is missing");
  return output.script_public_key;
}

function restOutputCovenant(
  output: RestTransactionOutput,
): { authorizingInput: number; covenantId: Hash32Hex } | undefined {
  const flatId = normalizeOptionalCovenantId(output.covenant_id);
  const nestedId = normalizeOptionalCovenantId(output.covenant?.covenantId);
  if (flatId && nestedId && flatId !== nestedId)
    throw invalidTransaction("Kaspa REST output covenant ids conflict");
  const covenantId = flatId ?? nestedId;
  if (!covenantId) return undefined;
  const rawAuthorizingInput =
    output.covenant_authorizing_input ?? output.covenant?.authorizingInput;
  const authorizingInput = Number(rawAuthorizingInput);
  if (
    !Number.isSafeInteger(authorizingInput) ||
    authorizingInput < 0 ||
    authorizingInput > 0xffff
  ) {
    throw invalidTransaction(
      "Kaspa REST output covenant authorizing input is invalid",
    );
  }
  return { authorizingInput, covenantId };
}

function restInputCovenantId(
  input: RestTransactionInput,
): Hash32Hex | undefined {
  const snake = normalizeOptionalCovenantId(input.covenant_id);
  const camel = normalizeOptionalCovenantId(input.covenantId);
  if (snake && camel && snake !== camel)
    throw invalidTransaction("Kaspa REST input covenant ids conflict");
  return snake ?? camel;
}

function restInputOutpoint(
  input: RestTransactionInput,
): FundingOutpoint | undefined {
  if (
    typeof input.previous_outpoint_hash !== "string" ||
    !/^[0-9a-fA-F]{64}$/.test(input.previous_outpoint_hash)
  ) {
    return undefined;
  }
  const index = Number(input.previous_outpoint_index);
  if (!Number.isSafeInteger(index) || index < 0 || index > 0xffff_ffff)
    return undefined;
  return { txid: input.previous_outpoint_hash.toLowerCase(), index };
}

function optionalCovenantId(
  value: unknown,
): { covenantId: Hash32Hex } | Record<string, never> {
  const covenantId = normalizeOptionalCovenantId(value);
  return covenantId ? { covenantId } : {};
}

function normalizeOptionalCovenantId(value: unknown): Hash32Hex | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  if (typeof value !== "string" || !isNonzeroHash32(value))
    throw invalidTransaction("Kaspa covenant id must be non-zero 32-byte hex");
  return value.toLowerCase();
}

function isNonzeroHash32(value: unknown): value is Hash32Hex {
  return (
    typeof value === "string" &&
    /^[0-9a-fA-F]{64}$/.test(value) &&
    !/^0{64}$/i.test(value)
  );
}

function outpointKey(outpoint: FundingOutpoint): string {
  return `${outpoint.txid.toLowerCase()}:${outpoint.index}`;
}

export function sameOutpoint(left: FundingOutpoint, right: FundingOutpoint): boolean {
  return (
    left.txid.toLowerCase() === right.txid.toLowerCase() &&
    left.index === right.index
  );
}

export function parseSafeTransactionArtifact(
  transaction: PreparedTransaction,
): SafeTransaction {
  if (transaction.length > MAX_SAFE_TRANSACTION_ARTIFACT_CHARS) {
    throw invalidTransaction(
      "exact transaction artifact exceeds the 128 KiB limit",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(transaction);
  } catch {
    throw invalidTransaction(
      "exact transaction artifact is not valid safe JSON",
    );
  }
  if (!isRecord(parsed))
    throw invalidTransaction(
      "exact transaction artifact must be a JSON object",
    );
  const inputValues = arrayValue(parsed.inputs, "inputs");
  const outputValues = arrayValue(parsed.outputs, "outputs");
  if (inputValues.length > MAX_SAFE_TRANSACTION_INPUTS)
    throw invalidTransaction("exact transaction has too many inputs");
  if (outputValues.length > MAX_SAFE_TRANSACTION_OUTPUTS)
    throw invalidTransaction("exact transaction has too many outputs");
  const inputs = inputValues.map((input, index) =>
    parseSafeInput(input, index),
  );
  const seenInputs = new Set<string>();
  for (const input of inputs) {
    const key = `${input.transactionId.toLowerCase()}:${input.index}`;
    if (seenInputs.has(key)) {
      throw invalidTransaction(
        "exact transaction contains a duplicate input outpoint",
      );
    }
    seenInputs.add(key);
  }
  const outputs = outputValues.map((output, index) =>
    parseSafeOutput(output, index),
  );
  if (inputs.length === 0)
    throw invalidTransaction("exact transaction artifact must have inputs");
  if (outputs.length === 0)
    throw invalidTransaction("exact transaction artifact must have outputs");
  return {
    id: hashValue(parsed.id, "transaction id"),
    version: uint32Value(parsed.version, "transaction version"),
    inputs,
    outputs,
    ...(parsed.lockTime !== undefined
      ? { lockTime: uintStringValue(parsed.lockTime, "lockTime") }
      : {}),
    ...(parsed.subnetworkId !== undefined
      ? { subnetworkId: hexValue(parsed.subnetworkId, "subnetworkId") }
      : {}),
    ...(parsed.gas !== undefined
      ? { gas: uintStringValue(parsed.gas, "gas") }
      : {}),
    ...(parsed.payload !== undefined
      ? { payload: hexValue(parsed.payload, "payload") }
      : {}),
    ...(parsed.storageMass !== undefined
      ? { storageMass: uintStringValue(parsed.storageMass, "storageMass") }
      : {}),
  };
}

function assertExactTransactionEnvelope(
  transaction: SafeTransaction,
  maxFeeSompi: bigint,
): void {
  if (transaction.version !== 1)
    throw invalidTransaction("KIP-10 exact transaction version must be 1");
  if ((transaction.lockTime ?? "0") !== "0")
    throw invalidTransaction("KIP-10 exact transaction lockTime must be 0");
  if (
    (transaction.subnetworkId ?? NATIVE_SUBNETWORK_ID) !== NATIVE_SUBNETWORK_ID
  ) {
    throw invalidTransaction(
      "KIP-10 exact transaction must use the native subnetwork",
    );
  }
  if ((transaction.gas ?? "0") !== "0")
    throw invalidTransaction("KIP-10 exact transaction gas must be 0");
  if ((transaction.payload ?? "") !== "")
    throw invalidTransaction("KIP-10 exact transaction payload must be empty");
  if ((transaction.storageMass ?? "0") !== "0")
    throw invalidTransaction("KIP-10 exact transaction storageMass must be 0");
  for (const [index, input] of transaction.inputs.entries()) {
    if (!input.utxo.scriptPublicKey.startsWith("0000")) {
      throw invalidTransaction(
        `transaction input ${index} UTXO script public key version must be 0`,
      );
    }
  }
  for (const [index, output] of transaction.outputs.entries()) {
    if (!output.scriptPublicKey.startsWith("0000")) {
      throw invalidTransaction(
        `transaction output ${index} script public key version must be 0`,
      );
    }
  }

  const inputAmount = transaction.inputs.reduce(
    (total, input) => total + BigInt(input.utxo.amount),
    0n,
  );
  const outputAmount = transaction.outputs.reduce(
    (total, output) => total + BigInt(output.value),
    0n,
  );
  if (outputAmount > inputAmount)
    throw invalidTransaction("exact transaction outputs exceed input amounts");
  if (inputAmount - outputAmount > maxFeeSompi)
    throw invalidTransaction(
      "exact transaction fee exceeds the configured maximum",
    );
}

function assertStandardNativeTransactionEnvelope(
  transaction: SafeTransaction,
  maxFeeSompi: bigint,
): void {
  if (transaction.version !== 0)
    throw invalidTransaction("standard-native transaction version must be 0");
  if ((transaction.lockTime ?? "0") !== "0")
    throw invalidTransaction("standard-native transaction lockTime must be 0");
  if (
    (transaction.subnetworkId ?? NATIVE_SUBNETWORK_ID) !== NATIVE_SUBNETWORK_ID
  ) {
    throw invalidTransaction(
      "standard-native transaction must use the native subnetwork",
    );
  }
  if ((transaction.gas ?? "0") !== "0")
    throw invalidTransaction("standard-native transaction gas must be 0");
  if ((transaction.payload ?? "") !== "")
    throw invalidTransaction(
      "standard-native transaction payload must be empty",
    );
  if (transaction.inputs.length === 0)
    throw invalidTransaction(
      "standard-native transaction must have payer inputs",
    );
  if (transaction.outputs.length < 1 || transaction.outputs.length > 2) {
    throw invalidTransaction(
      "standard-native transaction must contain merchant output and optional change only",
    );
  }
  for (const [index, input] of transaction.inputs.entries()) {
    if (input.computeBudget !== undefined && input.computeBudget !== 0)
      throw invalidTransaction(
        `standard-native input ${index} cannot carry a non-zero compute budget`,
      );
    if (input.sigOpCount !== 1)
      throw invalidTransaction(
        `standard-native input ${index} sigOpCount must be 1`,
      );
    if (!input.utxo.scriptPublicKey.startsWith("0000"))
      throw invalidTransaction(
        `standard-native input ${index} script version must be 0`,
      );
  }
  for (const [index, output] of transaction.outputs.entries()) {
    if (!output.scriptPublicKey.startsWith("0000"))
      throw invalidTransaction(
        `standard-native output ${index} script version must be 0`,
      );
    if (output.covenant !== null)
      throw invalidTransaction(
        `standard-native output ${index} cannot carry a covenant`,
      );
  }
  if (transaction.storageMass === undefined)
    throw invalidTransaction(
      "standard-native transaction must commit contextual storage mass",
    );
  const storageMass = calculateKaspaStorageMass({
    inputs: transaction.inputs.map((input) => ({
      amount: input.utxo.amount,
      scriptPublicKey: input.utxo.scriptPublicKey,
      hasCovenant: false,
    })),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      hasCovenant: false,
    })),
  });
  if (BigInt(transaction.storageMass) !== storageMass) {
    throw invalidTransaction(
      "standard-native transaction storage mass does not match contextual KIP-9 mass",
    );
  }
  const inputAmount = transaction.inputs.reduce(
    (total, input) => total + BigInt(input.utxo.amount),
    0n,
  );
  const outputAmount = transaction.outputs.reduce(
    (total, output) => total + BigInt(output.value),
    0n,
  );
  if (outputAmount > inputAmount)
    throw invalidTransaction("standard-native outputs exceed input amounts");
  const fee = inputAmount - outputAmount;
  if (fee > maxFeeSompi)
    throw invalidTransaction(
      "standard-native transaction fee exceeds the configured maximum",
    );
}

function assertAdditiveTransactionEnvelope(
  transaction: SafeTransaction,
  maxFeeSompi: bigint,
): void {
  if (transaction.version !== 1)
    throw invalidTransaction("additive exact transaction version must be 1");
  if ((transaction.lockTime ?? "0") !== "0")
    throw invalidTransaction("additive exact transaction lockTime must be 0");
  if (
    (transaction.subnetworkId ?? NATIVE_SUBNETWORK_ID) !== NATIVE_SUBNETWORK_ID
  ) {
    throw invalidTransaction(
      "additive exact transaction must use the native subnetwork",
    );
  }
  if ((transaction.gas ?? "0") !== "0")
    throw invalidTransaction("additive exact transaction gas must be 0");
  if ((transaction.payload ?? "") !== "")
    throw invalidTransaction(
      "additive exact transaction payload must be empty",
    );
  if (transaction.inputs.length < 2)
    throw invalidTransaction(
      "additive exact requires the head input and payer funding inputs",
    );
  if (transaction.outputs.length < 1 || transaction.outputs.length > 2) {
    throw invalidTransaction(
      "additive exact permits only the successor and optional payer change",
    );
  }
  for (const [index, input] of transaction.inputs.entries()) {
    if (input.sigOpCount !== 0)
      throw invalidTransaction(
        `additive exact input ${index} sigOpCount must be 0`,
      );
    const expectedBudget = index === 0 ? 0 : 10;
    if (input.computeBudget !== expectedBudget) {
      throw invalidTransaction(
        `additive exact input ${index} compute budget must be ${expectedBudget}`,
      );
    }
    if (!input.utxo.scriptPublicKey.startsWith("0000"))
      throw invalidTransaction(
        `additive exact input ${index} script version must be 0`,
      );
  }
  for (const [index, output] of transaction.outputs.entries()) {
    if (!output.scriptPublicKey.startsWith("0000"))
      throw invalidTransaction(
        `additive exact output ${index} script version must be 0`,
      );
    if (output.covenant !== null)
      throw invalidTransaction(
        `additive exact output ${index} cannot carry a covenant`,
      );
  }
  if (transaction.storageMass === undefined)
    throw invalidTransaction(
      "additive exact transaction must commit contextual storage mass",
    );
  const storageMass = calculateKaspaStorageMass({
    inputs: transaction.inputs.map((input) => ({
      amount: input.utxo.amount,
      scriptPublicKey: input.utxo.scriptPublicKey,
      hasCovenant: false,
    })),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      hasCovenant: false,
    })),
  });
  if (BigInt(transaction.storageMass) !== storageMass) {
    throw invalidTransaction(
      "additive exact transaction storage mass does not match contextual KIP-9 mass",
    );
  }
  const inputAmount = transaction.inputs.reduce(
    (total, input) => total + BigInt(input.utxo.amount),
    0n,
  );
  const outputAmount = transaction.outputs.reduce(
    (total, output) => total + BigInt(output.value),
    0n,
  );
  if (outputAmount > inputAmount)
    throw invalidTransaction("additive exact outputs exceed input amounts");
  if (inputAmount - outputAmount > maxFeeSompi)
    throw invalidTransaction(
      "additive exact transaction fee exceeds the configured maximum",
    );
}

function exactV0ReferenceTransaction(
  transaction: SafeTransaction,
): ExactV0ReferenceTransaction {
  if (transaction.version !== 0)
    throw invalidTransaction("standard-native transaction version must be 0");
  return {
    version: 0,
    inputs: transaction.inputs.map((input) => ({
      previousOutpoint: { txid: input.transactionId, index: input.index },
      signatureScript: input.signatureScript,
      sequence: input.sequence,
      sigOpCount: input.sigOpCount,
      utxo: { ...input.utxo },
    })),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      covenant: output.covenant,
    })),
    lockTime: transaction.lockTime ?? "0",
    subnetworkId: transaction.subnetworkId ?? NATIVE_SUBNETWORK_ID,
    gas: transaction.gas ?? "0",
    payload: transaction.payload ?? "",
    ...(transaction.storageMass !== undefined
      ? { storageMass: transaction.storageMass }
      : {}),
  };
}

function exactV1ReferenceTransaction(
  transaction: SafeTransaction,
): TxV1ReferenceTransaction {
  if (transaction.version !== 1 || transaction.storageMass === undefined) {
    throw invalidTransaction(
      "additive exact transaction must be version 1 with contextual storage mass",
    );
  }
  return {
    version: 1,
    inputs: transaction.inputs.map((input, index) => {
      if (input.computeBudget === undefined)
        throw invalidTransaction(
          `additive exact input ${index} is missing compute budget`,
        );
      return {
        previousOutpoint: { txid: input.transactionId, index: input.index },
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
      };
    }),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: output.scriptPublicKey,
      covenant: output.covenant,
    })),
    lockTime: transaction.lockTime ?? "0",
    subnetworkId: transaction.subnetworkId ?? NATIVE_SUBNETWORK_ID,
    gas: transaction.gas ?? "0",
    payload: transaction.payload ?? "",
    mass: transaction.storageMass,
    estimatedSerializedSize: 0,
  };
}

function parseSafeInput(
  value: unknown,
  position: number,
): SafeTransactionInput {
  if (!isRecord(value))
    throw invalidTransaction(`transaction input ${position} must be an object`);
  const previous = isRecord(value.previousOutpoint)
    ? value.previousOutpoint
    : value;
  const utxo = isRecord(value.utxo) ? value.utxo : undefined;
  if (!utxo)
    throw invalidTransaction(
      `transaction input ${position} is missing UTXO evidence`,
    );
  return {
    transactionId: hashValue(
      previous.transactionId,
      `transaction input ${position} outpoint transactionId`,
    ),
    index: uint32Value(
      previous.index,
      `transaction input ${position} outpoint index`,
    ),
    sequence: uintStringValue(
      value.sequence,
      `transaction input ${position} sequence`,
    ),
    sigOpCount: uint32Value(
      value.sigOpCount,
      `transaction input ${position} sigOpCount`,
    ),
    ...(value.computeBudget !== undefined
      ? {
          computeBudget: uint32Value(
            value.computeBudget,
            `transaction input ${position} computeBudget`,
          ),
        }
      : {}),
    signatureScript: hexValue(
      value.signatureScript,
      `transaction input ${position} signatureScript`,
    ),
    utxo: {
      amount: uintStringValue(
        utxo.amount,
        `transaction input ${position} utxo amount`,
      ),
      scriptPublicKey: serializedScriptValue(
        utxo.scriptPublicKey,
        `transaction input ${position} utxo scriptPublicKey`,
      ),
    },
  };
}

function parseSafeOutput(
  value: unknown,
  position: number,
): SafeTransactionOutput {
  if (!isRecord(value))
    throw invalidTransaction(
      `transaction output ${position} must be an object`,
    );
  if (value.covenant !== undefined && value.covenant !== null) {
    throw invalidTransaction(
      `transaction output ${position} covenant must be null`,
    );
  }
  return {
    value: uintStringValue(value.value, `transaction output ${position} value`),
    scriptPublicKey: serializedScriptValue(
      value.scriptPublicKey,
      `transaction output ${position} scriptPublicKey`,
    ),
    covenant: null,
  };
}

function restSubmitTransactionFromSafe(
  transaction: SafeTransaction,
): Record<string, unknown> {
  return {
    version: transaction.version,
    inputs: transaction.inputs.map((input) => ({
      previousOutpoint: {
        transactionId: input.transactionId,
        index: input.index,
      },
      signatureScript: input.signatureScript,
      sequence: input.sequence,
      sigOpCount: input.sigOpCount,
      ...(input.computeBudget !== undefined
        ? { computeBudget: input.computeBudget }
        : {}),
    })),
    outputs: transaction.outputs.map((output) => ({
      amount: output.value,
      scriptPublicKey: restScriptPublicKey(output.scriptPublicKey),
    })),
    ...(transaction.lockTime !== undefined
      ? { lockTime: transaction.lockTime }
      : {}),
    ...(transaction.subnetworkId !== undefined
      ? { subnetworkId: transaction.subnetworkId }
      : {}),
    ...(transaction.gas !== undefined ? { gas: transaction.gas } : {}),
    ...(transaction.payload !== undefined
      ? { payload: transaction.payload }
      : {}),
  };
}

function pnnTransactionFromSafe(
  transaction: SafeTransaction,
): Record<string, unknown> {
  return {
    version: transaction.version,
    inputs: transaction.inputs.map((input) => ({
      previousOutpoint: {
        transactionId: input.transactionId,
        index: input.index,
      },
      signatureScript: input.signatureScript,
      // The private HTTP relay can carry the validated decimal string. Encode
      // it as a JSON number only at the node's wRPC boundary.
      sequence: BigInt(input.sequence) <= BigInt(Number.MAX_SAFE_INTEGER)
        ? Number(input.sequence)
        : input.sequence,
      sigOpCount: input.sigOpCount,
      computeBudget: input.computeBudget ?? 0,
      verboseData: null,
    })),
    outputs: transaction.outputs.map((output) => ({
      value: uintSafeNumber(output.value, "transaction output value"),
      scriptPublicKey: output.scriptPublicKey,
      verboseData: null,
      covenant: null,
    })),
    lockTime: uintSafeNumber(transaction.lockTime ?? "0", "lockTime"),
    subnetworkId: transaction.subnetworkId ?? "00".repeat(20),
    gas: uintSafeNumber(transaction.gas ?? "0", "gas"),
    payload: transaction.payload ?? "",
    storageMass: uintSafeNumber(transaction.storageMass ?? "0", "storageMass"),
    verboseData: null,
  };
}

function restScriptPublicKey(serialized: string): {
  version: number;
  scriptPublicKey: string;
} {
  if (serialized.length < 4)
    throw invalidTransaction("serialized script public key is too short");
  return {
    version: Number.parseInt(serialized.slice(0, 4), 16),
    scriptPublicKey: serialized.slice(4),
  };
}

export function assertChainTransactionMatchesSafe(
  chain: RestTransaction,
  safe: SafeTransaction,
): void {
  if (chain.transaction_id?.toLowerCase() !== safe.id)
    throw invalidTransaction(
      "accepted transaction id does not match exact artifact",
    );
  if (chain.version !== undefined && chain.version !== safe.version)
    throw invalidTransaction(
      "accepted transaction version does not match exact artifact",
    );
  if (
    chain.lock_time != null &&
    String(chain.lock_time) !== (safe.lockTime ?? "0")
  ) {
    throw invalidTransaction(
      "accepted transaction lockTime does not match exact artifact",
    );
  }
  if (
    chain.subnetwork_id != null &&
    chain.subnetwork_id.toLowerCase() !==
      (safe.subnetworkId ?? NATIVE_SUBNETWORK_ID)
  ) {
    throw invalidTransaction(
      "accepted transaction subnetwork does not match exact artifact",
    );
  }
  if (chain.gas != null && String(chain.gas) !== (safe.gas ?? "0")) {
    throw invalidTransaction(
      "accepted transaction gas does not match exact artifact",
    );
  }
  if (
    chain.payload != null &&
    chain.payload.toLowerCase() !== (safe.payload ?? "")
  ) {
    throw invalidTransaction(
      "accepted transaction payload does not match exact artifact",
    );
  }
  if (
    !Array.isArray(chain.inputs) ||
    chain.inputs.length !== safe.inputs.length
  ) {
    throw invalidTransaction(
      "accepted transaction inputs do not match exact artifact",
    );
  }
  if (
    !Array.isArray(chain.outputs) ||
    chain.outputs.length !== safe.outputs.length
  ) {
    throw invalidTransaction(
      "accepted transaction outputs do not match exact artifact",
    );
  }
  for (let index = 0; index < safe.inputs.length; index += 1) {
    const expected = safe.inputs[index];
    const actual = chain.inputs[index];
    if (!actual)
      throw invalidTransaction("accepted transaction input is missing");
    if (
      actual.previous_outpoint_hash?.toLowerCase() !== expected.transactionId
    ) {
      throw invalidTransaction(
        "accepted transaction input outpoint does not match exact artifact",
      );
    }
    if (Number(actual.previous_outpoint_index) !== expected.index) {
      throw invalidTransaction(
        "accepted transaction input index does not match exact artifact",
      );
    }
    if (
      typeof actual.signature_script === "string" &&
      actual.signature_script.toLowerCase() !== expected.signatureScript
    ) {
      throw invalidTransaction(
        "accepted transaction signature script does not match exact artifact",
      );
    }
    if (
      actual.sequence != null &&
      String(actual.sequence) !== expected.sequence
    ) {
      throw invalidTransaction(
        "accepted transaction sequence does not match exact artifact",
      );
    }
    if (
      actual.sig_op_count !== undefined &&
      Number(actual.sig_op_count) !== expected.sigOpCount
    ) {
      throw invalidTransaction(
        "accepted transaction sigOpCount does not match exact artifact",
      );
    }
    const expectedComputeBudget =
      safe.version === 0
        ? (expected.computeBudget ?? 0)
        : expected.computeBudget;
    const actualComputeBudget =
      safe.version === 0
        ? Number(actual.compute_budget ?? 0)
        : actual.compute_budget == null
          ? undefined
          : Number(actual.compute_budget);
    if (
      expectedComputeBudget === undefined ||
      actualComputeBudget === undefined ||
      actualComputeBudget !== expectedComputeBudget
    ) {
      throw invalidTransaction(
        "accepted transaction computeBudget does not match exact artifact",
      );
    }
  }
  for (let index = 0; index < safe.outputs.length; index += 1) {
    const expected = safe.outputs[index];
    const actual =
      chain.outputs.find((output) => output.index === index) ??
      chain.outputs[index];
    if (!actual)
      throw invalidTransaction("accepted transaction output is missing");
    if (String(actual.amount) !== expected.value) {
      throw invalidTransaction(
        "accepted transaction output amount does not match exact artifact",
      );
    }
    if (
      typeof actual.script_public_key === "string" &&
      normalizeRestScript(actual.script_public_key) !== expected.scriptPublicKey
    ) {
      throw invalidTransaction(
        "accepted transaction output script does not match exact artifact",
      );
    }
    // Exact artifacts never carry covenant bindings (parseSafeOutput). A coin
    // bound to a covenant lineage can stay subject to rules the merchant does
    // not control, so the accepted transaction must not carry one either,
    // whatever the indexer reports for the transaction id.
    if (restOutputCovenant(actual)) {
      throw invalidTransaction(
        `accepted transaction output ${index} carries a covenant binding`,
      );
    }
  }
}

function arrayValue(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value))
    throw invalidTransaction(`transaction ${label} must be an array`);
  return value;
}

export function hashValue(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^[0-9a-fA-F]{64}$/.test(value))
    throw invalidTransaction(`${label} must be 32-byte hex`);
  return value.toLowerCase();
}

function hexValue(value: unknown, label: string): string {
  if (typeof value !== "string" || !/^(?:[0-9a-fA-F]{2})*$/.test(value))
    throw invalidTransaction(`${label} must be byte hex`);
  return value.toLowerCase();
}

function serializedScriptValue(value: unknown, label: string): string {
  const hex = hexValue(value, label);
  if (hex.length < 4)
    throw invalidTransaction(`${label} must include a uint16 version prefix`);
  return hex;
}

function uint32Value(value: unknown, label: string): number {
  const text = uintStringValue(value, label);
  const bigint = BigInt(text);
  if (bigint > 0xffff_ffffn)
    throw invalidTransaction(`${label} exceeds uint32`);
  return Number(bigint);
}

export function uintStringValue(value: unknown, label: string): string {
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || value < 0)
      throw invalidTransaction(`${label} must be a safe unsigned integer`);
    return String(value);
  }
  if (typeof value !== "string" || !/^(?:0|[1-9][0-9]{0,19})$/.test(value))
    throw invalidTransaction(`${label} must be an unsigned integer`);
  if (BigInt(value) > U64_MAX)
    throw invalidTransaction(`${label} exceeds uint64`);
  return value;
}

function uintSafeNumber(value: string, label: string): number {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0)
    throw invalidTransaction(`${label} exceeds JSON-safe integer range`);
  return number;
}

function encodePnnSequence(key: string, value: unknown): unknown {
  if (key !== "sequence") return value;
  const sequence = uintStringValue(value, "PNN transaction input sequence");
  if (typeof value === "number") return value;
  const { rawJSON } = JSON as typeof JSON & { rawJSON(text: string): object };
  return rawJSON(sequence);
}

type JsonReviver = (key: string, value: unknown, context?: { source?: string }) => unknown;

function decodePnnSequence(
  key: string,
  value: unknown,
  context?: { source?: string },
): unknown {
  if (key !== "sequence" || typeof value !== "number" || Number.isSafeInteger(value))
    return value;
  // The parsed JS number is already rounded. Keep the original digits for
  // relay JSON and for comparison with the signed artifact during recovery.
  return uintStringValue(context?.source, "PNN transaction input sequence");
}

function parseJson(text: string, reviver?: JsonReviver): unknown {
  if (!text) return undefined;
  try {
    return JSON.parse(text, reviver);
  } catch {
    return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function invalidTransaction(message: string): KaspaX402Error {
  return new KaspaX402Error("invalid_kaspa_transaction", message);
}

function isDuplicateTransactionError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b(already|duplicate|known|mempool|accepted)\b/i.test(message);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function pnnErrorMessage(error: unknown): string {
  if (!isRecord(error)) return String(error);
  if (typeof error.message === "string") return error.message;
  return JSON.stringify(error);
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(
      () => reject(new Error(`${label} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timeoutId) clearTimeout(timeoutId);
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
