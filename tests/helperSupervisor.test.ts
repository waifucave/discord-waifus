import path from "node:path";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "../src/backend/logger.js";
import type { RemoteRequestBridge } from "../src/backend/remoteAccess/requestBridge.js";
import {
  HelperSupervisor,
  protectedHelperEnvironment,
  type HelperSupervisorOptions
} from "../src/remote/helperSupervisor.js";
import { createProductionHelperSupervisor } from "../src/remote/productionHelper.js";
import { HelperCommandError, HelperSupervisorError } from "../src/remote/helperTypes.js";
import type {
  AuthenticatedHelperClient,
  HelperLaunch,
  HelperLaunchRequest,
  HelperProcessExit,
  HelperProcessFactory,
  HelperRuntimeStatus,
  VerifiedHelperSelection
} from "../src/remote/helperTypes.js";
import type { IdentityResetReceiptV1 } from "../src/shared/schemas/remoteAccess.js";
import { makeTempRoot, removeTempRoot } from "./testUtils.js";

const REQUIRED_CAPABILITIES = [
  "waifus.browser-context.v1",
  "waifus.dashboard.manifest.v1",
  "waifus.http.v1",
  "waifus.principal.v1",
  "waifus.sse.cursor.v1",
  "waifus.stream.cancel.v1"
] as const;

const roots: string[] = [];

describe("protected native helper environment", () => {
  it("forwards only connectable Unix session buses on Linux", () => {
    for (const address of [
      "unix:path=/run/user/1000/bus",
      "unix:abstract=/tmp/dbus-test,guid=0123456789abcdef0123456789abcdef",
      "unix:path=/tmp/dbus%20one;unix:abstract=dbus-two"
    ]) {
      const environment = protectedHelperEnvironment("linux", {
        DBUS_SESSION_BUS_ADDRESS: address,
        OPENAI_API_KEY: "excluded-secret",
        NODE_OPTIONS: "--require=untrusted.js",
        PATH: "/untrusted",
        DBUS_SYSTEM_BUS_ADDRESS: "tcp:host=example.com,port=123"
      });
      expect(environment).toEqual({ DBUS_SESSION_BUS_ADDRESS: address });
      expect(Object.isFrozen(environment)).toBe(true);
      expect(protectedHelperEnvironment("darwin", { DBUS_SESSION_BUS_ADDRESS: address })).toEqual({});
      expect(protectedHelperEnvironment("win32", { DBUS_SESSION_BUS_ADDRESS: address })).toEqual({});
    }
  });

  it("drops absent, network, executable, mixed, and malformed bus addresses", () => {
    for (const address of [
      undefined, "", "tcp:host=localhost,port=123", "nonce-tcp:host=localhost,port=123",
      "autolaunch:", "unixexec:path=/bin/sh,argv1=evil",
      "unix:path=/tmp/local;tcp:host=example.com,port=123", "unix:path=/tmp/local;autolaunch:",
      "unix:path=/tmp/local;", "unix:path=relative", "unix:path=/tmp/a,path=/tmp/b",
      "unix:path=/tmp/a,abstract=b", "unix:tmpdir=/tmp", "unix:runtime=yes",
      "unix:path=/tmp/%00bus", "unix:path=/tmp/%0abus", "unix:path=/tmp/%XXbus",
      "unix:path=/tmp/bus,guid=invalid", "unix:path=/tmp/bus,unknown=value",
      "unix:path=/tmp/has space", "unix:path=/tmp/bus\n", `unix:path=/${"a".repeat(4096)}`
    ]) {
      expect(protectedHelperEnvironment("linux", { DBUS_SESSION_BUS_ADDRESS: address })).toEqual({});
    }
  });
});

afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  await Promise.all(roots.splice(0).map(removeTempRoot));
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resolvePromise, rejectPromise) => {
    resolve = resolvePromise;
    reject = rejectPromise;
  });
  return { promise, resolve, reject };
}

function helperStatus(overrides: Partial<HelperRuntimeStatus> = {}): HelperRuntimeStatus {
  return {
    activationState: "active",
    controlState: "connected",
    directState: "inactive",
    lastDirectAt: null,
    lastErrorCode: null,
    ...overrides
  };
}

function helperClient(overrides: Partial<AuthenticatedHelperClient> = {}): AuthenticatedHelperClient {
  return {
    hello: {
      protocol: { major: 1, minor: 0 },
      component: "ts_connect",
      componentVersion: "0.1.0",
      buildId: "ts-connect-0123456789ab",
      nonce: Buffer.alloc(32, 0x41).toString("base64url") as never,
      capabilities: { required: [...REQUIRED_CAPABILITIES], optional: [] },
      controlProfile: 1,
      runtimePurpose: "normal"
    },
    negotiatedProtocol: { major: 1, minor: 0 },
    negotiatedCapabilities: [...REQUIRED_CAPABILITIES],
    currentStatus: () => helperStatus(),
    subscribeStatus: () => () => {},
    identityStatus: async () => ({
      activationState: "active",
      deviceId: "host-device-01",
      installationFingerprint: Buffer.alloc(16, 0x71).toString("base64url") as never,
      secretStorage: "keychain"
    }),
    startRuntime: async () => helperStatus({ controlState: "connected", directState: "reconnecting" }),
    runtimeStatus: async () => helperStatus({ controlState: "connected", directState: "reconnecting" }),
    reconnectRuntime: async () => helperStatus({ controlState: "reconnecting", directState: "reconnecting" }),
    stopRuntime: async () => helperStatus({ controlState: "inactive", directState: "inactive" }),
    registerGatewayLaunch: async () => {},
    requestSignedSelfRevocation: async () => true,
    forgetRememberedHost: async () => {},
    createInvitation: async () => ({
      invitationId: Buffer.alloc(16, 0x41).toString("base64url"),
      fullToken: `WF1.${Buffer.alloc(192).toString("base64url")}`,
      shortCode: "01AB-CDEF",
      expiresAt: "1786271130"
    }),
    cancelInvitation: async () => {},
    listPairingRequests: async () => ({ version: 1, requests: [] }),
    approvePairingRequest: async () => {},
    rejectPairingRequest: async () => {},
    listDevices: async () => ({ version: 1, devices: [] }),
    renameDevice: async (deviceId, input) => ({
      version: 1,
      deviceId,
      displayName: input.displayName,
      platform: { os: "darwin", arch: "arm64" },
      installationFingerprint: Buffer.alloc(16, 0x42).toString("base64url"),
      trustEpoch: "7",
      revision: String(BigInt(input.revision) + 1n),
      pairedAt: "1786000000",
      lastSeenAt: "1786270800",
      connectionState: "direct"
    }),
    revokeDevice: async () => {},
    reconcileDeviceRevocation: async () => {},
    resetIdentity: async () => identityResetReceipt(),
    getResetStatus: async () => identityResetReceipt(),
    request: async () => ({
      statusCode: 204,
      statusMessage: "No Content",
      headers: [],
      body: Readable.from([]),
      cancel: () => {}
    }),
    attachRequestBridge: () => {},
    close: async () => {},
    ...overrides
  };
}

function identityResetReceipt(): IdentityResetReceiptV1 {
  return {
    version: 1,
    resetTombstone: "19",
    resetId: Buffer.alloc(16, 0x51).toString("base64url"),
    oldInstallationPublicKey: Buffer.alloc(32, 0x52).toString("base64url"),
    newInstallationPublicKey: Buffer.alloc(32, 0x53).toString("base64url"),
    oldFingerprint: Buffer.alloc(16, 0x54).toString("base64url"),
    newFingerprint: Buffer.alloc(16, 0x55).toString("base64url"),
    clearedActivationCount: "1",
    clearedPairCount: "2",
    clearedHostRoleSecretCount: "3",
    clearedRemoteRoleSecretCount: "4",
    stage: "complete",
    completedAt: "1786271200"
  };
}

function selection(binaryPath: string): VerifiedHelperSelection {
  return {
    binaryPath,
    helperVersion: "0.1.0",
    releaseSequence: "42" as never,
    forkCommit: "0123456789abcdef0123456789abcdef01234567",
    target: { os: "darwin", arch: "arm64" },
    capabilities: [...REQUIRED_CAPABILITIES],
    ipcProtocol: { minimum: { major: 1, minor: 0 }, maximum: { major: 1, minor: 0 } }
  };
}

class FakeLaunch implements HelperLaunch {
  readonly #authentication = deferred<AuthenticatedHelperClient>();
  readonly #exit = deferred<HelperProcessExit>();
  readonly authenticated = this.#authentication.promise;
  readonly exited = this.#exit.promise;
  drainCalls = 0;
  parentCloseCalls = 0;
  forceCalls = 0;
  exitOnDrain = true;

  requestDrain(): void {
    this.drainCalls += 1;
    if (this.exitOnDrain) this.#exit.resolve({ code: 0, signal: null });
  }

  closeParentChannel(): void {
    this.parentCloseCalls += 1;
  }

  forceTerminate(): void {
    this.forceCalls += 1;
    this.#exit.resolve({ code: null, signal: "SIGKILL" });
  }

  resolveAuthenticated(client: AuthenticatedHelperClient): void {
    this.#authentication.resolve(client);
  }

  resolveExit(exit: HelperProcessExit): void {
    this.#exit.resolve(exit);
  }
}

class FakeProcessFactory implements HelperProcessFactory {
  readonly requests: HelperLaunchRequest[] = [];
  readonly launches: FakeLaunch[] = [];
  launchError: Error | undefined;

  async launch(request: HelperLaunchRequest): Promise<HelperLaunch> {
    this.requests.push(request);
    if (this.launchError) throw this.launchError;
    const launch = new FakeLaunch();
    this.launches.push(launch);
    return launch;
  }
}

function recordingLogger(): { logger: Logger; lines: string[] } {
  const lines: string[] = [];
  const record = (message: string, context?: unknown) => {
    lines.push(JSON.stringify({ message, context }));
  };
  return {
    logger: { debug: record, info: record, warn: record, error: record },
    lines
  };
}

async function makeSupervisor(
  factory: FakeProcessFactory,
  overrides: Partial<HelperSupervisorOptions> = {}
) {
  const dataRoot = await makeTempRoot("waifus-helper-supervisor-");
  roots.push(dataRoot);
  const logs = recordingLogger();
  const verified = selection(path.join(dataRoot, "package", "bin", "ts-connect"));
  const supervisor = new HelperSupervisor({
    role: "host",
    dataRoot,
    appVersion: "1.5.203",
    buildId: "dashboard-build",
    runtimePurpose: "normal",
    controlProfile: 1,
    packageResolver: { resolve: async () => verified },
    processFactory: factory,
    logger: logs.logger,
    jitter: () => 0,
    ...overrides
  });
  return { supervisor, verified, dataRoot, logs };
}

async function settle(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe("role-neutral helper supervisor", () => {
  it("persists sanitized lifecycle and operation failures without changing rejection", async () => {
    const factory = new FakeProcessFactory();
    const dataRoot = await makeTempRoot("wd-");
    roots.push(dataRoot);
    const { supervisor } = await makeSupervisor(factory, { role: "remote", dataRoot });
    const error = new HelperSupervisorError("helper_unavailable", "PRIVATE-EXCEPTION");
    const started = supervisor.start();
    await settle();
    factory.launches[0]!.resolveAuthenticated(helperClient({ beginPair: async () => { throw error; } }));
    await started;
    await expect(supervisor.beginPair("PRIVATE-OPERATION", {} as never, {} as never)).rejects.toBe(error);
    await supervisor.close();
    const raw = await readFile(path.join(dataRoot, "app/logs/remote-diagnostics/remote.jsonl"), "utf8");
    expect(raw).not.toContain("PRIVATE");
    const entries = raw.trim().split("\n").map(line => JSON.parse(line));
    expect(entries).toContainEqual(expect.objectContaining({ event: "lifecycle", helperState: "ready" }));
    expect(entries).toContainEqual(expect.objectContaining({ event: "operation_failed", operation: "pair_begin", code: "helper_unavailable" }));
    expect(entries.at(-1)).toMatchObject({ event: "lifecycle", helperState: "disabled" });
  });

  it("uses the protected session-bus environment at the actual process boundary", async () => {
    vi.stubEnv("DBUS_SESSION_BUS_ADDRESS", "unix:path=/tmp/waifus-test-bus");
    vi.stubEnv("OPENAI_API_KEY", "excluded-boundary-secret");
    vi.stubEnv("NODE_OPTIONS", "--require=untrusted.js");
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();
    factory.launches[0]!.resolveAuthenticated(helperClient());
    await started;
    expect(factory.requests[0]!.environment).toEqual(process.platform === "linux"
      ? { DBUS_SESSION_BUS_ADDRESS: "unix:path=/tmp/waifus-test-bus" }
      : {});
    await supervisor.close();
  });

  it("refreshes the remote activation snapshot after verified completion", async () => {
    const factory = new FakeProcessFactory();
    const dataRoot = await makeTempRoot("wpa-");
    roots.push(dataRoot);
    const { supervisor } = await makeSupervisor(factory, { role: "remote", dataRoot });
    let active = false;
    const started = supervisor.start();
    await vi.waitFor(() => {
      if (supervisor.snapshot().state === "failed") throw new Error(supervisor.snapshot().lastErrorCode ?? "unknown_helper_failure");
      expect(factory.launches).toHaveLength(1);
    });
    factory.launches[0]!.resolveAuthenticated(helperClient({
      currentStatus: () => helperStatus({ activationState: "activation_required", controlState: "inactive" }),
      identityStatus: async () => ({
        activationState: active ? "active" : "activation_required",
        deviceId: "remote-device-01",
        installationFingerprint: Buffer.alloc(16, 0x71).toString("base64url") as never,
        secretStorage: "keychain"
      }),
      pollActivation: async (operationId) => {
        active = true;
        return { operationId, state: "completed", expiresAt: "1786271400" };
      }
    }));
    await started;
    expect(supervisor.snapshot().runtimeStatus.activationState).toBe("activation_required");
    await supervisor.pollActivation(Buffer.alloc(32, 0x41).toString("base64url"));
    expect(supervisor.snapshot().runtimeStatus.activationState).toBe("active");
    expect(supervisor.identityStatus()?.activationState).toBe("active");
    await supervisor.close();
  });

  it("constructs the production supervisor with the verified package and protected process seams", async () => {
    const factory = new FakeProcessFactory();
    const dataRoot = await makeTempRoot("wph-");
    roots.push(dataRoot);
    const verified = selection(path.join(dataRoot, "package", "bin", "ts-connect"));
    const supervisor = await createProductionHelperSupervisor({
      role: "remote",
      dataRoot,
      appVersion: "1.5.203",
      buildId: "remote-gateway-1.5.203",
      logger: recordingLogger().logger,
      packageResolver: { resolve: async () => verified },
      processFactory: factory
    });

    const starting = supervisor.start();
    await settle();
    factory.launches[0].resolveAuthenticated(helperClient());
    await starting;

    expect(factory.requests).toHaveLength(1);
    expect(factory.requests[0]).toMatchObject({
      role: "remote",
      dataRoot,
      binaryPath: verified.binaryPath,
      argv: ["supervised", "--parent-endpoint", expect.any(String)],
      parentHello: {
        component: "discord_waifus",
        componentVersion: "1.5.203",
        buildId: "remote-gateway-1.5.203",
        controlProfile: 1,
        runtimePurpose: "normal"
      }
    });
    await supervisor.close();
  });

  it("rejects attaching a host request bridge to a remote-role supervisor", async () => {
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory, { role: "remote" });

    expect(() => supervisor.attachRequestBridge({} as RemoteRequestBridge)).toThrowError(
      "Only a host-role helper supervisor may attach the Fastify request bridge."
    );
    expect(factory.requests).toHaveLength(0);

    await supervisor.close();
  });

  it("exposes remote requests only through its current authenticated client", async () => {
    const factory = new FakeProcessFactory();
    const remoteSelection = {
      ...selection("/tmp/waifus-test-ts-connect.exe"),
      target: { os: "win32" as const, arch: "x64" as const }
    };
    const { supervisor } = await makeSupervisor(factory, {
      role: "remote",
      packageResolver: { resolve: async () => remoteSelection }
    });
    const canonicalTarget = "/api/remote-access/dashboard-manifest";
    const input = {
      method: "GET" as const,
      canonicalTarget,
      headers: [["accept", "application/json"]] as const,
      browserContext: {
        version: 1 as const,
        gatewayLaunchId: Buffer.alloc(32, 0x31).toString("base64url") as never,
        browserSessionId: Buffer.alloc(32, 0x32).toString("base64url") as never,
        requestNonce: Buffer.alloc(16, 0x33).toString("base64url") as never,
        method: "GET" as const,
        canonicalTarget,
        csrfValidated: true as const
      }
    };

    await expect(supervisor.request(input)).rejects.toMatchObject({ code: "helper_unavailable" });
    const request = vi.fn(helperClient().request);
    const started = supervisor.start();
    await vi.waitFor(() => expect(factory.launches).toHaveLength(1));
    factory.launches[0]!.resolveAuthenticated(helperClient({ request }));
    await started;

    const response = await supervisor.request(input);
    expect(response.statusCode).toBe(204);
    expect(request).toHaveBeenCalledWith(input);

    await supervisor.close();
  });

  it("attaches the authenticated request bridge and restores the desired runtime", async () => {
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const bridge = {} as RemoteRequestBridge;
    const attachRequestBridge = vi.fn();
    const startRuntime = vi.fn(async () => helperStatus({
      controlState: "connected",
      directState: "reconnecting"
    }));
    const stopRuntime = vi.fn(async () => helperStatus({
      controlState: "inactive",
      directState: "inactive"
    }));
    supervisor.attachRequestBridge(bridge);
    const started = supervisor.start();
    await settle();
    factory.launches[0]!.resolveAuthenticated(helperClient({
      attachRequestBridge,
      startRuntime,
      stopRuntime
    }));
    await started;

    await supervisor.startRuntime();
    expect(attachRequestBridge).toHaveBeenCalledWith(bridge);
    expect(startRuntime).toHaveBeenCalledWith(undefined);
    expect(supervisor.snapshot().runtimeStatus).toMatchObject({
      controlState: "connected",
      directState: "reconnecting"
    });

    const restarted = supervisor.reconnect();
    await vi.waitFor(() => expect(factory.launches).toHaveLength(2));
    const restartedClient = helperClient({ attachRequestBridge, startRuntime, stopRuntime });
    factory.launches[1]!.resolveAuthenticated(restartedClient);
    await restarted;
    expect(startRuntime).toHaveBeenCalledTimes(2);

    await supervisor.stop();
    expect(stopRuntime).toHaveBeenCalledTimes(2);
    // Stop keeps the reusable supervisor alive; close flushes diagnostics before
    // afterEach removes its temporary data root.
    await supervisor.close();
  });

  it("keeps an authenticated remote helper usable when its remembered runtime replay is rejected", async () => {
    const factory = new FakeProcessFactory();
    const { supervisor, logs } = await makeSupervisor(factory, {
      role: "remote",
      packageResolver: { resolve: async () => ({ ...selection("/tmp/waifus-test-ts-connect.exe"), target: { os: "win32", arch: "x64" } }) }
    });
    const oldPair = Buffer.alloc(16, 0x61).toString("base64url");
    const newPair = Buffer.alloc(16, 0x62).toString("base64url");
    const started = supervisor.start();
    await vi.waitFor(() => expect(factory.launches).toHaveLength(1));
    factory.launches[0]!.resolveAuthenticated(helperClient());
    await started;
    await supervisor.startRuntime(oldPair);

    const startRuntime = vi.fn(async (pairId?: string) => {
      if (pairId === oldPair) throw new HelperSupervisorError("helper_unavailable", "private revoked pair details");
      return helperStatus({ directState: "reconnecting" });
    });
    const stopRuntime = vi.fn(async () => helperStatus({ controlState: "inactive", directState: "inactive" }));
    const close = vi.fn(async () => {});
    const operationId = Buffer.alloc(32, 0x63).toString("base64url");
    const beginPair = vi.fn(async () => ({ operationId, expiresAt: "1786271130" }));
    const restarted = supervisor.reconnect();
    await vi.waitFor(() => expect(factory.launches).toHaveLength(2));
    factory.launches[1]!.resolveAuthenticated(helperClient({ startRuntime, stopRuntime, beginPair, close }));
    await restarted;

    expect(supervisor.snapshot()).toMatchObject({
      state: "ready", consecutiveFailures: 0, restartScheduled: false,
      lastErrorCode: "helper_unavailable",
      runtimeStatus: { activationState: "active", controlState: "unavailable", directState: "direct_unavailable" }
    });
    expect(supervisor.identityStatus()).not.toBeNull();
    expect(startRuntime).toHaveBeenCalledWith(oldPair);
    expect(stopRuntime).toHaveBeenCalledTimes(1);
    expect(close).not.toHaveBeenCalled();
    expect(factory.launches[1]!.forceCalls).toBe(0);
    expect(factory.launches[1]!.drainCalls).toBe(0);
    expect(logs.lines.join("\n")).not.toContain("private revoked pair details");
    await expect(supervisor.reconnectRuntime()).rejects.toMatchObject({ code: "helper_unavailable" });
    expect(startRuntime).toHaveBeenCalledTimes(2);
    expect(supervisor.snapshot()).toMatchObject({ state: "ready", restartScheduled: false });
    await expect(supervisor.beginPair(operationId, { kind: "short_code", code: "01AB-CDEF" }, {
      displayName: "Replacement", platform: { os: "darwin", arch: "arm64" }
    })).resolves.toMatchObject({ operationId });
    await expect(supervisor.startRuntime(newPair)).resolves.toMatchObject({ directState: "reconnecting" });
    expect(startRuntime).toHaveBeenLastCalledWith(newPair);
    await supervisor.close();
  });

  it.each(["invalid_status", "incompatible", "transport_failure", "cleanup_failure", "cleanup_invalid_status", "cleanup_still_active", "host_rejection"])(
    "does not keep a remote helper ready after unsafe replay failure: %s", async failure => {
      const factory = new FakeProcessFactory();
      const { supervisor } = await makeSupervisor(factory, {
        role: failure === "host_rejection" ? "host" : "remote",
        packageResolver: { resolve: async () => ({ ...selection("/tmp/waifus-test-ts-connect.exe"), target: { os: "win32", arch: "x64" } }) }
      });
      const started = supervisor.start();
      await vi.waitFor(() => expect(factory.launches).toHaveLength(1));
      factory.launches[0]!.resolveAuthenticated(helperClient());
      await started;
      await supervisor.startRuntime(failure === "host_rejection" ? undefined : Buffer.alloc(16, 0x64).toString("base64url"));
      const close = vi.fn(async () => {});
      const startRuntime = vi.fn(async () => {
        if (failure === "invalid_status") return { unexpected: true } as never;
        if (failure === "transport_failure") throw new HelperCommandError("helper_unavailable", "command transport failed");
        throw new HelperSupervisorError(failure === "incompatible" ? "helper_incompatible" : "helper_unavailable", "runtime failure");
      });
      const stopRuntime = vi.fn(async () => {
        if (failure === "cleanup_failure") throw new HelperSupervisorError("helper_unavailable", "channel closed");
        if (failure === "cleanup_invalid_status") return { unexpected: true } as never;
        return helperStatus();
      });
      const restarted = supervisor.reconnect();
      await vi.waitFor(() => expect(factory.launches).toHaveLength(2));
      factory.launches[1]!.resolveAuthenticated(helperClient({ startRuntime, stopRuntime, close }));
      await restarted;
      expect(supervisor.snapshot()).toMatchObject({ state: "degraded", restartScheduled: true });
      expect(close).toHaveBeenCalled();
      if (["invalid_status", "incompatible", "transport_failure", "host_rejection"].includes(failure)) expect(stopRuntime).not.toHaveBeenCalled();
      await supervisor.close();
    }
  );

  it("does not schedule a crash retry for an intentional helper replacement", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();
    factory.launches[0]!.resolveAuthenticated(helperClient());
    await started;
    const replaced = supervisor.reconnect();
    await vi.advanceTimersByTimeAsync(0);
    expect(factory.launches).toHaveLength(2);
    factory.launches[1]!.resolveAuthenticated(helperClient());
    await replaced;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(factory.launches).toHaveLength(2);
    expect(supervisor.snapshot()).toMatchObject({ state: "ready", restartScheduled: false, consecutiveFailures: 0 });
    await supervisor.close();
  });

  it("coalesces reconnects during authentication without abandoning the startup attempt", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();
    const firstReconnect = supervisor.reconnect();
    const secondReconnect = supervisor.reconnect();
    factory.launches[0]!.resolveAuthenticated(helperClient());
    await started;
    await vi.advanceTimersByTimeAsync(0);
    expect(factory.launches).toHaveLength(2);
    factory.launches[1]!.resolveAuthenticated(helperClient());
    await Promise.all([firstReconnect, secondReconnect]);
    expect(supervisor.snapshot().state).toBe("ready");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(factory.launches).toHaveLength(2);
    await supervisor.close();
  });

  it("waits for failed authentication cleanup before a requested replacement", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();
    const cleanup = deferred<void>();
    factory.launches[0]!.forceTerminate = async () => { await cleanup.promise; };
    const firstReconnect = supervisor.reconnect();
    const secondReconnect = supervisor.reconnect();
    await vi.advanceTimersByTimeAsync(5_000);
    cleanup.resolve();
    await vi.advanceTimersByTimeAsync(0);
    await started;
    expect(factory.launches).toHaveLength(2);
    factory.launches[1]!.resolveAuthenticated(helperClient());
    await Promise.all([firstReconnect, secondReconnect]);
    expect(supervisor.snapshot().state).toBe("ready");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(factory.launches).toHaveLength(2);
    await supervisor.close();
  });

  it("drains the helper and clears runtime restart intent after identity rotation", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const resetIdentity = vi.fn(async () => identityResetReceipt());
    const getResetStatus = vi.fn(async () => identityResetReceipt());
    const startRuntime = vi.fn(async () => helperStatus({
      controlState: "connected",
      directState: "reconnecting"
    }));
    const started = supervisor.start();
    await settle();
    const launch = factory.launches[0]!;
    launch.resolveAuthenticated(helperClient({ resetIdentity, getResetStatus, startRuntime }));
    await started;
    await supervisor.startRuntime();

    await expect(supervisor.getResetStatus({ resetTombstone: "19" }))
      .resolves.toEqual(identityResetReceipt());
    expect(getResetStatus).toHaveBeenCalledWith({ resetTombstone: "19" });

    await expect(supervisor.resetIdentity({
      resetTombstone: "19",
      expectedOldFingerprint: Buffer.alloc(16, 0x54).toString("base64url")
    })).resolves.toEqual(identityResetReceipt());

    expect(resetIdentity).toHaveBeenCalledWith({
      resetTombstone: "19",
      expectedOldFingerprint: Buffer.alloc(16, 0x54).toString("base64url")
    });
    expect(launch.drainCalls).toBe(1);
    expect(launch.parentCloseCalls).toBe(1);
    expect(supervisor.snapshot()).toMatchObject({
      state: "disabled",
      restartScheduled: false,
      runtimeStatus: {
        activationState: "activation_required",
        controlState: "inactive",
        directState: "inactive"
      }
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(factory.launches).toHaveLength(1);
    await supervisor.close();
  });

  it("retries the desired runtime start when the first start did not become active", async () => {
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const startRuntime = vi.fn()
      .mockRejectedValueOnce(new Error("first start failed"))
      .mockResolvedValueOnce(helperStatus({
        controlState: "connected",
        directState: "reconnecting"
      }));
    const reconnectRuntime = vi.fn(async () => helperStatus());
    const started = supervisor.start();
    await settle();
    factory.launches[0]!.resolveAuthenticated(helperClient({
      startRuntime,
      reconnectRuntime
    }));
    await started;

    await expect(supervisor.startRuntime()).rejects.toThrow("first start failed");
    await expect(supervisor.reconnectRuntime()).resolves.toMatchObject({
      controlState: "connected",
      directState: "reconnecting"
    });
    expect(startRuntime).toHaveBeenCalledTimes(2);
    expect(reconnectRuntime).not.toHaveBeenCalled();

    await supervisor.close();
  });

  it("passes secrets only through the protected capability field and validates HELLO metadata", async () => {
    const factory = new FakeProcessFactory();
    const { supervisor, verified, dataRoot, logs } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();
    const launch = factory.launches[0]!;
    launch.resolveAuthenticated(helperClient());
    await started;

    expect(supervisor.snapshot()).toMatchObject({
      state: "ready",
      helperVersion: "0.1.0",
      releaseSequence: "42",
      lastErrorCode: null
    });
    expect(factory.requests).toHaveLength(1);
    const request = factory.requests[0]!;
    expect(request).toMatchObject({
      role: "host",
      binaryPath: verified.binaryPath,
      argv: ["supervised", "--parent-endpoint", path.join(dataRoot, "app", "tmp", "remote-host", "p")],
      environment: {},
      parentHello: {
        component: "discord_waifus",
        componentVersion: "1.5.203",
        controlProfile: 1,
        runtimePurpose: "normal"
      }
    });
    expect(request.parentCapability).toHaveLength(32);
    const secretForms = [
      request.parentCapability.toString("hex"),
      request.parentCapability.toString("base64url")
    ];
    const publicLaunchShape = JSON.stringify({
      argv: request.argv,
      environment: request.environment,
      hello: request.parentHello,
      logs: logs.lines
    });
    for (const secret of secretForms) expect(publicLaunchShape).not.toContain(secret);

    await supervisor.close();
    expect(launch.drainCalls).toBe(1);
    expect(launch.parentCloseCalls).toBe(1);
  });

  it("fails closed on an incompatible helper HELLO", async () => {
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();
    factory.launches[0]!.resolveAuthenticated(helperClient({
      hello: {
        ...helperClient().hello,
        componentVersion: "0.2.0"
      }
    }));
    await started;

    expect(supervisor.snapshot()).toMatchObject({
      state: "degraded",
      lastErrorCode: "helper_incompatible"
    });
    expect(factory.launches[0]!.parentCloseCalls).toBe(1);
    await supervisor.close();
  });

  it("does not derive a Windows pipe name from the parent capability", async () => {
    const factory = new FakeProcessFactory();
    const randomValues = [
      Buffer.alloc(32, 0x11),
      Buffer.alloc(32, 0x22),
      Buffer.alloc(16, 0x33)
    ];
    const { supervisor, dataRoot } = await makeSupervisor(factory, {
      randomBytes: (size) => {
        const value = randomValues.shift();
        expect(value?.byteLength).toBe(size);
        return value!;
      },
      packageResolver: {
        resolve: async () => ({
          ...selection(path.join(dataRoot, "package", "bin", "ts-connect.exe")),
          target: { os: "win32", arch: "x64" }
        })
      }
    });
    const started = supervisor.start();
    await settle();
    factory.launches[0]!.resolveAuthenticated(helperClient());
    await started;

    const request = factory.requests[0]!;
    expect(request.parentEndpoint).toBe(
      `\\\\.\\pipe\\waifus-parent.${Buffer.alloc(16, 0x33).toString("base64url")}`
    );
    expect(request.parentEndpoint).not.toContain(
      request.parentCapability.subarray(0, 16).toString("base64url")
    );
    await supervisor.close();
  });

  it("mirrors the latest helper status error at the top level", async () => {
    const factory = new FakeProcessFactory();
    let statusListener: ((status: HelperRuntimeStatus) => void) | undefined;
    const { supervisor } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();
    factory.launches[0]!.resolveAuthenticated(helperClient({
      subscribeStatus: (listener) => {
        statusListener = listener;
        return () => {};
      }
    }));
    await started;

    statusListener!(helperStatus({
      controlState: "unavailable",
      lastErrorCode: "coordination_unavailable"
    }));
    expect(supervisor.snapshot()).toMatchObject({
      lastErrorCode: "coordination_unavailable",
      runtimeStatus: {
        controlState: "unavailable",
        lastErrorCode: "coordination_unavailable"
      }
    });
    await supervisor.close();
  });

  it("closes the parent channel when an authenticated helper exits unexpectedly", async () => {
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();
    const launch = factory.launches[0]!;
    launch.resolveAuthenticated(helperClient());
    await started;

    launch.resolveExit({ code: 70, signal: null });
    await vi.waitFor(() => expect(supervisor.snapshot().state).toBe("degraded"));

    expect(launch.parentCloseCalls).toBe(1);
    expect(supervisor.snapshot()).toMatchObject({
      state: "degraded",
      lastErrorCode: "helper_unavailable",
      restartScheduled: true
    });
    await supervisor.close();
  });

  it("enforces the five-second authentication deadline", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();

    await vi.advanceTimersByTimeAsync(5_000);
    await started;
    expect(supervisor.snapshot()).toMatchObject({
      state: "degraded",
      lastErrorCode: "helper_unavailable"
    });
    expect(factory.launches[0]!.parentCloseCalls).toBe(1);
    expect(factory.launches[0]!.forceCalls).toBe(1);
    await supervisor.close();
  });

  it("uses bounded restart backoff and enters degraded after ten failures in five minutes", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    factory.launchError = Object.assign(new Error("secret path must not be logged"), {
      code: "helper_unavailable"
    });
    const { supervisor, logs } = await makeSupervisor(factory);
    await supervisor.start();
    const delays = [1_000, 2_000, 5_000, 10_000, 30_000, 30_000, 30_000, 30_000, 30_000];
    for (const delay of delays) {
      await vi.advanceTimersByTimeAsync(delay);
      await settle();
    }

    expect(factory.requests).toHaveLength(10);
    expect(supervisor.snapshot()).toMatchObject({
      state: "degraded",
      consecutiveFailures: 10,
      restartScheduled: true
    });
    expect(logs.lines.join("\n")).not.toContain("secret path must not be logged");

    await supervisor.reconnect();
    expect(factory.requests).toHaveLength(11);
    await supervisor.close();
  });

  it("an explicit host runtime reconnect relaunches a failed helper and starts the desired runtime", async () => {
    const factory = new FakeProcessFactory();
    factory.launchError = Object.assign(new Error("launch failed"), { code: "helper_unavailable" });
    const { supervisor } = await makeSupervisor(factory);
    await supervisor.start();
    expect(supervisor.snapshot().state).not.toBe("ready");
    factory.launchError = undefined;
    const startRuntime = vi.fn(async () => helperStatus({ directState: "direct" }));
    const reconnectRuntime = vi.fn(async () => helperStatus());
    const recovery = supervisor.reconnectRuntime();
    await vi.waitFor(() => expect(factory.launches).toHaveLength(1));
    factory.launches[0]!.resolveAuthenticated(helperClient({ startRuntime, reconnectRuntime }));
    await expect(recovery).resolves.toMatchObject({ directState: "direct" });
    expect(supervisor.snapshot()).toMatchObject({ state: "ready", consecutiveFailures: 0, restartScheduled: false });
    expect(startRuntime).toHaveBeenCalledTimes(1);
    expect(reconnectRuntime).not.toHaveBeenCalled();
    await supervisor.close();
  });

  it("slowly retries after the failure circuit opens instead of giving up", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    factory.launchError = Object.assign(new Error("launch failed"), { code: "helper_unavailable" });
    const { supervisor, logs } = await makeSupervisor(factory);
    await supervisor.start();
    for (const delay of [1_000, 2_000, 5_000, 10_000, 30_000, 30_000, 30_000, 30_000, 30_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await settle();
    }
    expect(factory.requests).toHaveLength(10);
    expect(logs.lines.at(-1)).toContain("\"recoveryScheduled\":true");

    // No fast restarts while the circuit is open: one bounded attempt after ten minutes.
    await vi.advanceTimersByTimeAsync(10 * 60_000 - 1);
    expect(factory.requests).toHaveLength(10);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(factory.requests).toHaveLength(11);
    expect(supervisor.snapshot()).toMatchObject({
      state: "degraded",
      consecutiveFailures: 11,
      restartScheduled: true
    });

    // A failed recovery backs off to fifteen minutes and never re-enters fast restarts.
    await vi.advanceTimersByTimeAsync(15 * 60_000 - 1);
    expect(factory.requests).toHaveLength(11);
    await vi.advanceTimersByTimeAsync(1);
    await settle();
    expect(factory.requests).toHaveLength(12);
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await settle();
    expect(factory.requests).toHaveLength(13);

    // A successful recovery closes the circuit and restores normal restart backoff.
    factory.launchError = undefined;
    await vi.advanceTimersByTimeAsync(15 * 60_000);
    await settle();
    expect(factory.requests).toHaveLength(14);
    factory.launches.at(-1)!.resolveAuthenticated(helperClient());
    await vi.waitFor(() => expect(supervisor.snapshot().state).toBe("ready"));
    expect(supervisor.snapshot()).toMatchObject({ consecutiveFailures: 0, restartScheduled: false });
    factory.launches.at(-1)!.resolveExit({ code: 70, signal: null });
    await vi.waitFor(() => expect(supervisor.snapshot().state).toBe("degraded"));
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(factory.requests).toHaveLength(15);
    await supervisor.close();
  });

  it("cancels a pending slow recovery once an explicit start succeeds", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    factory.launchError = Object.assign(new Error("launch failed"), { code: "helper_unavailable" });
    const { supervisor } = await makeSupervisor(factory);
    await supervisor.start();
    for (const delay of [1_000, 2_000, 5_000, 10_000, 30_000, 30_000, 30_000, 30_000, 30_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await settle();
    }
    expect(factory.requests).toHaveLength(10);
    expect(supervisor.snapshot()).toMatchObject({ state: "degraded", restartScheduled: true });

    // Enabling remote access or activation calls start() while the recovery timer is armed.
    factory.launchError = undefined;
    const started = supervisor.start();
    await settle();
    expect(factory.requests).toHaveLength(11);
    const launch = factory.launches.at(-1)!;
    launch.resolveAuthenticated(helperClient());
    await started;
    expect(supervisor.snapshot()).toMatchObject({ state: "ready", restartScheduled: false });

    await vi.advanceTimersByTimeAsync(60 * 60_000);
    await settle();
    expect(factory.requests).toHaveLength(11);
    expect(supervisor.snapshot().state).toBe("ready");
    expect(launch.drainCalls).toBe(0);
    await supervisor.close();
  });

  it("never runs a stale fast restart over a helper that became ready", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    factory.launchError = Object.assign(new Error("launch failed"), { code: "helper_unavailable" });
    const { supervisor } = await makeSupervisor(factory);
    await supervisor.start();
    expect(supervisor.snapshot()).toMatchObject({ state: "degraded", restartScheduled: true });

    factory.launchError = undefined;
    const started = supervisor.start();
    await settle();
    factory.launches.at(-1)!.resolveAuthenticated(helperClient());
    await started;
    expect(factory.requests).toHaveLength(2);

    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(factory.requests).toHaveLength(2);
    expect(supervisor.snapshot().state).toBe("ready");
    await supervisor.close();
  });

  it("cancels circuit recovery on stop and close", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    factory.launchError = Object.assign(new Error("launch failed"), { code: "helper_unavailable" });
    const { supervisor } = await makeSupervisor(factory);
    await supervisor.start();
    for (const delay of [1_000, 2_000, 5_000, 10_000, 30_000, 30_000, 30_000, 30_000, 30_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      await settle();
    }
    expect(factory.requests).toHaveLength(10);

    await supervisor.stop();
    expect(supervisor.snapshot()).toMatchObject({ state: "disabled", restartScheduled: false });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(factory.requests).toHaveLength(10);

    // After stop, the next explicit start begins with a fresh fast-restart budget.
    await supervisor.start();
    expect(factory.requests).toHaveLength(11);
    await vi.advanceTimersByTimeAsync(1_000);
    await settle();
    expect(factory.requests).toHaveLength(12);

    await supervisor.close();
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(factory.requests).toHaveLength(12);
  });

  it("drains for twenty seconds before force-terminating a stuck helper", async () => {
    vi.useFakeTimers();
    const factory = new FakeProcessFactory();
    const { supervisor } = await makeSupervisor(factory);
    const started = supervisor.start();
    await settle();
    const launch = factory.launches[0]!;
    launch.resolveAuthenticated(helperClient());
    await started;
    launch.exitOnDrain = false;

    const closing = supervisor.close();
    await settle();
    expect(launch.drainCalls).toBe(1);
    expect(launch.forceCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(19_999);
    expect(launch.forceCalls).toBe(0);
    await vi.advanceTimersByTimeAsync(1);
    await closing;
    expect(launch.forceCalls).toBe(1);
    expect(launch.parentCloseCalls).toBe(1);
    expect(supervisor.snapshot().state).toBe("disabled");
  });
});
