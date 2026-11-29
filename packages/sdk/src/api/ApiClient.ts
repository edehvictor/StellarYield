import type {
  ApiCachedGetOptions,
  ApiCachedGetResult,
  ApiCacheEntry,
  ApiCacheStore,
  ApiConfig,
  ApiCursorPage,
  ApiPaginateOptions,
  ApiRequestOptions,
  ApiVaultData,
  HistoricalDataPoint,
  SdkEndpointConfig,
} from "../types";
import {
  ApiCancelledError,
  ApiHttpError,
  ApiNetworkError,
  ApiPaginationError,
  ApiTimeoutError,
  ApiRateLimitError,
  ApiServerError,
  SdkEndpointError,
} from "../errors";
import {
  EndpointConfigState,
  validateEndpointConfig,
  normalizeEndpointUrl,
  resolveSafeDiagnostics,
  type EndpointConfigSnapshot,
  type EndpointConfigUpdateOptions,
  type EndpointConfigUpdateResult,
  type SafeEndpointConfigUpdateOptions,
} from "../endpoint";
import { StaleSimulationConfigError } from "../errors";
import {
  captureSimulationConfig,
  computeSimulationConfigFingerprint,
  resolveFingerprint,
  type SimulationConfig,
  type SimulationConfigSnapshot,
  type SimulationConfigFingerprint,
  type StaleSimulationConfigPolicy,
  type RunWithSimulationConfigOptions,
  type SimulationConfigRunResult,
  runWithSimulationConfig,
} from "../simulationConfig";
import { buildSdkFailureDiagnostics } from "../diagnostics";

export interface ApiRegisteredEndpoint {
  method: "GET" | "POST" | "PUT" | "DELETE" | "PATCH";
  pathPattern: string;
  description: string;
}

export interface YieldItem {
  protocol?: string;
  protocolName?: string;
  asset?: string;
  apy: number;
  totalApy?: number;
  tvl?: number;
  tvlUsd?: number;
  risk?: string;
}

export interface DepositSimulationParams {
  strategyId: string;
  amount: number;
  token: string;
  /** Expected configuration fingerprint. When provided, mismatched snapshots are rejected or refreshed. */
  expectedConfigFingerprint?: string;
  /** Optional immutable configuration snapshot to validate against. */
  configSnapshot?: SimulationConfigSnapshot;
  /** Policy when stale configuration is detected: "reject" (default) or "refresh". */
  onStale?: StaleSimulationConfigPolicy;
  /** Maximum simulation requests when stale configuration is refreshed (default 3). */
  maxAttempts?: number;
  /** Caller state or balance snapshot to preserve upon validation or execution failure. */
  stateSnapshot?: unknown;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_DELAY_MS = 250;
const DEFAULT_SIMULATION_MAX_ATTEMPTS = 3;
const MAX_SIMULATION_ATTEMPTS = 10;
const DEFAULT_RETRYABLE_STATUSES = [408, 429, 500, 502, 503, 504];
const DEFAULT_CACHE_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PAGES = 50;

function isApiCacheEntry(value: unknown): value is ApiCacheEntry<unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const entry = value as { data?: unknown; fetchedAt?: unknown };
  return (
    Object.prototype.hasOwnProperty.call(entry, "data") &&
    typeof entry.fetchedAt === "number" &&
    Number.isFinite(entry.fetchedAt) &&
    entry.fetchedAt >= 0
  );
}

/**
 * Simple in-process cache store for environments without durable storage.
 * Suitable for tests and short-lived processes.
 */
export function createMemoryCacheStore(): ApiCacheStore {
  const map = new Map<string, string>();
  return {
    get<T>(key: string): ApiCacheEntry<T> | null {
      const raw = map.get(key);
      if (!raw) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        return isApiCacheEntry(parsed) ? (parsed as ApiCacheEntry<T>) : null;
      } catch {
        return null;
      }
    },
    set<T>(key: string, entry: ApiCacheEntry<T>): void {
      map.set(key, JSON.stringify(entry));
    },
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }
    const timer = setTimeout(resolve, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function createAbortError(): Error {
  const err = new Error("The operation was aborted");
  err.name = "AbortError";
  return err;
}

function validateDepositSimulationParams(params: DepositSimulationParams): void {
  const errors: string[] = [];
  if (!params || typeof params !== "object") {
    errors.push("params must be an object");
  } else {
    if (typeof params.strategyId !== "string" || params.strategyId.trim() === "") {
      errors.push("strategyId must be a non-empty string");
    }
    if (typeof params.token !== "string" || params.token.trim() === "") {
      errors.push("token must be a non-empty string");
    }
    if (typeof params.amount !== "number" || !Number.isFinite(params.amount) || params.amount <= 0) {
      errors.push("amount must be a positive finite number");
    }
    if (
      params.maxAttempts !== undefined &&
      (typeof params.maxAttempts !== "number" ||
        !Number.isFinite(params.maxAttempts) ||
        !Number.isInteger(params.maxAttempts) ||
        params.maxAttempts < 1)
    ) {
      errors.push("maxAttempts must be a positive integer");
    }
  }

  if (errors.length > 0) {
    throw new SdkEndpointError(
      "Invalid simulation parameters.",
      buildSdkFailureDiagnostics("VALIDATION_FAILED", {
        stage: "request-validation",
        summary: "Simulation input was rejected before any request or state change.",
        remediation: "Provide valid simulation parameters and retry; existing state and balances were preserved.",
        retryable: false,
      }),
      errors,
      "simulate",
      false,
    );
  }
}

function withQueryParam(path: string, key: string, value: string): string {
  const separator = path.includes("?") ? "&" : "?";
  return `${path}${separator}${encodeURIComponent(key)}=${encodeURIComponent(value)}`;
}

function parseCursorPage<T>(path: string, body: unknown): ApiCursorPage<T> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    throw new ApiPaginationError(path, "expected an object with an `items` array");
  }
  const { items, nextCursor } = body as { items?: unknown; nextCursor?: unknown };
  if (!Array.isArray(items)) {
    throw new ApiPaginationError(path, "`items` is not an array");
  }
  if (nextCursor !== undefined && nextCursor !== null) {
    if (typeof nextCursor !== "string" || nextCursor.length === 0) {
      throw new ApiPaginationError(path, "`nextCursor` must be a non-empty string or null");
    }
  }
  return { items: items as T[], nextCursor: nextCursor as string | null | undefined };
}

function isIdempotentMethod(method: string | undefined): boolean {
  const m = (method ?? "GET").toUpperCase();
  return m === "GET" || m === "HEAD" || m === "OPTIONS";
}

/**
 * Combines the client timeout with an optional caller AbortSignal.
 * Distinguishes timeout aborts from caller cancellation.
 */
function createLinkedAbort(
  timeoutMs: number,
  external?: AbortSignal
): { signal: AbortSignal; cleanup: () => void; wasCallerCancel: () => boolean } {
  const controller = new AbortController();
  let callerCancel = false;

  const onExternal = () => {
    callerCancel = true;
    if (!controller.signal.aborted) {
      controller.abort();
    }
  };

  if (external) {
    if (external.aborted) {
      onExternal();
    } else {
      external.addEventListener("abort", onExternal, { once: true });
    }
  }

  const timer = setTimeout(() => {
    if (!controller.signal.aborted) {
      controller.abort();
    }
  }, timeoutMs);

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      external?.removeEventListener("abort", onExternal);
    },
    wasCallerCancel: () => callerCancel || Boolean(external?.aborted),
  };
}

/**
 * ApiClient provides methods to interact with the StellarYield backend API.
 * Every endpoint maps directly to an entry in server/openapi.yaml.
 *
 * Transient failures (timeouts, network errors, retryable HTTP statuses) are
 * retried according to {@link ApiConfig}. Non-idempotent methods are only
 * retried when explicitly marked `retrySafe`. Caller AbortSignals cancel
 * without retries and surface {@link ApiCancelledError}.
 */
export class ApiClient {
  private readonly endpointState: EndpointConfigState<ApiConfig>;
  private config: ApiConfig;
  private timeoutMs: number;
  private maxRetries: number;
  private retryDelayMs: number;
  private retryableStatuses: Set<number>;
  private simulationConfigSnapshot: SimulationConfigSnapshot | null = null;
  private simulationConfigReader?: () => SimulationConfig;

  constructor(config: ApiConfig) {
    const validation = validateEndpointConfig(config);
    if (!validation.valid) {
      throw new SdkEndpointError(
        `Invalid API client configuration: ${validation.errors.join("; ")}`,
        validation.diagnostics,
        validation.errors,
        "simulate",
        false
      );
    }
    this.endpointState = new EndpointConfigState<ApiConfig>(
      { ...config, baseUrl: normalizeEndpointUrl(config.baseUrl) },
      {
        validate: validateEndpointConfig,
        normalize: (candidate) => ({
          ...candidate,
          baseUrl: normalizeEndpointUrl(candidate.baseUrl),
        }),
      }
    );
  }

  private get config(): ApiConfig {
    return this.endpointState.read().config;
  }

  public configureEndpoint(
    config: Partial<SdkEndpointConfig>,
    options?: EndpointConfigUpdateOptions
  ): EndpointConfigSnapshot<ApiConfig> {
    return this.endpointState.commit(config, options);
  }

  public async updateEndpointConfigSafely(
    options: SafeEndpointConfigUpdateOptions<ApiConfig>
  ): Promise<EndpointConfigUpdateResult<ApiConfig>> {
    return this.endpointState.updateSafely(options);
  }

  public getEndpointConfigState(): EndpointConfigSnapshot<ApiConfig> {
    return this.endpointState.read();
  }

  public getEndpointConfigVersion(): number {
    return this.endpointState.getVersion();
  }

  public isEndpointConfigUpdateInFlight(): boolean {
    return this.endpointState.isUpdateInFlight();
  /**
   * Updates endpoint configuration dynamically.
   * If validation fails, throws SdkEndpointError and leaves existing configuration
   * and state unchanged.
   */
  public configureEndpoint(config: Partial<SdkEndpointConfig>): void {
    const candidate = { ...this.config, ...config };
    const validation = validateEndpointConfig(candidate);
    if (!validation.valid) {
      throw new SdkEndpointError(
        `Invalid endpoint configuration update: ${validation.errors.join("; ")}`,
        validation.diagnostics,
        validation.errors,
        "simulate",
        false
      );
    }
    // Apply atomically: derived retry/timeout state is updated together with
    // the config object so a partial update can never leave stale values.
    this.config = {
      ...candidate,
      baseUrl: normalizeEndpointUrl(candidate.baseUrl),
    };
    this.timeoutMs = this.config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.maxRetries = this.config.maxRetries ?? DEFAULT_MAX_RETRIES;
    this.retryDelayMs = this.config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    this.retryableStatuses = new Set(
      this.config.retryableStatuses ?? DEFAULT_RETRYABLE_STATUSES
    );
  }

  public getConfig(): Readonly<ApiConfig> {
    return this.endpointState.read().config;
  }

  public setSimulationConfig(config: SimulationConfig): SimulationConfigSnapshot {
    this.simulationConfigSnapshot = captureSimulationConfig(config);
    return this.simulationConfigSnapshot;
  }

  public setSimulationConfigReader(reader: () => SimulationConfig): void {
    this.simulationConfigReader = reader;
  }

  public getSimulationConfig(): SimulationConfigSnapshot | null {
    if (this.simulationConfigReader) {
      return captureSimulationConfig(this.simulationConfigReader());
    }
    return this.simulationConfigSnapshot;
  }

  public getSimulationConfigFingerprint(): string | null {
    const snapshot = this.getSimulationConfig();
    return snapshot ? snapshot.fingerprint : null;
  }

  public invalidateSimulationConfig(): void {
    this.simulationConfigSnapshot = null;
  }

  /**
   * Run simulation work under an immutable configuration snapshot,
   * with automatic staleness detection and optional refresh retry.
   */
  public async simulateWithConfig<TResult, TState = unknown>(
    options: RunWithSimulationConfigOptions<TResult, TState>
  ): Promise<SimulationConfigRunResult<TResult, TState>> {
    return runWithSimulationConfig(options);
  }

  public getRegisteredEndpoints(): ApiRegisteredEndpoint[] {
    return [
      { method: "GET", pathPattern: "/api/health", description: "System health check" },
      { method: "GET", pathPattern: "/api/yields", description: "Get current yield data" },
      { method: "GET", pathPattern: "/api/yields/history", description: "Historical APY data" },
      { method: "GET", pathPattern: "/api/users/{walletAddress}/pnl", description: "User PnL data" },
      { method: "GET", pathPattern: "/api/leaderboard", description: "User leaderboard" },
      { method: "GET", pathPattern: "/api/referrals/{walletAddress}", description: "Referral info" },
      { method: "POST", pathPattern: "/api/referrals/claim", description: "Claim referral rewards" },
      { method: "POST", pathPattern: "/api/zap/quote", description: "Get token swap quote" },
      { method: "GET", pathPattern: "/api/zap/supported-assets", description: "Get supported zap assets" },
      {
        method: "POST",
        pathPattern: "/api/simulator/deposit",
        description: "Simulate a deposit allocation preview",
      },
    ];
  }

  private throwIfCancelled(path: string, signal?: AbortSignal): void {
    if (signal?.aborted) {
      throw new ApiCancelledError(path);
    }
  }

  private async request<T>(
    path: string,
    options?: RequestInit,
    requestOptions?: ApiRequestOptions
  ): Promise<T> {
    const method = options?.method ?? "GET";
    const mayRetry =
      isIdempotentMethod(method) || requestOptions?.retrySafe === true;
    const externalSignal = requestOptions?.signal;
    const config = this.config;
    const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxRetries = config.maxRetries ?? DEFAULT_MAX_RETRIES;
    const retryDelayMs = config.retryDelayMs ?? DEFAULT_RETRY_DELAY_MS;
    const retryableStatuses = new Set(config.retryableStatuses ?? DEFAULT_RETRYABLE_STATUSES);

    this.throwIfCancelled(path, externalSignal);

    let lastError: Error | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      this.throwIfCancelled(path, externalSignal);

      const linked = createLinkedAbort(timeoutMs, externalSignal);

      try {
        const response = await fetch(`${config.baseUrl}${path}`, {
          ...options,
          signal: linked.signal,
        });

        if (!response.ok) {
          const retryable = retryableStatuses.has(response.status);

          let responseBody: unknown = undefined;
          try {
            responseBody = await response.json();
          } catch {
            // body is empty or non-JSON; safe diagnostics will safely handle insufficient context
          }

          const isValidation = response.status >= 400 && response.status < 500 && response.status !== 408 && response.status !== 429;
          const fallbackStage = isValidation ? "request-validation" : "network-dispatch";
          const diagnostics = resolveSafeDiagnostics(responseBody, fallbackStage, false);
          
          let err: Error;
          if (response.status === 429) {
            const retryAfterHeader = response.headers.get("Retry-After");
            let retryAfterMs: number | undefined;
            if (retryAfterHeader) {
              const secs = Number(retryAfterHeader);
              retryAfterMs = !isNaN(secs) ? secs * 1000 : undefined;
            }
            err = new ApiRateLimitError(path, retryAfterMs, response.statusText, diagnostics);
          } else if (response.status >= 500 && response.status < 600) {
            err = new ApiServerError(path, response.status, response.statusText, diagnostics);
          } else {
            err = new ApiHttpError(path, response.status, response.statusText, retryable, diagnostics);
          }

          if (mayRetry && retryable && attempt < maxRetries) {
            lastError = err as Error;
            await sleep(retryDelayMs * Math.pow(2, attempt), externalSignal);
            continue;
          }
          throw err;
        }

        return (await response.json()) as T;
      } catch (err) {
        if (err instanceof ApiHttpError || err instanceof ApiCancelledError) {
          throw err;
        }

        if (linked.wasCallerCancel() || externalSignal?.aborted) {
          throw new ApiCancelledError(path);
        }

        const normalized = this.normalizeFetchError(
          path,
          err,
          linked.wasCallerCancel(),
          timeoutMs
        );
        if (normalized instanceof ApiCancelledError) {
          throw normalized;
        }
        if (mayRetry && normalized.retryable && attempt < maxRetries) {
          lastError = normalized;
          try {
            await sleep(retryDelayMs * Math.pow(2, attempt), externalSignal);
          } catch {
            throw new ApiCancelledError(path);
          }
          continue;
        }
        throw normalized;
      } finally {
        linked.cleanup();
      }
    }

    throw lastError ?? new ApiNetworkError(path);
  }

  private normalizeFetchError(
    path: string,
    err: unknown,
    callerCancelled: boolean,
    timeoutMs: number
  ): ApiTimeoutError | ApiNetworkError | ApiCancelledError {
    if (
      err instanceof ApiTimeoutError ||
      err instanceof ApiNetworkError ||
      err instanceof ApiCancelledError
    ) {
      return err;
    }

    if (callerCancelled) {
      return new ApiCancelledError(path);
    }

    const name = err instanceof Error ? err.name : "";
    const message = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();

    if (
      name === "AbortError" ||
      name === "TimeoutError" ||
      message.includes("aborted") ||
      message.includes("timeout") ||
      message.includes("timed out")
    ) {
      return new ApiTimeoutError(path, timeoutMs);
    }

    return new ApiNetworkError(path, err);
  }

  async getHealth(requestOptions?: ApiRequestOptions): Promise<{
    database?: string;
    redis?: string;
    indexer?: string;
    horizon?: string;
  }> {
    return this.request<{ database?: string; redis?: string; indexer?: string; horizon?: string }>(
      "/api/health",
      undefined,
      requestOptions
    );
  }

  async getYields(requestOptions?: ApiRequestOptions): Promise<YieldItem[]> {
    return this.request<YieldItem[]>("/api/yields", undefined, requestOptions);
  }

  async getYieldHistory(requestOptions?: ApiRequestOptions): Promise<HistoricalDataPoint[]> {
    return this.request<HistoricalDataPoint[]>("/api/yields/history", undefined, requestOptions);
  }

  async getCurrentAPY(vaultId: string, requestOptions?: ApiRequestOptions): Promise<number> {
    const yields = await this.getYields(requestOptions);
    const match = yields.find(
      (y) => (y.protocol || y.protocolName)?.toLowerCase() === vaultId.toLowerCase()
    );
    return match ? (match.apy ?? match.totalApy ?? 0) : 0;
  }

  async getTVL(vaultId: string, requestOptions?: ApiRequestOptions): Promise<number> {
    const yields = await this.getYields(requestOptions);
    const match = yields.find(
      (y) => (y.protocol || y.protocolName)?.toLowerCase() === vaultId.toLowerCase()
    );
    return match ? (match.tvl ?? match.tvlUsd ?? 0) : 0;
  }

  async getHistoricalData(
    _vaultId: string,
    _days: number = 30,
    requestOptions?: ApiRequestOptions
  ): Promise<HistoricalDataPoint[]> {
    return this.getYieldHistory(requestOptions);
  }

  async getVaultData(vaultId: string, requestOptions?: ApiRequestOptions): Promise<ApiVaultData> {
    const [apy, historicalData] = await Promise.all([
      this.getCurrentAPY(vaultId, requestOptions),
      this.getHistoricalData(vaultId, 30, requestOptions),
    ]);

    const latest = historicalData[historicalData.length - 1];
    return {
      apy,
      tvl: latest?.tvl ?? 0,
      historicalData,
    };
  }

  async getPnL(walletAddress: string, requestOptions?: ApiRequestOptions): Promise<any> {
    return this.request<any>(`/api/users/${walletAddress}/pnl`, undefined, requestOptions);
  }

  async getLeaderboard(
    params?: { metric?: string; timeframe?: string; limit?: number; offset?: number },
    requestOptions?: ApiRequestOptions
  ): Promise<any> {
    const query = new URLSearchParams();
    if (params?.metric) query.set("metric", params.metric);
    if (params?.timeframe) query.set("timeframe", params.timeframe);
    if (params?.limit) query.set("limit", String(params.limit));
    if (params?.offset) query.set("offset", String(params.offset));

    const path = `/api/leaderboard${query.toString() ? `?${query.toString()}` : ""}`;
    return this.request<any>(path, undefined, requestOptions);
  }

  async getReferrals(walletAddress: string, requestOptions?: ApiRequestOptions): Promise<any> {
    return this.request<any>(`/api/referrals/${walletAddress}`, undefined, requestOptions);
  }

  async claimReferral(
    address: string,
    requestOptions?: ApiRequestOptions
  ): Promise<{ amount: string; txHash: string }> {
    return this.request<{ amount: string; txHash: string }>(
      "/api/referrals/claim",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ address }),
      },
      requestOptions
    );
  }

  async getZapQuote(
    fromAsset: string,
    toAsset: string,
    amount: string,
    requestOptions?: ApiRequestOptions
  ): Promise<any> {
    return this.request<any>(
      "/api/zap/quote",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ fromAsset, toAsset, amount }),
      },
      { retrySafe: requestOptions?.retrySafe ?? true, signal: requestOptions?.signal }
    );
  }

  async simulateDeposit(
    params: DepositSimulationParams,
    requestOptions?: ApiRequestOptions
  ): Promise<any> {
    validateDepositSimulationParams(params);
    let expectedFingerprint =
      params.expectedConfigFingerprint ??
      (params.configSnapshot ? params.configSnapshot.fingerprint : undefined);
    const refreshStaleConfig = params.onStale === "refresh";
    const requestedAttempts = params.maxAttempts ?? DEFAULT_SIMULATION_MAX_ATTEMPTS;
    const maxAttempts = refreshStaleConfig
      ? Math.min(
          MAX_SIMULATION_ATTEMPTS,
          Math.max(
            1,
            Number.isFinite(requestedAttempts)
              ? Math.floor(requestedAttempts)
              : DEFAULT_SIMULATION_MAX_ATTEMPTS
          )
        )
      : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let liveSnapshot = this.getSimulationConfig();

      if (expectedFingerprint && liveSnapshot && expectedFingerprint !== liveSnapshot.fingerprint) {
        if (refreshStaleConfig && this.simulationConfigReader) {
          liveSnapshot = captureSimulationConfig(this.simulationConfigReader());
          this.simulationConfigSnapshot = liveSnapshot;
          expectedFingerprint = liveSnapshot.fingerprint;
        } else {
          throw new StaleSimulationConfigError(
            `Simulation configuration snapshot is stale (expected ${expectedFingerprint}, current ${liveSnapshot.fingerprint})`,
            {
              expectedFingerprint,
              actualFingerprint: liveSnapshot.fingerprint,
              attempts: attempt,
              statePreserved: true,
              preservedState: params.stateSnapshot,
            }
          );
        }
      }

      const response = await this.request<any>(
        "/api/simulator/deposit",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            strategyId: params.strategyId,
            amount: params.amount,
            token: params.token,
          }),
        },
        { retrySafe: requestOptions?.retrySafe ?? true, signal: requestOptions?.signal }
      );

      // Verify the configuration hasn't drifted while the request was in flight
      if (this.simulationConfigReader && liveSnapshot) {
        const afterLiveSnapshot = captureSimulationConfig(this.simulationConfigReader());
        if (afterLiveSnapshot.fingerprint !== liveSnapshot.fingerprint) {
          if (refreshStaleConfig && attempt < maxAttempts) {
            this.simulationConfigSnapshot = afterLiveSnapshot;
            expectedFingerprint = afterLiveSnapshot.fingerprint;
            continue;
          }

          throw new StaleSimulationConfigError(
            `Simulation configuration drifted during request execution (snapshot ${liveSnapshot.fingerprint}, current ${afterLiveSnapshot.fingerprint})`,
            {
              expectedFingerprint: liveSnapshot.fingerprint,
              actualFingerprint: afterLiveSnapshot.fingerprint,
              attempts: attempt,
              statePreserved: true,
              preservedState: params.stateSnapshot,
            }
          );
        }
      }

      return {
        ...response,
        configFingerprint: liveSnapshot ? liveSnapshot.fingerprint : expectedFingerprint,
        simulationAttempts: attempt,
      };
    }

    throw new StaleSimulationConfigError("Simulation configuration remained stale after retries", {
      expectedFingerprint: expectedFingerprint ?? null,
      actualFingerprint: this.getSimulationConfigFingerprint(),
      attempts: maxAttempts,
      statePreserved: true,
      preservedState: params.stateSnapshot,
    });
  }

  async getZapSupportedAssets(
    requestOptions?: ApiRequestOptions
  ): Promise<{ code: string; issuer?: string; name?: string }[]> {
    return this.request<{ code: string; issuer?: string; name?: string }[]>(
      "/api/zap/supported-assets",
      undefined,
      requestOptions
    );
  }

  async *paginate<T>(
    path: string,
    options?: ApiPaginateOptions
  ): AsyncGenerator<ApiCursorPage<T>, void, undefined> {
    const maxPages = options?.maxPages ?? DEFAULT_MAX_PAGES;
    const maxItems = options?.maxItems;
    const cursorParam = options?.cursorParam ?? "cursor";
    const requestOptions: ApiRequestOptions = {
      retrySafe: options?.retrySafe,
      signal: options?.signal,
    };

    const seenCursors = new Set<string>();
    let cursor: string | null | undefined;
    let yielded = 0;

    for (let page = 0; page < maxPages; page++) {
      const pagePath = cursor ? withQueryParam(path, cursorParam, cursor) : path;
      const body = await this.request<unknown>(pagePath, undefined, requestOptions);
      const parsed = parseCursorPage<T>(pagePath, body);

      let items = parsed.items;
      if (maxItems !== undefined && yielded + items.length > maxItems) {
        items = items.slice(0, Math.max(0, maxItems - yielded));
      }
      yielded += items.length;
      yield { items, nextCursor: parsed.nextCursor ?? null };

      cursor = parsed.nextCursor;
      if (!cursor || (maxItems !== undefined && yielded >= maxItems)) return;
      if (seenCursors.has(cursor)) {
        throw new ApiPaginationError(pagePath, `cursor '${cursor}' was returned twice`);
      }
      seenCursors.add(cursor);
    }
  }

  async getAllPages<T>(path: string, options?: ApiPaginateOptions): Promise<T[]> {
    const all: T[] = [];
    for await (const page of this.paginate<T>(path, options)) {
      all.push(...page.items);
    }
    return all;
  }

  async cachedGet<T>(
    path: string,
    options?: ApiCachedGetOptions
  ): Promise<ApiCachedGetResult<T>> {
    const store = this.config.cacheStore;
    const key = `sy_api_get:${options?.cacheKey ?? path}`;
    const maxAgeMs = options?.maxAgeMs ?? DEFAULT_CACHE_MAX_AGE_MS;

    const readCached = async (): Promise<ApiCacheEntry<T> | null> => {
      if (!store) return null;
      const entry = await store.get<T>(key);
      if (!entry || typeof entry.fetchedAt !== "number") return null;
      if (Date.now() - entry.fetchedAt > maxAgeMs) return null;
      return entry;
    };

    const cached = await readCached();

    try {
      const data = await this.request<T>(path, undefined, options);
      const fetchedAt = Date.now();
      if (store) {
        try {
          await store.set(key, { data, fetchedAt });
        } catch {}
      }
      return { data, fetchedAt, fromCache: false, offline: false, error: null };
    } catch (err) {
      if (err instanceof ApiCancelledError) {
        throw err;
      }

      const offline =
        err instanceof ApiNetworkError || err instanceof ApiTimeoutError;

      if (cached) {
        return {
          data: cached.data,
          fetchedAt: cached.fetchedAt,
          fromCache: true,
          offline,
          error: null,
        };
      }

      return {
        data: null,
        fetchedAt: null,
        fromCache: false,
        offline,
        error: err instanceof Error ? err.message : "Request failed",
      };
    }
  }
}
