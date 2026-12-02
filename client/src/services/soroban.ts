/**
 * Soroban Transaction Engine
 *
 * Constructs, signs via the active wallet adapter, and submits Soroban contract calls
 * using the official @stellaryield/sdk lifecycle state machine.
 */

import * as StellarSdk from "@stellar/stellar-sdk";
import freighter from "@stellar/freighter-api";
import {
  VaultClient,
  PreparedTransaction,
  SignedTransaction,
  SubmittedTransaction,
  CustomSigner,
  FreighterSigner,
  parseContractError,
  SubmissionTimeoutError,
  YIELD_VAULT_SPEC_HASH,
} from "@stellaryield/sdk";
import type { TxPhase } from "./transactionPhase";
import { resolveDeadlineSeconds, type TxSettings } from "../features/settings/types";
import { getContractId, validateContractRegistryEntry } from "./contractRegistry";
import { apiFetch } from "../lib/api";
import { getNetworkPassphrase, getRpcUrl } from "../lib/networkEnv";
import {
  buildDepositSimulationDiff,
  type TransactionSimulationDiff,
} from "./simulationDiff";
import {
  decodeContractPanic,
  type ContractErrorNamespace,
  type DecodedContractPanic,
} from "../../../shared/types/contractPanic";

// ── Configuration ───────────────────────────────────────────────────────

export const RPC_URL = getRpcUrl();
export const RPC_FALLBACK_URLS: string[] = (
  (import.meta.env.VITE_SOROBAN_RPC_FALLBACK_URLS as string | undefined) ?? ""
)
  .split(",")
  .map((u: string) => u.trim())
  .filter((u: string) => u.length > 0);

export const ALL_RPC_URLS: string[] = [RPC_URL, ...RPC_FALLBACK_URLS];

let activeRpcIndex = 0;

export function getActiveRpcUrl(): string {
  return ALL_RPC_URLS[activeRpcIndex] ?? RPC_URL;
}

export function rotateToFallbackRpc(): string {
  if (ALL_RPC_URLS.length > 1) {
    activeRpcIndex = (activeRpcIndex + 1) % ALL_RPC_URLS.length;
  }
  return getActiveRpcUrl();
}

export const NETWORK_PASSPHRASE = getNetworkPassphrase();

const POLL_INTERVAL_MS = 2_000;
const POLL_TIMEOUT_MS = 30_000;

type FeePriority = "low" | "average" | "high";

interface FeeOraclePayload {
  fees?: Partial<Record<FeePriority, number>>;
}

// ── Types ───────────────────────────────────────────────────────────────

export interface TxResult {
  success: boolean;
  hash?: string;
  error?: string;
  /**
   * Numeric contract error code when the failure was a typed contract error
   * (e.g. 4001 `QuoteExpired`). Lets callers branch without parsing `error`.
   */
  errorCode?: number;
  /**
   * Contract failure decoded from the simulation's structured diagnostic
   * events (#1339). Prefer it over parsing `error` when rendering a failure.
   */
  panic?: DecodedContractPanic;
  /**
   * The transaction was accepted for submission but not seen on the ledger
   * before polling gave up (#1891). It may still land: do not resubmit.
   */
  pending?: boolean;
  /**
   * The RPC node refused the transaction at submission, so it was never
   * included and moved no funds (#1891).
   */
  rejected?: boolean;
}

/** Placeholder code the SDK uses when no contract error code was recognized. */
const SDK_GENERIC_ERROR_CODE = 999;

function contractErrorCode(parsed: unknown): number | undefined {
  const code = (parsed as { errorCode?: unknown } | null)?.errorCode;
  return typeof code === "number" && code !== SDK_GENERIC_ERROR_CODE ? code : undefined;
}

/**
 * Thrown when simulation fails. Carries the panic decoded from the structured
 * diagnostic events together with the SDK error whose message callers display.
 */
export class ContractSimulationError extends Error {
  readonly panic: DecodedContractPanic;
  readonly sdkError: Error;

  constructor(panic: DecodedContractPanic, sdkError: Error) {
    super(sdkError.message);
    this.name = "ContractSimulationError";
    this.panic = panic;
    this.sdkError = sdkError;
  }
}

/** Lifecycle phases for Soroban flows (timeline + callbacks). */
export type { TxPhase };

/** @deprecated Prefer `TxPhase`; kept for older call sites. */
export type TxStatus = TxPhase;

export type TxPhaseCallback = (phase: TxPhase) => void;

// ── Helpers ─────────────────────────────────────────────────────────────

function getServer(): StellarSdk.rpc.Server {
  return new StellarSdk.rpc.Server(getActiveRpcUrl());
}

function getVaultClient(contractId?: string): VaultClient {
  const cId = contractId || getContractId("vault");
  validateContractRegistryEntry("vault", cId);
  return new VaultClient({
    contractId: cId,
    networkPassphrase: NETWORK_PASSPHRASE,
    rpcUrl: RPC_URL,
    specHash: YIELD_VAULT_SPEC_HASH,
  });
}

/** Current vault share balance for a user, for populating withdraw UI. */
export async function getUserShares(userAddress: string): Promise<bigint> {
  const vaultClient = getVaultClient();
  return vaultClient.getShares(userAddress);
}

/**
 * Vault totals in base units, the same units as `getUserShares`. Together they
 * give the share price used by the redemption preview (#1404).
 */
export async function getVaultTotals(): Promise<{
  totalAssets: bigint;
  totalShares: bigint;
}> {
  const vaultClient = getVaultClient();
  const [totalAssets, totalShares] = await Promise.all([
    vaultClient.totalAssets(),
    vaultClient.totalShares(),
  ]);
  return { totalAssets, totalShares };
}

/** Best-effort share balance; returns null when unavailable so diff building can degrade gracefully. */
async function getSharesQuietly(userAddress: string): Promise<number | null> {
  try {
    const shares = await getUserShares(userAddress);
    return typeof shares === "bigint" ? Number(shares) : null;
  } catch {
    return null;
  }
}

/**
 * After a poll timeout, re-checks finality by transaction hash instead of
 * treating the timeout as a hard failure — the transaction may still land.
 * Emits the "recovering" phase while doing so.
 */
async function attemptRecovery(
  vaultClient: VaultClient,
  txHash: string,
  onPhase?: TxPhaseCallback,
): Promise<{ success: true; hash: string } | { success: false }> {
  onPhase?.("recovering");
  try {
    const recovered = vaultClient.recoverTransaction<bigint>(txHash);
    const confirmed = await recovered.wait({ timeoutMs: POLL_TIMEOUT_MS, pollIntervalMs: POLL_INTERVAL_MS });
    return { success: true, hash: confirmed.hash };
  } catch {
    return { success: false };
  }
}

async function getRecommendedBaseFee(priority: FeePriority = "average"): Promise<string> {
  try {
    const response = await apiFetch("/api/fees");
    if (!response.ok) {
      return StellarSdk.BASE_FEE;
    }
    const payload = (await response.json()) as FeeOraclePayload;
    const fee = payload.fees?.[priority];
    if (!fee || !Number.isFinite(fee) || fee <= 0) {
      return StellarSdk.BASE_FEE;
    }
    return String(Math.round(fee));
  } catch {
    return StellarSdk.BASE_FEE;
  }
}

function getContract(): StellarSdk.Contract {
  const contractId = getContractId("vault");
  validateContractRegistryEntry("vault", contractId);
  return new StellarSdk.Contract(contractId);
}

export function getZapContract(): StellarSdk.Contract {
  const contractId = getContractId("zap");
  validateContractRegistryEntry("zap", contractId);
  return new StellarSdk.Contract(contractId);
}

/** The failed `TxResult` for a thrown error, keeping any decoded contract panic. */
function failedTxResult(err: unknown): TxResult {
  if (err instanceof ContractSimulationError) {
    return {
      success: false,
      error: err.sdkError.message,
      panic: err.panic,
      errorCode: err.panic.contractCode ?? contractErrorCode(err.sdkError),
    };
  }
  const parsed = parseContractError(err);
  return {
    success: false,
    error: parsed.message,
    errorCode: contractErrorCode(parsed),
  };
}

async function buildContractCallOn(
  contract: StellarSdk.Contract,
  sourcePublicKey: string,
  method: string,
  args: StellarSdk.xdr.ScVal[],
  onPhase?: TxPhaseCallback,
  txSettings?: TxSettings,
  errorNamespace?: ContractErrorNamespace,
): Promise<string> {
  onPhase?.("building");
  const server = getServer();
  const source = await server.getAccount(sourcePublicKey);
  const baseFee = await getRecommendedBaseFee("average");
  const timeoutSeconds = txSettings ? resolveDeadlineSeconds(txSettings) : 30;

  const tx = new StellarSdk.TransactionBuilder(source, {
    fee: baseFee,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(contract.call(method, ...args))
    .setTimeout(timeoutSeconds)
    .build();

  onPhase?.("simulating");
  const simulated = await server.simulateTransaction(tx);

  if (StellarSdk.rpc.Api.isSimulationError(simulated)) {
    const errResp = simulated as StellarSdk.rpc.Api.SimulateTransactionErrorResponse;
    throw new ContractSimulationError(
      decodeContractPanic(errResp.events, errorNamespace),
      parseContractError(errResp.error),
    );
  }

  const assembled = StellarSdk.rpc.assembleTransaction(
    tx,
    simulated as StellarSdk.rpc.Api.SimulateTransactionSuccessResponse,
  ).build();

  return assembled.toXDR();
}

async function signWithFreighter(xdr: string, networkPassphrase: string): Promise<string> {
  const signed = await freighter.signTransaction(xdr, {
    networkPassphrase,
  });
  const signedXdr = signed?.signedTxXdr;
  if (!signedXdr) throw new Error("Transaction was rejected by wallet");
  return signedXdr;
}

async function pollSubmittedHash(
  server: StellarSdk.rpc.Server,
  hash: string,
  onPhase?: TxPhaseCallback,
): Promise<TxResult> {
  const deadline = Date.now() + POLL_TIMEOUT_MS;
  let result = await server.getTransaction(hash);

  onPhase?.("polling");
  while (
    result.status === StellarSdk.rpc.Api.GetTransactionStatus.NOT_FOUND &&
    Date.now() < deadline
  ) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    result = await server.getTransaction(hash);
  }

  if (result.status === StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS) {
    return { success: true, hash };
  }

  if (result.status === StellarSdk.rpc.Api.GetTransactionStatus.FAILED) {
    const parsed = parseContractError(new Error("Transaction failed on-chain"), result.resultXdr?.toXDR("base64"));
    return { success: false, hash, error: parsed.message };
  }

  return { success: false, hash, error: "Transaction timed out", pending: true };
}

async function submitAndPoll(
  signedXdr: string,
  onPhase?: TxPhaseCallback,
  onSubmitted?: (hash: string) => void,
): Promise<TxResult> {
  onPhase?.("submitting");
  const server = getServer();
  const tx = StellarSdk.TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE);
  const sendResponse = await server.sendTransaction(tx);

  if (sendResponse.status === "ERROR") {
    const parsed = parseContractError(
      new Error(`Submission rejected: ${sendResponse.errorResult?.toXDR("base64") ?? "unknown"}`)
    );
    return {
      success: false,
      error: parsed.message,
      rejected: true,
    };
  }

  const hash = sendResponse.hash;
  // Persist the hash before polling so an interrupted poll can be resumed
  // without submitting the same governance action again (#1899).
  onSubmitted?.(hash);
  return pollSubmittedHash(server, hash, onPhase);
}

export async function submitSignedXdrAndPoll(
  signedXdr: string,
  onPhase?: TxPhaseCallback,
  onSubmitted?: (hash: string) => void,
): Promise<TxResult> {
  try {
    const result = await submitAndPoll(signedXdr, onPhase, onSubmitted);
    onPhase?.(result.success ? "success" : "failure");
    return result;
  } catch (err) {
    onPhase?.("failure");
    const parsed = parseContractError(err);
    return {
      success: false,
      error: parsed.message,
    };
  }
}

/**
 * Resume a governance execution that already reached the network. Polls the
 * saved hash only; never resubmits the transaction.
 */
export async function resumeSubmittedTransaction(
  hash: string,
  onPhase?: TxPhaseCallback,
): Promise<TxResult> {
  const normalized = hash.trim();
  if (!/^[0-9a-f]{64}$/i.test(normalized)) {
    return {
      success: false,
      error: "Saved transaction hash is invalid. Roll back the attempt only after checking the network.",
    };
  }

  try {
    const result = await pollSubmittedHash(getServer(), normalized, onPhase);
    onPhase?.(result.success ? "success" : "failure");
    return result;
  } catch (err) {
    onPhase?.("failure");
    const parsed = parseContractError(err);
    return {
      success: false,
      error: parsed.message,
    };
  }
}

// ── Public API ──────────────────────────────────────────────────────────

export async function executeContractCall(
  sourcePublicKey: string,
  method: string,
  args: StellarSdk.xdr.ScVal[],
  onPhase?: TxPhaseCallback,
  useFeeBump: boolean = false,
  signTx?: (xdr: string, networkPassphrase: string) => Promise<string>,
  txSettings?: TxSettings,
): Promise<TxResult> {
  try {
    const xdr = await buildContractCallOn(getContract(), sourcePublicKey, method, args, onPhase, txSettings, "vault");

    onPhase?.("waiting_for_wallet");
    const signer = signTx ?? ((x: string, p: string) => signWithFreighter(x, p));
    const signedXdr = await signer(xdr, NETWORK_PASSPHRASE);

    let finalXdr = signedXdr;
    if (useFeeBump) {
      onPhase?.("submitting");
      const resp = await apiFetch("/api/relayer/fee-bump", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ innerTxXdr: signedXdr }),
      });
      const { feeBumpXdr } = await resp.json();
      finalXdr = feeBumpXdr;
    }

    const result = await submitAndPoll(finalXdr, onPhase);
    onPhase?.(result.success ? "success" : "failure");
    return result;
  } catch (err) {
    onPhase?.("failure");
    return failedTxResult(err);
  }
}

export async function executeContractCallOn(
  contractId: string,
  sourcePublicKey: string,
  method: string,
  args: StellarSdk.xdr.ScVal[],
  onPhase?: TxPhaseCallback,
  useFeeBump: boolean = false,
  signTx?: (xdr: string, networkPassphrase: string) => Promise<string>,
  txSettings?: TxSettings,
): Promise<TxResult> {
  try {
    const contract = new StellarSdk.Contract(contractId);
    const xdr = await buildContractCallOn(contract, sourcePublicKey, method, args, onPhase, txSettings);

    onPhase?.("waiting_for_wallet");
    const signer = signTx ?? ((x: string, p: string) => signWithFreighter(x, p));
    const signedXdr = await signer(xdr, NETWORK_PASSPHRASE);

    let finalXdr = signedXdr;
    if (useFeeBump) {
      onPhase?.("submitting");
      const resp = await apiFetch("/api/relayer/fee-bump", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ innerTxXdr: signedXdr }),
      });
      const { feeBumpXdr } = await resp.json();
      finalXdr = feeBumpXdr;
    }

    const result = await submitAndPoll(finalXdr, onPhase);
    onPhase?.(result.success ? "success" : "failure");
    return result;
  } catch (err) {
    onPhase?.("failure");
    return failedTxResult(err);
  }
}

/**
 * Submission progress for a zap deposit (#1891). `onSigned` receives the
 * transaction hash after the wallet signs and before anything is sent, so an
 * interrupted submission can always be looked up instead of resubmitted.
 */
export interface ZapSubmissionHooks {
  onSigned?: (hash: string) => void;
  onSubmitted?: (hash: string) => void;
}

/** Hash of a signed transaction envelope, as the ledger will record it. */
export function signedTransactionHash(signedXdr: string): string {
  return StellarSdk.TransactionBuilder.fromXDR(signedXdr, NETWORK_PASSPHRASE).hash().toString("hex");
}

export async function executeZapContractCall(
  sourcePublicKey: string,
  method: string,
  args: StellarSdk.xdr.ScVal[],
  onPhase?: TxPhaseCallback,
  useFeeBump: boolean = false,
  txSettings?: TxSettings,
  hooks?: ZapSubmissionHooks,
): Promise<TxResult> {
  try {
    const xdr = await buildContractCallOn(getZapContract(), sourcePublicKey, method, args, onPhase, txSettings, "zap");

    onPhase?.("waiting_for_wallet");
    const signedXdr = await signWithFreighter(xdr, NETWORK_PASSPHRASE);

    let finalXdr = signedXdr;
    if (useFeeBump) {
      onPhase?.("submitting");
      const resp = await apiFetch("/api/relayer/fee-bump", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ innerTxXdr: signedXdr }),
      });
      const { feeBumpXdr } = await resp.json();
      finalXdr = feeBumpXdr;
    }

    hooks?.onSigned?.(signedTransactionHash(finalXdr));
    const result = await submitAndPoll(finalXdr, onPhase, hooks?.onSubmitted);
    onPhase?.(result.success ? "success" : "failure");
    return result;
  } catch (err) {
    onPhase?.("failure");
    return failedTxResult(err);
  }
}

/**
 * What the ledger says about a transaction hash (#1891). Returns "unknown"
 * when the RPC cannot be reached, so callers never treat silence as absence.
 */
export async function getLedgerTransactionStatus(
  hash: string,
): Promise<"success" | "failed" | "not_found" | "unknown"> {
  try {
    const result = await getServer().getTransaction(hash);
    switch (result.status) {
      case StellarSdk.rpc.Api.GetTransactionStatus.SUCCESS:
        return "success";
      case StellarSdk.rpc.Api.GetTransactionStatus.FAILED:
        return "failed";
      case StellarSdk.rpc.Api.GetTransactionStatus.NOT_FOUND:
        return "not_found";
      default:
        return "unknown";
    }
  } catch {
    return "unknown";
  }
}

export interface ZapDepositParams {
  inputTokenContract: string;
  vaultTokenContract: string;
  vaultContractId: string;
  amountIn: bigint;
  minAmountOut: bigint;
  minSharesOut: bigint;
  /** Quoted swap output; `0n` disables partial-fill detection on-chain. */
  expectedAmountOut: bigint;
  /** Accept output below `expectedAmountOut` as long as it meets `minAmountOut`. */
  allowPartial: boolean;
  /** Stable ID for retries of this quote; defaults to the quote deadline. */
  opId?: bigint;
  /**
   * Stable `u64` operation identity from the transaction review. Reusing it on
   * a retry lets the zap contract reject an already-settled effect or resume a
   * pending one instead of applying the deposit twice.
   */
  opId: bigint;
  /**
   * Quote `expiresAt` as a Unix timestamp in seconds. The contract rejects the
   * transaction with `QuoteExpired` (4001) if the ledger closes after it.
   */
  deadlineUnixSeconds: bigint;
}

export async function zapDeposit(
  userAddress: string,
  params: ZapDepositParams,
  onPhase?: TxPhaseCallback,
  useFeeBump: boolean = false,
  txSettings?: TxSettings,
  hooks?: ZapSubmissionHooks,
): Promise<TxResult> {
  return executeZapContractCall(
    userAddress,
    "zap_deposit_with_deadline",
    [
      new StellarSdk.Address(userAddress).toScVal(),
      new StellarSdk.Address(params.inputTokenContract).toScVal(),
      new StellarSdk.Address(params.vaultTokenContract).toScVal(),
      new StellarSdk.Address(params.vaultContractId).toScVal(),
      StellarSdk.nativeToScVal(params.amountIn, { type: "i128" }),
      StellarSdk.nativeToScVal(params.minAmountOut, { type: "i128" }),
      StellarSdk.nativeToScVal(params.minSharesOut, { type: "i128" }),
      StellarSdk.nativeToScVal(params.expectedAmountOut, { type: "i128" }),
      StellarSdk.nativeToScVal(params.allowPartial, { type: "bool" }),
      StellarSdk.nativeToScVal(params.opId, { type: "u64" }),
      StellarSdk.nativeToScVal(params.deadlineUnixSeconds, { type: "u64" }),
      StellarSdk.xdr.ScVal.scvMap([
        new StellarSdk.xdr.ScMapEntry({
          key: StellarSdk.xdr.ScVal.scvSymbol("deadline"),
          val: StellarSdk.nativeToScVal(params.deadlineUnixSeconds, { type: "u64" }),
        }),
        new StellarSdk.xdr.ScMapEntry({
          key: StellarSdk.xdr.ScVal.scvSymbol("op_id"),
          val: StellarSdk.nativeToScVal(params.opId ?? params.deadlineUnixSeconds, {
            type: "u64",
          }),
        }),
      ]),
    ],
    onPhase,
    useFeeBump,
    txSettings,
    hooks,
  );
}

/**
 * Deposit tokens into the YieldVault contract using the SDK VaultClient & lifecycle.
 */
export async function deposit(
  userAddress: string,
  amount: bigint,
  minSharesOut: bigint,
  onPhase?: TxPhaseCallback,
  useFeeBump: boolean = true,
  signTx?: (xdr: string, networkPassphrase: string) => Promise<string>,
  txSettings?: TxSettings,
  onSimulationDiff?: (diff: TransactionSimulationDiff) => void,
): Promise<TxResult> {
  try {
    onPhase?.("simulating");
    const vaultClient = getVaultClient();
    const sharesBefore = await getSharesQuietly(userAddress);
    const prepared = await vaultClient.deposit.prepare({
      from: userAddress,
      amount,
      min_shares_out: minSharesOut,
    });

    // Surface the before/after simulation diff before any signing happens.
    if (onSimulationDiff) {
      const simulatedShares =
        typeof prepared.meta.simulationResult === "bigint"
          ? Number(prepared.meta.simulationResult)
          : null;
      onSimulationDiff(
        buildDepositSimulationDiff({
          amountUsd: Number(amount),
          expectedShares: simulatedShares,
          sharesBefore,
        }),
      );
    }

    onPhase?.("waiting_for_wallet");
    const signer = new CustomSigner(
      userAddress,
      signTx || ((xdr: string, passphrase: string) => signWithFreighter(xdr, passphrase))
    );
    const signed = await prepared.sign(signer);

    let finalSignedXdr = signed.signedXdr;
    if (useFeeBump) {
      onPhase?.("submitting");
      const resp = await apiFetch("/api/relayer/fee-bump", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ innerTxXdr: signed.signedXdr }),
      });
      const { feeBumpXdr } = await resp.json();
      finalSignedXdr = feeBumpXdr;
    }

    const submitted = await SignedTransaction.fromXDR(finalSignedXdr, prepared.meta).submit(RPC_URL);
    onPhase?.("polling");
    const confirmed = await submitted.wait({ timeoutMs: POLL_TIMEOUT_MS, pollIntervalMs: POLL_INTERVAL_MS });

    onPhase?.("success");
    return { success: true, hash: confirmed.hash };
  } catch (err) {
    if (err instanceof SubmissionTimeoutError) {
      const recovery = await attemptRecovery(getVaultClient(), (err as any).txHash, onPhase);
      if (recovery.success) {
        onPhase?.("success");
        return { success: true, hash: recovery.hash };
      }
    }
    onPhase?.("failure");
    const parsed = parseContractError(err);
    return {
      success: false,
      error: parsed.message,
    };
  }
}

/**
 * Withdraw shares from the YieldVault contract using the SDK VaultClient & lifecycle. using the SDK VaultClient & lifecycle.
 */
export async function withdraw(
  userAddress: string,
  shares: bigint,
  onPhase?: TxPhaseCallback,
  signTx?: (xdr: string, networkPassphrase: string) => Promise<string>,
  txSettings?: TxSettings,
): Promise<TxResult> {
  try {
    onPhase?.("simulating");
    const vaultClient = getVaultClient();
    const prepared = await vaultClient.withdraw.prepare({
      to: userAddress,
      shares,
    });

    onPhase?.("waiting_for_wallet");
    const signer = new CustomSigner(
      userAddress,
      signTx || ((xdr: string, passphrase: string) => signWithFreighter(xdr, passphrase))
    );
    const signed = await prepared.sign(signer);

    const submitted = await signed.submit(RPC_URL);
    onPhase?.("polling");
    const confirmed = await submitted.wait({ timeoutMs: POLL_TIMEOUT_MS, pollIntervalMs: POLL_INTERVAL_MS });

    onPhase?.("success");
    return { success: true, hash: confirmed.hash };
  } catch (err) {
    if (err instanceof SubmissionTimeoutError) {
      const recovery = await attemptRecovery(getVaultClient(), (err as any).txHash, onPhase);
      if (recovery.success) {
        onPhase?.("success");
        return { success: true, hash: recovery.hash };
      }
    }
    onPhase?.("failure");
    const parsed = parseContractError(err);
    return {
      success: false,
      error: parsed.message,
    };
  }
}
