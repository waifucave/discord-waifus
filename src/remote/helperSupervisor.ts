import { randomBytes } from "node:crypto";
import path from "node:path";
import type { Logger } from "../backend/logger.js";
import type { RemoteRequestBridge } from "../backend/remoteAccess/requestBridge.js";
import { remoteRolePaths } from "./paths.js";
import { RemoteDiagnosticLog, remoteDiagnosticCode, type RemoteDiagnosticOperation } from "./diagnosticLog.js";
import { HELPER_DEBUG_LOG_ENV, HelperDebugLog, helperSupportsDebugLog } from "./helperDebugLog.js";
import {
  INITIAL_REQUIRED_CAPABILITIES,
  SemVerSchema,
  Uint64DecimalSchema,
  type ComponentHello,
  type ControlProfileV1,
  type RuntimePurpose
} from "../shared/schemas/remoteProtocol.js";
import { RemoteAccessErrorCodeSchema } from "../shared/schemas/remoteLifecycle.js";
import type {
  GetResetStatusCommand,
  IdentityResetReceiptV1,
  ResetIdentityCommand
} from "../shared/schemas/remoteAccess.js";
import type {
  ApprovePairingInputV1,
  PairInvitationV1,
  PairStartInput,
  PendingPairingRequestListV1,
  RenameTrustedDeviceInputV1,
  TrustedDeviceListV1,
  TrustedDeviceSummaryV1
} from "../shared/schemas/remoteLifecycle.js";
import {
  HELPER_CIRCUIT_RECOVERY_DELAYS_MS,
  HELPER_FAILURE_LIMIT,
  HELPER_FAILURE_WINDOW_MS,
  HELPER_GRACEFUL_DRAIN_MS,
  HELPER_HELLO_TIMEOUT_MS,
  HELPER_RESTART_DELAYS_MS,
  HelperSupervisorError,
  parseHelperIdentityStatus,
  parseHelperHello,
  parseHelperRuntimeStatus,
  parseHelperTarget,
  parseNegotiatedCapabilities,
  parseNegotiatedProtocol,
  type AuthenticatedHelperClient,
  type HelperActivationCancel,
  type HelperActivationPoll,
  type HelperActivationStart,
  type HelperDeviceDescriptor,
  type HelperIdentityStatus,
  type HelperPairStart,
  type HelperPairPoll,
  type HelperPairCancel,
  type HelperPairingApprovalRequestBinding,
  type HelperCompletedPair,
  type HelperConfirmedAdminActor,
  type HelperDeviceRevocationRecovery,
  type HelperLaunch,
  type HelperPackageResolver,
  type HelperProcessFactory,
  type HelperRemoteRequest,
  type HelperRemoteResponse,
  type HelperRequestActor,
  type HelperRole,
  type HelperRuntimeStatus,
  type HelperSupervisorSnapshot,
  type VerifiedHelperSelection
} from "./helperTypes.js";

type TimerHandle = ReturnType<typeof setTimeout>;

export type HelperSupervisorOptions = {
  role: HelperRole;
  dataRoot: string;
  appVersion: string;
  buildId: string;
  controlProfile: ControlProfileV1;
  runtimePurpose: RuntimePurpose;
  packageResolver: HelperPackageResolver;
  processFactory: HelperProcessFactory;
  logger: Logger;
  /**
   * Read before every helper launch: true starts the helper with its opt-in redacted network log
   * (`remoteAccess.helperDebugLog`) and stores its stderr in a private capped file. Absent or false:
   * the helper's environment is unchanged and its stderr is drained and discarded.
   */
  helperDebugLog?: () => boolean | Promise<boolean>;
  randomBytes?: (size: number) => Uint8Array;
  now?: () => number;
  jitter?: () => number;
  setTimeout?: typeof setTimeout;
  clearTimeout?: typeof clearTimeout;
};

const FORK_COMMIT_PATTERN = /^[0-9a-f]{40}$/u;

/** The Linux native vault needs the session bus, never the parent's credential environment. */
export function protectedHelperEnvironment(
  platform: NodeJS.Platform = process.platform,
  environment: NodeJS.ProcessEnv = process.env
): Readonly<Record<string, string>> {
  const address = environment.DBUS_SESSION_BUS_ADDRESS;
  if (platform !== "linux" || !address || address.length > 4096) return Object.freeze({});
  // D-Bus permits fallback addresses. Every entry must be a connectable local Unix socket;
  // accepting just the first would allow a later TCP or executable transport on failure.
  for (const entry of address.split(";")) {
    if (!entry.startsWith("unix:")) return Object.freeze({});
    const values = new Map<string, string>();
    for (const parameter of entry.slice(5).split(",")) {
      const match = /^(path|abstract|guid)=((?:[-0-9A-Za-z_/.\*]|%[0-9A-Fa-f]{2})+)$/u.exec(parameter);
      if (!match || values.has(match[1]!)) return Object.freeze({});
      // Decode bytes only to validate local socket names; forward the original spec-encoded address.
      const value = match[2]!.replace(/%([0-9A-Fa-f]{2})/gu, (_whole, hex: string) => String.fromCharCode(parseInt(hex, 16)));
      if (/[\x00-\x1f\x7f]/u.test(value)) return Object.freeze({});
      values.set(match[1]!, value);
    }
    if (values.has("path") === values.has("abstract")) return Object.freeze({});
    if (values.has("path") && !values.get("path")!.startsWith("/")) return Object.freeze({});
    if (values.has("guid") && !/^[0-9a-f]{32}$/u.test(values.get("guid")!)) return Object.freeze({});
  }
  return Object.freeze({ DBUS_SESSION_BUS_ADDRESS: address });
}

function initialRuntimeStatus(): HelperRuntimeStatus {
  return {
    activationState: "activation_required",
    controlState: "inactive",
    directState: "inactive",
    lastDirectAt: null,
    lastErrorCode: null
  };
}

function initialSnapshot(): HelperSupervisorSnapshot {
  return Object.freeze({
    state: "disabled",
    helperVersion: null,
    releaseSequence: null,
    forkCommit: null,
    target: null,
    protocol: null,
    capabilities: Object.freeze([]),
    runtimeStatus: Object.freeze(initialRuntimeStatus()),
    lastErrorCode: null,
    consecutiveFailures: 0,
    restartScheduled: false
  });
}

function errorCode(error: unknown): HelperSupervisorError["code"] {
  const candidate = error && typeof error === "object"
    ? (error as { code?: unknown }).code
    : undefined;
  const parsed = RemoteAccessErrorCodeSchema.safeParse(candidate);
  return parsed.success ? parsed.data : "helper_unavailable";
}

function asSupervisorError(error: unknown): HelperSupervisorError {
  if (error instanceof HelperSupervisorError) return error;
  return new HelperSupervisorError(errorCode(error), "Remote helper lifecycle step failed.");
}

function protocolWithin(
  value: { major: number; minor: number },
  minimum: { major: number; minor: number },
  maximum: { major: number; minor: number }
): boolean {
  return value.major === minimum.major
    && value.major === maximum.major
    && value.minor >= minimum.minor
    && value.minor <= maximum.minor;
}

function validatedSelection(value: VerifiedHelperSelection): VerifiedHelperSelection {
  if (!path.isAbsolute(value.binaryPath) || path.normalize(value.binaryPath) !== value.binaryPath) {
    throw new HelperSupervisorError("helper_signature_invalid", "Verified helper path is invalid.");
  }
  const helperVersion = SemVerSchema.parse(value.helperVersion);
  const releaseSequence = Uint64DecimalSchema.parse(value.releaseSequence);
  if (BigInt(releaseSequence) < 1n || !FORK_COMMIT_PATTERN.test(value.forkCommit)) {
    throw new HelperSupervisorError("helper_signature_invalid", "Verified helper metadata is invalid.");
  }
  const target = parseHelperTarget(value.target);
  const capabilities = parseNegotiatedCapabilities(value.capabilities);
  for (const capability of INITIAL_REQUIRED_CAPABILITIES) {
    if (!capabilities.includes(capability)) {
      throw new HelperSupervisorError("helper_incompatible", "Verified helper lacks a required capability.");
    }
  }
  const minimum = parseNegotiatedProtocol(value.ipcProtocol.minimum);
  const maximum = parseNegotiatedProtocol(value.ipcProtocol.maximum);
  if (
    minimum.major !== maximum.major
    || minimum.minor > maximum.minor
    || minimum.major !== 1
  ) {
    throw new HelperSupervisorError("helper_incompatible", "Verified helper IPC range is incompatible.");
  }
  return Object.freeze({
    binaryPath: value.binaryPath,
    helperVersion,
    releaseSequence,
    forkCommit: value.forkCommit,
    target,
    capabilities,
    ipcProtocol: Object.freeze({ minimum, maximum })
  });
}

function unixEndpoint(dataRoot: string, role: HelperRole): string {
  // Keep the basename deliberately tiny: macOS limits pathname Unix sockets to 103 bytes, while
  // the runtime directory must remain inside the selected data root for ownership isolation.
  const endpoint = remoteRolePaths(dataRoot, role).parentEndpoint;
  if (Buffer.byteLength(endpoint, "utf8") > 103) {
    throw new HelperSupervisorError(
      "helper_unavailable",
      "Remote helper Unix endpoint exceeds the portable path limit."
    );
  }
  return endpoint;
}

function windowsEndpoint(endpointToken: Uint8Array): string {
  return `\\\\.\\pipe\\waifus-parent.${Buffer.from(endpointToken).toString("base64url")}`;
}

function validateAuthenticatedClient(
  client: AuthenticatedHelperClient,
  selection: VerifiedHelperSelection,
  controlProfile: ControlProfileV1,
  runtimePurpose: RuntimePurpose
): AuthenticatedHelperClient {
  const hello = parseHelperHello(client.hello);
  const protocol = parseNegotiatedProtocol(client.negotiatedProtocol);
  const capabilities = parseNegotiatedCapabilities(client.negotiatedCapabilities);
  if (
    hello.component !== "ts_connect"
    || hello.componentVersion !== selection.helperVersion
    || hello.controlProfile !== controlProfile
    || hello.runtimePurpose !== runtimePurpose
    || !protocolWithin(protocol, selection.ipcProtocol.minimum, selection.ipcProtocol.maximum)
  ) {
    throw new HelperSupervisorError("helper_incompatible", "Authenticated helper HELLO is incompatible.");
  }
  for (const required of INITIAL_REQUIRED_CAPABILITIES) {
    if (!capabilities.includes(required)) {
      throw new HelperSupervisorError("helper_incompatible", "Negotiated helper capability is missing.");
    }
  }
  parseHelperRuntimeStatus(client.currentStatus());
  return client;
}

export class HelperSupervisor {
  readonly #options: HelperSupervisorOptions;
  readonly #now: () => number;
  readonly #randomBytes: (size: number) => Uint8Array;
  readonly #jitter: () => number;
  readonly #setTimeout: typeof setTimeout;
  readonly #clearTimeout: typeof clearTimeout;
  readonly #listeners = new Set<(snapshot: HelperSupervisorSnapshot) => void>();
  readonly #diagnostics: RemoteDiagnosticLog;
  #debugLog: HelperDebugLog | undefined;
  #snapshot = initialSnapshot();
  #launch: HelperLaunch | undefined;
  #client: AuthenticatedHelperClient | undefined;
  #requestBridge: RemoteRequestBridge | undefined;
  #desiredRuntime: Readonly<{ selectedPairId?: string }> | undefined;
  #runtimeActive = false;
  #identityStatus: HelperIdentityStatus | undefined;
  #unsubscribeStatus: (() => void) | undefined;
  #attemptPromise: Promise<void> | undefined;
  #restartTimer: TimerHandle | undefined;
  #failureTimes: number[] = [];
  #circuitOpen = false;
  #recoveryAttempts = 0;
  #generation = 0;
  #reconnectPromise: Promise<void> | undefined;
  #closing = false;

  constructor(options: HelperSupervisorOptions) {
    this.#options = options;
    this.#diagnostics = new RemoteDiagnosticLog({ dataRoot: options.dataRoot, role: options.role });
    this.#now = options.now ?? Date.now;
    this.#randomBytes = options.randomBytes ?? randomBytes;
    this.#jitter = options.jitter ?? Math.random;
    this.#setTimeout = options.setTimeout ?? setTimeout;
    this.#clearTimeout = options.clearTimeout ?? clearTimeout;
  }

  snapshot(): HelperSupervisorSnapshot {
    return this.#snapshot;
  }

  subscribe(listener: (snapshot: HelperSupervisorSnapshot) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  identityStatus(): HelperIdentityStatus | null {
    return this.#identityStatus ? structuredClone(this.#identityStatus) : null;
  }

  attachRequestBridge(bridge: RemoteRequestBridge): void {
    if (this.#options.role !== "host") {
      throw new HelperSupervisorError(
        "helper_incompatible",
        "Only a host-role helper supervisor may attach the Fastify request bridge."
      );
    }
    if (this.#requestBridge && this.#requestBridge !== bridge) {
      throw new HelperSupervisorError("helper_incompatible", "Remote request bridge cannot be replaced.");
    }
    this.#requestBridge = bridge;
    this.#client?.attachRequestBridge(bridge);
  }

  async start(): Promise<void> {
    if (this.#closing) {
      throw new HelperSupervisorError("helper_unavailable", "Remote helper supervisor is closed.");
    }
    if (this.#snapshot.state === "ready") return;
    await this.#runAttempt();
  }

  async reconnect(): Promise<void> {
    if (this.#reconnectPromise) return this.#reconnectPromise;
    const operation = this.#replaceLaunch();
    this.#reconnectPromise = operation;
    try {
      await operation;
    } finally {
      if (this.#reconnectPromise === operation) this.#reconnectPromise = undefined;
    }
  }

  async #replaceLaunch(): Promise<void> {
    // Let an authenticating attempt and its cleanup settle before replacing it.
    // Reusing an invalidated in-flight attempt can strand the supervisor in starting.
    await this.#attemptPromise;
    if (this.#closing) {
      throw new HelperSupervisorError("helper_unavailable", "Remote helper supervisor is closed.");
    }
    this.#cancelRestart();
    this.#resetFailureCircuit();
    this.#update({ consecutiveFailures: 0, restartScheduled: false });
    if (this.#launch) await this.#shutdownCurrentLaunch();
    await this.#runAttempt();
  }

  async stop(): Promise<void> {
    if (this.#closing) return;
    this.#generation += 1;
    this.#cancelRestart();
    this.#resetFailureCircuit();
    this.#desiredRuntime = undefined;
    await this.#shutdownCurrentLaunch();
    this.#update(initialSnapshot());
  }

  async beginActivation(operationId: string): Promise<HelperActivationStart> {
    return this.#operation("activation_begin", () => this.#readyClient().beginActivation(operationId));
  }

  async pollActivation(operationId: string): Promise<HelperActivationPoll> {
    const client = this.#readyClient();
    const result = await this.#operation("activation_poll", () => client.pollActivation(operationId));
    if (result.state === "failed") this.#diagnostics.record({ event: "operation_failed", operation: "activation_poll", code: result.errorCode });
    if (result.state === "completed" && this.#client === client && !this.#closing) {
      const identityStatus = parseHelperIdentityStatus(await client.identityStatus());
      if (this.#client === client && !this.#closing) {
        this.#identityStatus = identityStatus;
        this.#update({ runtimeStatus: { ...this.#snapshot.runtimeStatus, activationState: identityStatus.activationState } });
      }
    }
    return result;
  }

  async cancelActivation(operationId: string): Promise<HelperActivationCancel> {
    return this.#operation("activation_cancel", () => this.#readyClient().cancelActivation(operationId));
  }

  async beginPair(
    operationId: string,
    input: PairStartInput,
    descriptor: HelperDeviceDescriptor
  ): Promise<HelperPairStart> {
    return this.#operation("pair_begin", () => this.#readyClient().beginPair(operationId, input, descriptor));
  }

  async pollPair(operationId: string): Promise<HelperPairPoll> {
    const result = await this.#operation("pair_poll", () => this.#readyClient().pollPair(operationId));
    if (result.state === "failed") this.#diagnostics.record({ event: "operation_failed", operation: "pair_poll", code: result.errorCode });
    return result;
  }

  async cancelPair(operationId: string): Promise<HelperPairCancel> {
    return this.#operation("pair_cancel", () => this.#readyClient().cancelPair(operationId));
  }

  async consumeCompletedPair(operationId: string): Promise<HelperCompletedPair> {
    return this.#operation("pair_complete", () => this.#readyClient().consumeCompletedPair(operationId));
  }

  async startRuntime(selectedPairId?: string): Promise<HelperRuntimeStatus> {
    this.#desiredRuntime = Object.freeze({
      ...(selectedPairId !== undefined ? { selectedPairId } : {})
    });
    const status = await this.#operation("runtime_start", () => this.#readyClient().startRuntime(selectedPairId));
    this.#runtimeActive = true;
    this.#update({ runtimeStatus: status, lastErrorCode: status.lastErrorCode });
    return status;
  }

  async runtimeStatus(): Promise<HelperRuntimeStatus> {
    const status = await this.#operation("runtime_status", () => this.#readyClient().runtimeStatus());
    this.#update({ runtimeStatus: status, lastErrorCode: status.lastErrorCode });
    return status;
  }

  async reconnectRuntime(): Promise<HelperRuntimeStatus> {
    // An explicit host reconnect is also recovery from a failed helper launch. The enabled
    // host service has already checked activation, loopback bind and bundled dashboard.
    // Remember the desired runtime even when the original startup failed before startRuntime.
    if (this.#options.role === "host") {
      this.#desiredRuntime ??= Object.freeze({});
      if (this.#snapshot.state !== "ready") {
        await this.reconnect(); // clears the failure circuit; restores the desired runtime
        this.#readyClient(); // the attempt can fail closed without throwing
        if (this.#runtimeActive) return this.#snapshot.runtimeStatus;
      }
    }
    const client = this.#readyClient();
    const desired = this.#desiredRuntime;
    const status = await this.#operation("runtime_reconnect", async () => !this.#runtimeActive && desired
      ? await client.startRuntime(desired.selectedPairId)
      : await client.reconnectRuntime());
    this.#runtimeActive = true;
    this.#update({ runtimeStatus: status, lastErrorCode: status.lastErrorCode });
    return status;
  }

  async stopRuntime(): Promise<HelperRuntimeStatus> {
    this.#desiredRuntime = undefined;
    const status = await this.#operation("runtime_stop", () => this.#readyClient().stopRuntime());
    this.#runtimeActive = false;
    this.#update({ runtimeStatus: status, lastErrorCode: status.lastErrorCode });
    return status;
  }

  async registerGatewayLaunch(gatewayLaunchId: string, expiresAt: string): Promise<void> {
    await this.#operation("gateway_launch", () => this.#readyClient().registerGatewayLaunch(gatewayLaunchId, expiresAt));
  }

  async requestSignedSelfRevocation(pairId: string): Promise<boolean> {
    return this.#readyClient().requestSignedSelfRevocation(pairId);
  }

  async forgetRememberedHost(pairId: string): Promise<void> {
    await this.#readyClient().forgetRememberedHost(pairId);
  }

  async createInvitation(
    actor: HelperConfirmedAdminActor,
    idempotencyKey: string,
    descriptor: HelperDeviceDescriptor
  ): Promise<PairInvitationV1> {
    return this.#operation("invitation_create", () => this.#readyClient().createInvitation(actor, idempotencyKey, descriptor));
  }

  async cancelInvitation(
    invitationId: string,
    actor: HelperConfirmedAdminActor
  ): Promise<void> {
    await this.#readyClient().cancelInvitation(invitationId, actor);
  }

  async listPairingRequests(
    actor: HelperRequestActor
  ): Promise<PendingPairingRequestListV1> {
    return this.#operation("pairing_requests", () => this.#readyClient().listPairingRequests(actor));
  }

  async approvePairingRequest(
    requestId: string,
    input: ApprovePairingInputV1,
    actor: HelperConfirmedAdminActor,
    requestBinding: HelperPairingApprovalRequestBinding
  ): Promise<void> {
    await this.#operation("pairing_approve", () => this.#readyClient().approvePairingRequest(requestId, input, actor, requestBinding));
  }

  async rejectPairingRequest(
    requestId: string,
    actor: HelperRequestActor
  ): Promise<void> {
    await this.#operation("pairing_reject", () => this.#readyClient().rejectPairingRequest(requestId, actor));
  }

  async listDevices(): Promise<TrustedDeviceListV1> {
    return this.#readyClient().listDevices();
  }

  async renameDevice(
    deviceId: string,
    input: RenameTrustedDeviceInputV1,
    actor: HelperRequestActor
  ): Promise<TrustedDeviceSummaryV1> {
    return this.#readyClient().renameDevice(deviceId, input, actor);
  }

  async revokeDevice(
    deviceId: string,
    actor: HelperConfirmedAdminActor
  ): Promise<void> {
    await this.#operation("device_revoke", () => this.#readyClient().revokeDevice(deviceId, actor));
  }

  async reconcileDeviceRevocation(
    input: HelperDeviceRevocationRecovery
  ): Promise<void> {
    await this.#readyClient().reconcileDeviceRevocation(input);
  }

  async resetIdentity(input: ResetIdentityCommand): Promise<IdentityResetReceiptV1> {
    const receipt = await this.#readyClient().resetIdentity(input);
    this.#generation += 1;
    this.#cancelRestart();
    this.#resetFailureCircuit();
    this.#desiredRuntime = undefined;
    this.#identityStatus = undefined;
    await this.#shutdownCurrentLaunch();
    this.#update(initialSnapshot());
    return receipt;
  }

  async getResetStatus(input: GetResetStatusCommand): Promise<IdentityResetReceiptV1> {
    return this.#readyClient().getResetStatus(input);
  }

  async request(input: HelperRemoteRequest): Promise<HelperRemoteResponse> {
    const response = await this.#operation("request", () => this.#readyClient().request(input));
    if (response.statusCode >= 400) this.#diagnostics.record({ event: "request_failed", operation: "request", responseClass: response.statusCode >= 500 ? "5xx" : "4xx" });
    response.body.once("error", () => this.#diagnostics.record({ event: "request_failed", operation: "request", code: "other" }));
    return response;
  }

  async #operation<T>(operation: RemoteDiagnosticOperation, action: () => Promise<T>): Promise<T> {
    try { return await action(); }
    catch (error) {
      this.#diagnostics.record({ event: "operation_failed", operation, code: remoteDiagnosticCode(error) });
      throw error;
    }
  }

  async close(): Promise<void> {
    if (this.#closing) return;
    this.#closing = true;
    this.#generation += 1;
    this.#cancelRestart();
    this.#resetFailureCircuit();
    this.#desiredRuntime = undefined;
    await this.#shutdownCurrentLaunch();
    this.#update({
      ...initialSnapshot(),
      consecutiveFailures: this.#snapshot.consecutiveFailures
    });
    await this.#diagnostics.flush();
    await this.#debugLog?.close();
  }

  /** The debug log for this launch, or null when the setting is off or its writer has failed. */
  async #debugLogForLaunch(): Promise<HelperDebugLog | null> {
    const setting = this.#options.helperDebugLog;
    if (!setting) return null;
    let enabled = false;
    try { enabled = (await setting()) === true; } catch { enabled = false; }
    if (!enabled) return null;
    try {
      this.#debugLog ??= new HelperDebugLog({ dataRoot: this.#options.dataRoot, role: this.#options.role });
    } catch { return null; }
    return this.#debugLog.failed ? null : this.#debugLog;
  }

  async #runAttempt(): Promise<void> {
    if (this.#attemptPromise) return this.#attemptPromise;
    const promise = this.#attempt();
    this.#attemptPromise = promise;
    try {
      await promise;
    } finally {
      if (this.#attemptPromise === promise) this.#attemptPromise = undefined;
    }
  }

  async #attempt(): Promise<void> {
    // This attempt supersedes any armed restart/recovery timer.
    this.#cancelRestart();
    const generation = ++this.#generation;
    this.#update({ state: "starting", restartScheduled: false, lastErrorCode: null });
    let launch: HelperLaunch | undefined;
    let client: AuthenticatedHelperClient | undefined;
    try {
      const selection = validatedSelection(await this.#options.packageResolver.resolve({
        role: this.#options.role,
        dataRoot: this.#options.dataRoot,
        appVersion: this.#options.appVersion
      }));
      // No await at all without the option, so launch timing is exactly as before.
      const debugLog = this.#options.helperDebugLog && helperSupportsDebugLog(selection.helperVersion)
        ? await this.#debugLogForLaunch()
        : null;
      const capability = Buffer.from(this.#randomBytes(32));
      if (capability.byteLength !== 32) {
        capability.fill(0);
        throw new HelperSupervisorError("helper_unavailable", "Parent capability source returned invalid bytes.");
      }
      const nonce = Buffer.from(this.#randomBytes(32));
      if (nonce.byteLength !== 32) {
        capability.fill(0);
        nonce.fill(0);
        throw new HelperSupervisorError("helper_unavailable", "Parent nonce source returned invalid bytes.");
      }
      const parentHello = parseHelperHello({
        protocol: { major: 1, minor: 0 },
        component: "discord_waifus",
        componentVersion: this.#options.appVersion,
        buildId: this.#options.buildId,
        nonce: nonce.toString("base64url"),
        capabilities: { required: [...INITIAL_REQUIRED_CAPABILITIES], optional: [] },
        controlProfile: this.#options.controlProfile,
        runtimePurpose: this.#options.runtimePurpose
      });
      nonce.fill(0);
      let endpoint: string;
      if (selection.target.os === "win32") {
        const endpointToken = Buffer.from(this.#randomBytes(16));
        if (endpointToken.byteLength !== 16) {
          capability.fill(0);
          endpointToken.fill(0);
          throw new HelperSupervisorError("helper_unavailable", "Pipe endpoint source returned invalid bytes.");
        }
        endpoint = windowsEndpoint(endpointToken);
        endpointToken.fill(0);
      } else {
        endpoint = unixEndpoint(this.#options.dataRoot, this.#options.role);
      }
      try {
        debugLog?.write(`${new Date(this.#now()).toISOString()} discord-waifus: ${this.#options.role} helper launch, debug log on\n`);
        launch = await this.#options.processFactory.launch({
          role: this.#options.role,
          dataRoot: this.#options.dataRoot,
          binaryPath: selection.binaryPath,
          argv: Object.freeze(["supervised", "--parent-endpoint", endpoint]),
          environment: debugLog
            ? Object.freeze({ ...protectedHelperEnvironment(), [HELPER_DEBUG_LOG_ENV]: "1" })
            : protectedHelperEnvironment(),
          ...(debugLog ? { stderrSink: debugLog } : {}),
          parentEndpoint: endpoint,
          parentCapability: capability,
          parentHello
        });
      } finally {
        capability.fill(0);
      }
      this.#launch = launch;
      client = await this.#awaitAuthenticated(launch);
      validateAuthenticatedClient(
        client,
        selection,
        this.#options.controlProfile,
        this.#options.runtimePurpose
      );
      if (this.#requestBridge) client.attachRequestBridge(this.#requestBridge);
      const identityStatus = parseHelperIdentityStatus(await client.identityStatus());
      let runtimeStatus = parseHelperRuntimeStatus({
        ...client.currentStatus(),
        activationState: identityStatus.activationState
      });
      let runtimeStarted = false;
      const desiredRuntime = this.#desiredRuntime;
      if (desiredRuntime) {
        try {
          runtimeStatus = await client.startRuntime(desiredRuntime.selectedPairId);
          runtimeStarted = true;
        } catch (error) {
          // A remembered remote grant can be denied while the parent stays
          // alive. An authenticated command rejection is a connection failure,
          // not a failed helper launch. Transport/protocol failures remain fatal.
          if (this.#options.role !== "remote" || desiredRuntime.selectedPairId === undefined
            || !(error instanceof HelperSupervisorError) || error.code !== "helper_unavailable") throw error;
          const stopped = parseHelperRuntimeStatus(await client.stopRuntime());
          if (stopped.controlState !== "inactive" || stopped.directState !== "inactive") {
            throw new HelperSupervisorError("helper_incompatible", "Helper runtime cleanup did not become inactive.");
          }
          runtimeStatus = {
            ...stopped,
            controlState: "unavailable",
            directState: "direct_unavailable",
            lastDirectAt: null,
            lastErrorCode: error.code
          };
          this.#diagnostics.record({ event: "runtime_restore_failed", code: error.code });
          this.#options.logger.warn("Remote helper runtime restoration unavailable", { role: this.#options.role, code: error.code });
        }
        // Keep validation outside the recoverable command-rejection catch.
        runtimeStatus = parseHelperRuntimeStatus(runtimeStatus);
      }
      if (this.#closing || generation !== this.#generation) {
        if (runtimeStarted) await client.stopRuntime().catch(() => undefined);
        await client.close().catch(() => undefined);
        return;
      }
      this.#runtimeActive = runtimeStarted;
      this.#client = client;
      this.#identityStatus = identityStatus;
      // An explicit start can win while a restart/recovery timer is armed. A stale
      // timer must never launch a second helper over this one's identity lock.
      this.#cancelRestart();
      this.#resetFailureCircuit();
      this.#unsubscribeStatus = client.subscribeStatus((value) => {
        if (this.#client !== client || this.#closing) return;
        try {
          const nextStatus = parseHelperRuntimeStatus(value);
          this.#update({
            runtimeStatus: nextStatus,
            lastErrorCode: nextStatus.lastErrorCode
          });
        } catch {
          void this.#failReadyLaunch(
            new HelperSupervisorError("helper_incompatible", "Helper emitted invalid status.")
          );
        }
      });
      this.#update({
        state: "ready",
        helperVersion: selection.helperVersion,
        releaseSequence: selection.releaseSequence,
        forkCommit: selection.forkCommit,
        target: selection.target,
        protocol: parseNegotiatedProtocol(client.negotiatedProtocol),
        capabilities: parseNegotiatedCapabilities(client.negotiatedCapabilities),
        runtimeStatus,
        lastErrorCode: runtimeStatus.lastErrorCode,
        consecutiveFailures: 0,
        restartScheduled: false
      });
      this.#options.logger.info("Remote helper authenticated", {
        role: this.#options.role,
        state: "ready"
      });
      const authenticatedLaunch = launch;
      void authenticatedLaunch.exited.then(
        () => this.#onUnexpectedExit(generation, authenticatedLaunch),
        () => this.#onUnexpectedExit(generation, authenticatedLaunch)
      );
    } catch (error) {
      if (client) await client.close().catch(() => undefined);
      if (launch) await this.#discardFailedLaunch(launch);
      if (this.#launch === launch) this.#launch = undefined;
      if (!this.#closing && generation === this.#generation) this.#recordFailure(error);
    }
  }

  async #awaitAuthenticated(launch: HelperLaunch): Promise<AuthenticatedHelperClient> {
    let timeout: TimerHandle | undefined;
    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timeout = this.#setTimeout(() => reject(new HelperSupervisorError(
        "helper_unavailable",
        "Helper authentication deadline expired."
      )), HELPER_HELLO_TIMEOUT_MS);
    });
    const exitedPromise = launch.exited.then<never>(() => {
      throw new HelperSupervisorError("helper_unavailable", "Helper exited before authentication.");
    });
    try {
      return await Promise.race([launch.authenticated, exitedPromise, timeoutPromise]);
    } finally {
      if (timeout) this.#clearTimeout(timeout);
    }
  }

  #readyClient(): AuthenticatedHelperClient {
    if (this.#closing || this.#snapshot.state !== "ready" || !this.#client) {
      throw new HelperSupervisorError("helper_unavailable", "Remote helper is not ready.");
    }
    return this.#client;
  }

  async #discardFailedLaunch(launch: HelperLaunch): Promise<void> {
    await Promise.resolve(launch.requestDrain()).catch(() => undefined);
    await Promise.resolve(launch.closeParentChannel()).catch(() => undefined);
    await Promise.resolve(launch.forceTerminate()).catch(() => undefined);
  }

  async #onUnexpectedExit(generation: number, launch: HelperLaunch): Promise<void> {
    if (this.#closing || generation !== this.#generation) return;
    const client = this.#client;
    this.#unsubscribeStatus?.();
    this.#unsubscribeStatus = undefined;
    this.#client = undefined;
    this.#runtimeActive = false;
    if (this.#launch === launch) this.#launch = undefined;
    await client?.close().catch(() => undefined);
    await Promise.resolve(launch.closeParentChannel()).catch(() => undefined);
    if (this.#closing || generation !== this.#generation) return;
    this.#recordFailure(new HelperSupervisorError(
      "helper_unavailable",
      "Authenticated helper exited unexpectedly."
    ));
  }

  async #failReadyLaunch(error: HelperSupervisorError): Promise<void> {
    if (this.#closing) return;
    await this.#shutdownCurrentLaunch();
    this.#recordFailure(error);
  }

  #recordFailure(error: unknown): void {
    const failure = asSupervisorError(error);
    const now = this.#now();
    this.#failureTimes = this.#failureTimes
      .filter((timestamp) => now - timestamp <= HELPER_FAILURE_WINDOW_MS);
    this.#failureTimes.push(now);
    const consecutiveFailures = this.#snapshot.consecutiveFailures + 1;
    // An open circuit stays open until a launch authenticates or an explicit reset;
    // a failed slow recovery must never fall back into the fast restart cadence.
    const degraded = this.#circuitOpen || this.#failureTimes.length >= HELPER_FAILURE_LIMIT;
    if (degraded) this.#circuitOpen = true;
    this.#update({
      state: "degraded",
      lastErrorCode: failure.code,
      runtimeStatus: Object.freeze({
        ...this.#snapshot.runtimeStatus,
        controlState: "unavailable",
        directState: this.#snapshot.runtimeStatus.directState === "direct"
          ? "direct"
          : "direct_unavailable",
        lastErrorCode: failure.code
      }),
      consecutiveFailures,
      restartScheduled: true
    });
    this.#options.logger.warn("Remote helper lifecycle degraded", {
      role: this.#options.role,
      code: failure.code,
      failures: this.#failureTimes.length,
      restartScheduled: !degraded,
      recoveryScheduled: degraded
    });
    if (degraded) {
      const delays = HELPER_CIRCUIT_RECOVERY_DELAYS_MS;
      const baseDelay = delays[Math.min(this.#recoveryAttempts, delays.length - 1)]!;
      this.#recoveryAttempts += 1;
      this.#scheduleAttempt(baseDelay, true);
    } else {
      this.#scheduleAttempt(HELPER_RESTART_DELAYS_MS[
        Math.min(consecutiveFailures - 1, HELPER_RESTART_DELAYS_MS.length - 1)
      ]!, false);
    }
  }

  #scheduleAttempt(baseDelay: number, recovery: boolean): void {
    this.#cancelRestart();
    const boundedJitter = Math.max(-1, Math.min(1, this.#jitter()));
    const delay = Math.max(0, Math.round(baseDelay * (1 + boundedJitter * 0.1)));
    this.#restartTimer = this.#setTimeout(() => {
      this.#restartTimer = undefined;
      if (this.#closing || this.#snapshot.state === "ready" || this.#attemptPromise) return;
      // The fast-failure window restarts per recovery attempt; the open circuit
      // still routes another failure back to the slow recovery cadence.
      if (recovery) this.#failureTimes = [];
      this.#update({ restartScheduled: false });
      void this.#runAttempt();
    }, delay);
  }

  #resetFailureCircuit(): void {
    this.#failureTimes = [];
    this.#circuitOpen = false;
    this.#recoveryAttempts = 0;
  }

  #cancelRestart(): void {
    if (this.#restartTimer) this.#clearTimeout(this.#restartTimer);
    this.#restartTimer = undefined;
  }

  async #shutdownCurrentLaunch(): Promise<void> {
    const launch = this.#launch;
    const client = this.#client;
    // Its eventual exit is intentional, even while draining asynchronously.
    // Otherwise the crash watcher can schedule a second replacement over the
    // healthy new helper, colliding with its exclusive identity lock.
    this.#generation += 1;
    this.#launch = undefined;
    this.#client = undefined;
    this.#unsubscribeStatus?.();
    this.#unsubscribeStatus = undefined;
    const runtimeWasActive = this.#runtimeActive;
    this.#runtimeActive = false;
    if (!launch) return;
    if (client && runtimeWasActive) {
      await client.stopRuntime().catch(() => undefined);
    }
    await client?.close().catch(() => undefined);
    await Promise.resolve(launch.requestDrain()).catch(() => undefined);
    let drainTimer: TimerHandle | undefined;
    const drained = await Promise.race([
      launch.exited.then(() => true, () => true),
      new Promise<false>((resolve) => {
        drainTimer = this.#setTimeout(() => resolve(false), HELPER_GRACEFUL_DRAIN_MS);
      })
    ]);
    if (drainTimer) this.#clearTimeout(drainTimer);
    if (!drained) {
      await Promise.resolve(launch.forceTerminate()).catch(() => undefined);
      await launch.exited.catch(() => undefined);
    }
    await Promise.resolve(launch.closeParentChannel()).catch(() => undefined);
  }

  #update(patch: Partial<HelperSupervisorSnapshot>): void {
    const next = Object.freeze({
      ...this.#snapshot,
      ...patch,
      capabilities: Object.freeze([...(patch.capabilities ?? this.#snapshot.capabilities)]),
      runtimeStatus: Object.freeze({
        ...this.#snapshot.runtimeStatus,
        ...(patch.runtimeStatus ?? {})
      })
    });
    const previous = this.#snapshot;
    if (previous.state !== next.state || previous.lastErrorCode !== next.lastErrorCode
      || previous.runtimeStatus.activationState !== next.runtimeStatus.activationState
      || previous.runtimeStatus.controlState !== next.runtimeStatus.controlState
      || previous.runtimeStatus.directState !== next.runtimeStatus.directState
      || previous.runtimeStatus.lastErrorCode !== next.runtimeStatus.lastErrorCode) {
      this.#diagnostics.record({ event: "lifecycle", helperState: next.state,
        activationState: next.runtimeStatus.activationState, controlState: next.runtimeStatus.controlState,
        directState: next.runtimeStatus.directState,
        ...((next.lastErrorCode ?? next.runtimeStatus.lastErrorCode) === null ? {} : { code: next.lastErrorCode ?? next.runtimeStatus.lastErrorCode! }) });
    }
    this.#snapshot = next;
    for (const listener of this.#listeners) listener(next);
  }
}
