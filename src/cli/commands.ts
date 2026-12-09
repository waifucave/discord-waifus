import { spawn, type SpawnOptions } from "node:child_process";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { lstat, open, readFile, readdir, rm, stat } from "node:fs/promises";
import { z } from "zod";
import { ensureDataLayout } from "../config/layout.js";
import { appDataPath, DATA_ROOT_ENV, getDataRoot, resolveDataPath } from "../config/paths.js";
import { loadAppConfig } from "../config/appConfig.js";
import {
  findUnresolvedModels,
  findUnstampedFiles,
  readDiscordBotsLeniently,
  readProviderIdsLeniently
} from "../backend/migrations.js";
import { hostPidIsGenuine, RuntimeStateReadSchema } from "./hostIdentity.js";
import type { RuntimeState } from "../backend/runtime.js";
import {
  RemoteAccessInstallationStateV1Schema,
  RemoteAccessTrustIndexV1Schema
} from "../shared/schemas/remoteAccess.js";
import { RemoteAccessConfigV1Schema } from "../shared/schemas/remoteLifecycle.js";
import { remoteStatePaths } from "../remote/paths.js";
import { launchMacDesktopHost, shouldStartMacDesktopHost, type MacDesktopHostOptions, type MacDesktopHostResult } from "./macosDesktopHost.js";
import { inspectRememberedHostState } from "../remote/rememberedHosts.js";
import { diagnoseBundledOcr } from "../orchestration/ocrPackages.js";
import { StorageService } from "../storage/storageService.js";
import { castHealth, noBotNotice } from "../backend/castHealth.js";
import { DEFAULT_APP_CONFIG } from "../shared/schemas/config.js";
import { DiscordBotsFileSchema, ProviderCredentialsFileSchema, createEmptyRevisionedFile } from "../shared/schemas/domain.js";
import { ParsedCli, SETTINGS_AND_LIFE_COMMANDS, flagBoolean, flagNumber, flagString } from "./parser.js";
import type { CliIo } from "./cliContext.js";
import type { HostTransport } from "./hostClient.js";
import { runHelp, runOwnerCommand } from "./ownerCommands.js";
import {
  readRemoteDaemonStatus,
  runRemoteCommand,
  type RemoteCliOptions
} from "./remoteCommand.js";
import {
  processIsAlive,
  readProcessState,
  stopDaemonProcess,
  type StopDaemonResult
} from "./processState.js";
import {
  clearStaleHostInstanceLock,
  hostInstanceState,
  PROCESS_START_TIME_SLACK_MS,
  processStartTime,
  type ProcessIdentityProbe
} from "../storage/instanceLock.js";

const LEGACY_PACKAGE_NAME = "@starlight-ai/discord-waifus";
const UPDATE_PACKAGE_NAME = "@waifucave/discord-waifus";
const UPDATE_PACKAGE_SPEC = `${UPDATE_PACKAGE_NAME}@latest`;
const GITHUB_RELEASES_API = "https://api.github.com/repos/waifucave/discord-waifus/releases/latest";
const GITHUB_RELEASE_TARBALL_PACKAGES = [UPDATE_PACKAGE_NAME, LEGACY_PACKAGE_NAME];

export type CliProcessOptions = {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
};

export type CliProcessRunner = {
  run(command: string, args: string[], options?: CliProcessOptions): Promise<number>;
};

export type GitHubReleaseAsset = {
  name: string;
  browser_download_url: string;
};

export type GitHubRelease = {
  tag_name?: string;
  assets?: GitHubReleaseAsset[];
};

export type CliRuntimeOptions = RemoteCliOptions & {
  processRunner?: CliProcessRunner;
  githubReleaseFetcher?: () => Promise<GitHubRelease>;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  argv?: string[];
  execPath?: string;
  cwd?: string;
  detachedSpawner?: CliDetachedSpawner;
  /** Test seam for the same-user macOS desktop-session start handoff. */
  macDesktopHostStarter?: (options: MacDesktopHostOptions) => Promise<MacDesktopHostResult>;
  detachedBackendWaiter?: (dataRoot: string, pid: number, timeoutMs: number) => Promise<RuntimeState | undefined>;
  processAlive?: (pid: number) => boolean;
  /** Test hook: OS process start time (epoch ms) used to verify a pid is still the host. */
  processStartTime?: (pid: number) => Promise<number | null>;
  /** Test hooks for the settings and life commands: output, stdin and prompts; the host transport (null: none runs); the clock. */
  cliIo?: CliIo;
  hostTransport?: HostTransport | null;
  now?: () => Date;
};

export type CliDetachedSpawner = (
  command: string,
  args: string[],
  options: SpawnOptions
) => { pid?: number; unref(): void };

const DETACHED_START_TIMEOUT_MS = 30_000;

export async function runCommand(parsed: ParsedCli, options: CliRuntimeOptions = {}): Promise<number> {
  if (parsed.helpRequested || parsed.command === "help") {
    // `waifus X --help` is the command's own help (`life`, `forget` and `usage` are also topics).
    return runHelp(parsed.command === "help" ? parsed.positional[0] : `cli.${parsed.command}`, options.cliIo ? { io: options.cliIo } : {});
  }
  const dataRoot = resolveCliDataRoot(parsed, options.env ?? process.env);
  if (SETTINGS_AND_LIFE_COMMANDS.has(parsed.command)) {
    return runOwnerCommand(parsed, dataRoot, {
      ...(options.cliIo ? { io: options.cliIo } : {}),
      ...(options.hostTransport !== undefined ? { hostTransport: options.hostTransport } : {}),
      ...(options.now ? { now: options.now } : {}),
      probe: hostProbe(options)
    });
  }

  switch (parsed.command) {
    case "start":
      return startCommand(parsed, dataRoot, "start", options);
    case "dev":
      return startCommand(parsed, dataRoot, "dev", options);
    case "stop":
      return stopCommand(dataRoot, {
        probe: hostProbe(options),
        kill: options.killProcess,
        waitForExit: options.waitForProcessExit
      });
    case "restart": {
      const stopCode = await stopCommand(dataRoot, {
        quiet: true,
        probe: hostProbe(options),
        kill: options.killProcess,
        waitForExit: options.waitForProcessExit
      });
      if (stopCode !== 0) {
        return stopCode;
      }
      return startCommand(parsed, dataRoot, "start", options);
    }
    case "status":
      return statusCommand(dataRoot, hostProbe(options), options.processAlive);
    case "doctor":
      return doctorCommand(dataRoot, options);
    case "clean":
      return cleanCommand(parsed, dataRoot, options.processAlive ?? processIsAlive);
    case "update":
      return updateCommand(parsed, options);
    case "remote":
      return runRemoteCommand(parsed, dataRoot, options);
    default:
      return 2;
  }
}

function hostProbe(options: CliRuntimeOptions): ProcessIdentityProbe {
  return {
    isAlive: options.processAlive ?? processIsAlive,
    startTime: options.processStartTime ?? ((pid) => processStartTime(pid))
  };
}


async function hostPortFor(dataRoot: string, pid: number): Promise<number | undefined> {
  const state = await readProcessState(appDataPath(dataRoot, "pid.json"), RuntimeStateReadSchema).catch(() => undefined);
  return state?.pid === pid ? state.port : undefined;
}

function resolveCliDataRoot(parsed: ParsedCli, env: NodeJS.ProcessEnv): string {
  const explicit = flagString(parsed.flags, "dataRoot");
  return getDataRoot(explicit ? { ...env, [DATA_ROOT_ENV]: explicit } : env);
}

async function startCommand(
  parsed: ParsedCli,
  dataRoot: string,
  mode: "start" | "dev",
  options: CliRuntimeOptions
): Promise<number> {
  await ensureDataLayout(dataRoot);
  if (mode === "start" && !flagBoolean(parsed.flags, "foreground")) {
    return startDetachedCommand(parsed, dataRoot, options);
  }
  return startForegroundCommand(parsed, dataRoot, mode);
}

async function startDetachedCommand(
  parsed: ParsedCli,
  dataRoot: string,
  options: CliRuntimeOptions
): Promise<number> {
  const existing = await readProcessState(appDataPath(dataRoot, "pid.json"), RuntimeStateReadSchema);
  const processAlive = options.processAlive ?? processIsAlive;
  const probe = hostProbe(options);
  if (existing && await hostPidIsGenuine(dataRoot, existing, probe)) {
    console.log(`waifus backend already running at http://127.0.0.1:${existing.port}`);
    console.log(`data root: ${dataRoot}`);
    return 0;
  }
  const lock = await hostInstanceState(dataRoot, probe);
  if (lock.state === "running" || lock.state === "starting") {
    console.log(`waifus backend already running${lock.state === "running" ? ` (pid ${lock.pid})` : " (starting)"}`);
    console.log(`data root: ${dataRoot}`);
    return 0;
  }
  if (existing) {
    await rm(appDataPath(dataRoot, "pid.json"), { force: true });
  }
  await clearStaleHostInstanceLock(dataRoot, probe);

  const argv = options.argv ?? process.argv;
  const entrypoint = argv[1];
  if (!entrypoint) {
    throw new Error("Cannot locate waifus CLI entrypoint for detached start.");
  }
  const env = options.env ?? process.env;
  if ((!options.detachedSpawner || options.macDesktopHostStarter) && await shouldStartMacDesktopHost(options.platform ?? process.platform, env, dataRoot)) {
    const result = await (options.macDesktopHostStarter ?? launchMacDesktopHost)({
      executable: options.execPath ?? process.execPath, entrypoint, args: backendStartArgs(parsed, dataRoot), cwd: options.cwd ?? process.cwd(), env
    });
    if (result.kind !== "unavailable") {
      const host = await readProcessState(appDataPath(dataRoot, "pid.json"), RuntimeStateReadSchema);
      if (host && await hostPidIsGenuine(dataRoot, host, probe)) {
        console.log(`waifus backend running at http://127.0.0.1:${host.port} (macOS desktop session)`);
        console.log(`data root: ${dataRoot}`);
        return 0;
      }
      const lock = await hostInstanceState(dataRoot, probe);
      if (lock.state === "starting" || lock.state === "running" || (result.kind === "completed" && result.exitCode === 0)) {
        console.log("waifus backend started in the macOS desktop session; it may still be initializing.");
        console.log(`logs: ${appDataPath(dataRoot, "logs", "backend.log")}`);
        return 0;
      }
      // An accepted launch may already have spawned a child: never start a second process here.
      console.error("waifus desktop-session startup did not complete.");
      console.error(`logs: ${appDataPath(dataRoot, "logs", "backend.log")}`);
      return 1;
    }
    console.warn("No macOS desktop launch was available; Remote Access may require the login keychain to be unlocked. Starting the host normally.");
  }
  const detachedSpawner = options.detachedSpawner ?? spawn;
  const child = detachedSpawner(options.execPath ?? process.execPath, [entrypoint, "start", "--foreground", ...backendStartArgs(parsed, dataRoot)], {
    cwd: options.cwd ?? process.cwd(),
    detached: true,
    env: options.env ?? process.env,
    stdio: "ignore"
  });
  child.unref();
  if (!child.pid) {
    throw new Error("Failed to spawn detached waifus backend.");
  }

  const runtime = await (options.detachedBackendWaiter ?? waitForBackendStart)(
    dataRoot,
    child.pid,
    DETACHED_START_TIMEOUT_MS
  );
  if (!runtime) {
    // Two concurrent `waifus start`s both pass the check above; the backend's exclusive lock
    // lets only one child run, so a loser that exited reports the winner instead of failing.
    const winner = processAlive(child.pid) ? undefined : await hostInstanceState(dataRoot, probe);
    if (winner?.state === "running" && winner.pid !== child.pid) {
      const port = await hostPortFor(dataRoot, winner.pid);
      console.log(`waifus backend already running (pid ${winner.pid})${port ? ` at http://127.0.0.1:${port}` : ""}`);
      console.log(`data root: ${dataRoot}`);
      return 0;
    }
    if (processAlive(child.pid)) {
      console.log(`waifus backend is still starting after 30s; spawned pid ${child.pid}`);
      console.log(`data root: ${dataRoot}`);
      console.log(`logs: ${appDataPath(dataRoot, "logs", "backend.log")}`);
      return 0;
    }
    console.error(`waifus backend did not start within 30s; spawned pid ${child.pid} exited`);
    console.error(`logs: ${appDataPath(dataRoot, "logs", "backend.log")}`);
    return 1;
  }
  console.log(`waifus backend running at http://127.0.0.1:${runtime.port}`);
  if (runtime.discord.connecting) {
    console.log("Discord auto-connect is still connecting; dashboard/status will update when ready.");
  }
  console.log(`data root: ${dataRoot}`);
  return 0;
}

async function startForegroundCommand(
  parsed: ParsedCli,
  dataRoot: string,
  mode: "start" | "dev"
): Promise<number> {
  const port = flagNumber(parsed.flags, "port");
  const host = flagString(parsed.flags, "host");
  // Loaded only to run the host, so help, get/set and the other commands never load Discord or Fastify.
  const { startBackend } = await import("../backend/server.js");
  const running = await startBackend({ dataRoot, port, host, mode });
  console.log(`waifus backend running at ${running.url}`);
  console.log(`data root: ${dataRoot}`);

  const shutdown = async (signal: NodeJS.Signals) => {
    console.log(`received ${signal}, stopping waifus backend`);
    await running.close();
    process.exit(0);
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);

  await new Promise(() => undefined);
  return 0;
}

function backendStartArgs(parsed: ParsedCli, dataRoot: string): string[] {
  const args = ["--data-root", dataRoot];
  const host = flagString(parsed.flags, "host");
  const port = flagString(parsed.flags, "port");
  if (host) {
    args.push("--host", host);
  }
  if (port) {
    args.push("--port", port);
  }
  return args;
}

async function stopCommand(
  dataRoot: string,
  options: {
    quiet?: boolean;
    probe: ProcessIdentityProbe;
    kill?: (pid: number, signal: NodeJS.Signals) => void;
    waitForExit?: (pid: number, timeoutMs: number) => Promise<boolean>;
  }
): Promise<number> {
  const logFile = appDataPath(dataRoot, "logs", "backend.log");
  let tailController: AbortController | undefined;
  let tailDone: Promise<void> | undefined;
  let result: StopDaemonResult;
  try {
    result = await stopDaemonProcess({
      pidFile: appDataPath(dataRoot, "pid.json"),
      schema: RuntimeStateReadSchema,
      isAlive: options.probe.isAlive,
      verifyIdentity: (state) => hostPidIsGenuine(dataRoot, state, options.probe),
      kill: options.kill,
      waitForExit: options.waitForExit,
      beforeTerminate: async (pid) => {
        if (!options.quiet) {
          const logStartOffset = await fileSize(logFile);
          tailController = new AbortController();
          tailDone = tailShutdownLog(logFile, logStartOffset, tailController.signal);
          console.log(`sending SIGTERM to pid ${pid}`);
        }
      },
      beforeEscalate: (pid) => {
        if (!options.quiet) {
          console.log(`pid ${pid} did not exit within 20s of SIGTERM; escalating to SIGKILL`);
        }
      }
    });
  } finally {
    tailController?.abort();
    await tailDone;
  }
  // A crashed or SIGKILLed host leaves its lock behind; drop it once the holder is gone.
  if (result.state !== "still_running") await clearStaleHostInstanceLock(dataRoot, options.probe);
  if (!options.quiet) reportHostStop(result);
  return result.state === "still_running" ? 1 : 0;
}

function reportHostStop(result: StopDaemonResult): void {
  if (result.state === "absent") console.log("waifus backend is not running: no pid file found");
  if (result.state === "stale_removed") {
    console.log(`waifus backend is not running: stale pid ${result.pid} removed`);
  }
  if (result.state === "stopped") console.log(`stopped waifus backend pid ${result.pid}`);
  if (result.state === "still_running") {
    console.error(`pid ${result.pid} is still alive after SIGKILL`);
  }
}

async function statusCommand(
  dataRoot: string,
  probe: ProcessIdentityProbe,
  isAlive: (pid: number) => boolean = processIsAlive
): Promise<number> {
  const [runtime, pidState, remote] = await Promise.all([
    readProcessState(appDataPath(dataRoot, "runtime.json"), RuntimeStateReadSchema),
    readProcessState(appDataPath(dataRoot, "pid.json"), RuntimeStateReadSchema),
    readRemoteDaemonStatus(dataRoot, isAlive)
  ]);
  const hostRunning = pidState ? await hostPidIsGenuine(dataRoot, pidState, probe) : false;
  const paused = await loadAppConfig(dataRoot).then((config) => config.runtime.paused, () => runtime?.paused ?? false);
  const cast = await castHealth(new StorageService(dataRoot), { paused });
  console.log(
    JSON.stringify(
      {
        dataRoot,
        host: {
          running: hostRunning,
          pid: pidState?.pid,
          url: runtime ? `http://127.0.0.1:${runtime.port}` : undefined,
          runtime
        },
        remote,
        cast
      },
      null,
      2
    )
  );
  return hostRunning || remote.running ? 0 : 1;
}

async function doctorCommand(dataRoot: string, options: CliRuntimeOptions): Promise<number> {
  await ensureDataLayout(dataRoot);

  // doctor is read-only: it never calls runMigrations. An unmigrated (schemaVersion 1) data root
  // would otherwise crash every strict Zod parse below (`z.literal(CURRENT_SCHEMA_VERSION)`)
  // before doctor gets a chance to report anything useful. Degrade those three reads instead of
  // letting the error propagate — but only when the parse failure is specifically a schemaVersion
  // mismatch; any other validation failure (genuinely malformed data) still throws, so it surfaces
  // as a real error instead of a silent pass. The fallback is a thunk (not a plain value) so the
  // providers/discord-bots cases below can extract the real on-disk data leniently instead of
  // reporting a synthetic empty file — an unmigrated root with real stored credentials/bots must
  // still surface them, not hide them.
  let unmigrated = false;
  const degradeOnVersionMismatch = async <T>(load: () => Promise<T>, fallback: () => Promise<T> | T): Promise<T> => {
    try {
      return await load();
    } catch (error) {
      if (!isSchemaVersionMismatch(error)) throw error;
      unmigrated = true;
      return await fallback();
    }
  };

  const config = await degradeOnVersionMismatch(() => loadAppConfig(dataRoot), () => DEFAULT_APP_CONFIG);
  const storage = new StorageService(dataRoot);
  const providerFallback = ProviderCredentialsFileSchema.parse(createEmptyRevisionedFile({ providers: {} }));
  const providersConfigured = await degradeOnVersionMismatch(
    async () =>
      Object.keys(
        (await storage.readJson("user/providers.json", ProviderCredentialsFileSchema, providerFallback)).providers
      ),
    () => readProviderIdsLeniently(dataRoot)
  );
  const discordFallback = DiscordBotsFileSchema.parse(createEmptyRevisionedFile({ orchestrator: null, waifus: [] }));
  const discordSummary = await degradeOnVersionMismatch(
    async () => {
      const discordFile = await storage.readJson("user/discord-bots.json", DiscordBotsFileSchema, discordFallback);
      return {
        houseConfigured: discordFile.orchestrator?.token !== undefined,
        waifuBotCount: discordFile.waifus.length
      };
    },
    () => readDiscordBotsLeniently(dataRoot)
  );

  const warnings: string[] = [];
  if (unmigrated) {
    warnings.push("unmigrated data root — run `waifus start` to migrate");
  }

  const nodeMajor = Number.parseInt(process.versions.node.split(".")[0] ?? "0", 10);
  const [bundledOcr, unstamped, unresolvedModels, remoteAccess] = await Promise.all([
    diagnoseBundledOcr(),
    findUnstampedFiles(dataRoot),
    findUnresolvedModels(dataRoot),
    remoteManagementDoctorSummary(dataRoot, options)
  ]);
  // The Living cast's own state (L2 hand-offs): incomplete migration steps, unfinished or given-up
  // owner forgets, kept copies of unreadable forget records, queued scrubs, intake marks and pause.
  const cast = await castHealth(storage, { paused: config.runtime.paused });
  if (cast.incompleteMigrations.length > 0) warnings.push(`${cast.incompleteMigrations.length} migration step(s) left unreadable data alone; repair the file(s) and restart`);
  if (cast.forgetJobs.some((job) => job.pending.some((part) => !part.retried))) warnings.push("an owner forget has a part that was given up after 3 tries; fix the cause, then forget the person again");
  if (cast.corruptForgetCopies > 0) warnings.push(`${cast.corruptForgetCopies} kept copy/copies of an unreadable forget record (deleted after 7 days)`);
  for (const entry of cast.waifusWithoutBot) warnings.push(noBotNotice(entry));
  const result = {
    node: {
      version: process.versions.node,
      ok: nodeMajor >= 20
    },
    dataRoot,
    config,
    warnings,
    schema: {
      unstamped
    },
    models: {
      unresolved: unresolvedModels
    },
    ocr: {
      config: config.ocr,
      platform: process.platform,
      arch: process.arch,
      bundled: bundledOcr
    },
    providersConfigured,
    discord: {
      houseConfigured: discordSummary.houseConfigured,
      waifuBotCount: discordSummary.waifuBotCount,
      warnings: [
        "MESSAGE_CONTENT intent must be enabled for complete Discord channel context.",
        "GUILD_MEMBERS intent is optional unless full member refreshes are required."
      ]
    },
    remoteAccess,
    cast
  };
  console.log(JSON.stringify(result, null, 2));
  // models.unresolved is informational only (§7.3 doctor-warning intent) — it never flips the
  // exit code.
  return result.node.ok ? 0 : 1;
}

function remoteTargetSupport(
  platform: NodeJS.Platform,
  arch: NodeJS.Architecture
): Readonly<{ supported: boolean; note: string | null }> {
  if (platform === "darwin" && arch === "x64") {
    return Object.freeze({
      supported: false,
      note: "Intel macOS remote mode is a later follow-up."
    });
  }
  if (platform === "linux" && arch === "arm") {
    return Object.freeze({
      supported: false,
      note: "Linux ARMv7 remote mode is a later follow-up."
    });
  }
  const supported = (platform === "darwin" && arch === "arm64")
    || (platform === "win32" && (arch === "x64" || arch === "arm64"))
    || (platform === "linux" && (arch === "x64" || arch === "arm64"));
  return Object.freeze({
    supported,
    note: supported ? null : `Remote mode is not supported on ${platform}/${arch}.`
  });
}

async function remoteManagementDoctorSummary(
  dataRoot: string,
  options: CliRuntimeOptions
): Promise<Record<string, unknown>> {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const target = remoteTargetSupport(platform, arch);
  const isAlive = options.processAlive ?? processIsAlive;
  const [hostRuntime, hostPid, remote] = await Promise.all([
    readProcessState(appDataPath(dataRoot, "runtime.json"), RuntimeStateReadSchema),
    readProcessState(appDataPath(dataRoot, "pid.json"), RuntimeStateReadSchema),
    readRemoteDaemonStatus(dataRoot, isAlive)
  ]);
  const hostRunning = hostPid ? await hostPidIsGenuine(dataRoot, hostPid, hostProbe(options)) : false;
  const remoteRuntime = remote.runtime;
  const runtimeVerified = remote.running
    && remoteRuntime?.helperState === "ready"
    && remoteRuntime.helperVersion !== null
    && remoteRuntime.helperReleaseSequence !== null;
  const helperState = !target.supported
    ? "unsupported"
    : runtimeVerified
      ? "runtime_verified"
      : "missing";
  return Object.freeze({
    target: Object.freeze({ platform, arch, ...target }),
    helperPackage: Object.freeze({
      state: helperState,
      verified: runtimeVerified,
      version: runtimeVerified ? remoteRuntime.helperVersion : null,
      releaseSequence: runtimeVerified ? remoteRuntime.helperReleaseSequence : null,
      protocol: runtimeVerified ? remoteRuntime.protocol : null,
      capabilities: runtimeVerified ? [...remoteRuntime.capabilities] : [],
      lastErrorCode: runtimeVerified || !target.supported
        ? null
        : remoteRuntime?.lastErrorCode
          ?? hostRuntime?.remoteAccess?.lastErrorCode
          ?? "helper_missing"
    }),
    host: Object.freeze({
      running: hostRunning,
      pid: hostPid?.pid,
      runtime: hostRuntime?.remoteAccess ?? null
    }),
    remote: Object.freeze({
      running: remote.running,
      pid: remote.pid,
      runtime: remoteRuntime
        ? Object.freeze({
            helperVersion: remoteRuntime.helperVersion,
            helperReleaseSequence: remoteRuntime.helperReleaseSequence,
            protocol: remoteRuntime.protocol,
            capabilities: [...remoteRuntime.capabilities],
            helperState: remoteRuntime.helperState,
            activationState: remoteRuntime.activationState,
            controlState: remoteRuntime.controlState,
            directState: remoteRuntime.directState,
            rememberedHostCount: remoteRuntime.rememberedHostCount,
            selectionState: remoteRuntime.selectionState,
            lastDirectAt: remoteRuntime.lastDirectAt,
            lastErrorCode: remoteRuntime.lastErrorCode
          })
        : null
    }),
    network: Object.freeze({
      stun: "unknown",
      udp: "unknown",
      portMapping: "unknown"
    })
  });
}

// True only when every issue in the Zod failure is the schemaVersion literal mismatch — i.e. the
// *only* thing wrong is that the file predates the current migration. Any other validation issue
// (missing fields, wrong types, genuinely malformed content) returns false so the caller rethrows
// instead of masking a real error behind the "unmigrated" degrade path.
function isSchemaVersionMismatch(error: unknown): boolean {
  const zodError = error instanceof z.ZodError ? error : unwrapZodErrorCause(error);
  return (
    zodError !== undefined &&
    zodError.issues.length > 0 &&
    zodError.issues.every((issue) => issue.path.length === 1 && issue.path[0] === "schemaVersion")
  );
}

function unwrapZodErrorCause(error: unknown): z.ZodError | undefined {
  const cause = (error as { cause?: unknown } | undefined)?.cause;
  return cause instanceof z.ZodError ? cause : undefined;
}

async function cleanCommand(
  parsed: ParsedCli,
  dataRoot: string,
  processAlive: (pid: number) => boolean
): Promise<number> {
  const force = flagBoolean(parsed.flags, "force");
  const includeLogs = flagBoolean(parsed.flags, "includeLogs");
  const daemonState = await inspectCleanDaemonState(dataRoot, processAlive);
  if (reportCleanDaemonRefusal(daemonState)) return 1;

  let preservedPairCount: number;
  try {
    preservedPairCount = await validatePreservedRemoteStateForClean(dataRoot);
  } catch (error) {
    console.error(`clean refused: ${(error as Error).message}`);
    return 1;
  }
  if (!force) {
    const confirmed = await confirm(
      `Delete saved Discord Waifus user data in ${dataRoot}? Type "delete" to continue: `
    );
    if (!confirmed) {
      console.log("clean cancelled");
      return 1;
    }
  }

  // Confirmation may take arbitrarily long. Recheck immediately before deletion so a daemon
  // started while the prompt was open cannot be cleaned out from underneath its live state.
  const finalDaemonState = await inspectCleanDaemonState(dataRoot, processAlive);
  if (reportCleanDaemonRefusal(finalDaemonState)) return 1;
  try {
    preservedPairCount = await validatePreservedRemoteStateForClean(dataRoot);
  } catch (error) {
    console.error(`clean refused: ${(error as Error).message}`);
    return 1;
  }

  const paths = remoteStatePaths(dataRoot);
  const deletionTargets = [
    { filePath: resolveDataPath(dataRoot, "user"), recursive: true },
    { filePath: resolveDataPath(dataRoot, "config.toml"), recursive: false },
    { filePath: appDataPath(dataRoot, "cache"), recursive: true },
    { filePath: paths.backendPid, recursive: false },
    { filePath: paths.backendRuntime, recursive: false },
    { filePath: paths.hostRuntimeRoot, recursive: true },
    { filePath: paths.remoteGatewayRuntimeRoot, recursive: true },
    ...(includeLogs
      ? [paths.backendLog, paths.hostLog, paths.remoteGatewayLog].map((filePath) => ({
          filePath,
          recursive: false
        }))
      : [])
  ];
  const validatedTargets = deletionTargets.map(({ filePath, recursive }) => ({
    filePath: cleanTargetPath(dataRoot, filePath),
    recursive
  }));
  await Promise.all(validatedTargets.map(({ filePath, recursive }) =>
    rm(filePath, { recursive, force: true })
  ));
  await ensureDataLayout(dataRoot);
  console.log(
    `cleaned ordinary user data in ${dataRoot}; preserved ${preservedPairCount} remote pairing${preservedPairCount === 1 ? "" : "s"}.`
  );
  console.log(
    "To remove the installation identity and all pairings, use Reset identity in local Settings → Remote Access. The POST /api/remote-access/reset flow is local-only."
  );
  return 0;
}

function reportCleanDaemonRefusal(state: {
  running: Array<{ label: string; pid: number }>;
  error?: string;
}): boolean {
  if (state.error) {
    console.error(`clean refused: ${state.error}`);
    return true;
  }
  if (state.running.length > 0) {
    console.error(
      `clean refused: stop the running ${state.running.map((entry) => `${entry.label} (pid ${entry.pid})`).join(", ")} first.`
    );
    return true;
  }
  return false;
}

const CleanPidStateSchema = z.object({
  pid: z.number().int().positive()
}).passthrough();

async function inspectCleanDaemonState(
  dataRoot: string,
  processAlive: (pid: number) => boolean
): Promise<{
  running: Array<{ label: string; pid: number }>;
  error?: string;
}> {
  const paths = remoteStatePaths(dataRoot);
  const candidates = [
    { label: "host daemon", filePath: paths.backendPid },
    { label: "host remote helper", filePath: paths.hostRuntimePid },
    { label: "remote gateway", filePath: paths.remoteGatewayRuntimePid }
  ];
  const running: Array<{ label: string; pid: number }> = [];
  for (const candidate of candidates) {
    let value: unknown;
    try {
      const info = await lstat(candidate.filePath);
      if (info.isSymbolicLink() || !info.isFile()) {
        throw new Error("PID state is not a regular file.");
      }
      const raw = await readFile(candidate.filePath, "utf8");
      value = JSON.parse(raw);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return {
        running,
        error: `cannot verify ${candidate.label} state at ${candidate.filePath}; no files were changed.`
      };
    }
    const parsed = CleanPidStateSchema.safeParse(value);
    if (!parsed.success) {
      return {
        running,
        error: `cannot verify ${candidate.label} PID state at ${candidate.filePath}; no files were changed.`
      };
    }
    try {
      if (processAlive(parsed.data.pid)) {
        running.push({ label: candidate.label, pid: parsed.data.pid });
      }
    } catch {
      return {
        running,
        error: `cannot verify whether ${candidate.label} pid ${parsed.data.pid} is stopped; no files were changed.`
      };
    }
  }
  // A host still booting holds the instance lock before it writes pid.json.
  const lock = await hostInstanceState(dataRoot, { isAlive: processAlive, startTime: (pid) => processStartTime(pid) });
  if (lock.state === "starting") {
    return { running, error: "a waifus host is starting for this data root; no files were changed." };
  }
  if (lock.state === "running" && !running.some((entry) => entry.pid === lock.pid)) {
    running.push({ label: "host daemon", pid: lock.pid });
  }
  return { running };
}

async function validatePreservedRemoteStateForClean(dataRoot: string): Promise<number> {
  const paths = remoteStatePaths(dataRoot);
  for (const directory of [
    paths.hostStateRoot,
    paths.trustRoot,
    paths.operationsRoot,
    paths.auditRoot,
    paths.remoteGatewayStateRoot
  ]) {
    await assertOptionalOwnedDirectory(directory);
  }
  const [config, installation, trustIndex, rememberedHosts] = await Promise.all([
    readOptionalJson(paths.hostConfig),
    readOptionalJson(paths.installation),
    readOptionalJson(paths.trustIndex),
    inspectRememberedHostState(dataRoot)
  ]);
  if (config === undefined && installation === undefined && trustIndex === undefined) {
    const [trustEntries, gatewayEntries] = await Promise.all([
      readDirectoryOrEmpty(paths.trustRoot),
      readDirectoryOrEmpty(paths.remoteGatewayStateRoot)
    ]);
    if (trustEntries.length > 0 || gatewayEntries.length > 0 || rememberedHosts.exists) {
      throw new Error("remote trust metadata exists without its installation state; repair it before cleaning.");
    }
    return 0;
  }
  if (config === undefined || installation === undefined || trustIndex === undefined) {
    throw new Error("preserved remote installation state is incomplete; repair it before cleaning.");
  }
  RemoteAccessConfigV1Schema.parse(config);
  RemoteAccessInstallationStateV1Schema.parse(installation);
  return RemoteAccessTrustIndexV1Schema.parse(trustIndex).pairs.length + rememberedHosts.hostCount;
}

function cleanTargetPath(dataRoot: string, filePath: string): string {
  const root = path.resolve(dataRoot);
  const target = path.resolve(filePath);
  const relative = path.relative(root, target);
  if (
    relative === ""
    || relative === ".."
    || relative.startsWith(`..${path.sep}`)
    || path.isAbsolute(relative)
  ) {
    throw new Error(`clean target escapes the canonical data root: ${filePath}`);
  }
  return target;
}

async function readOptionalJson(filePath: string): Promise<unknown | undefined> {
  try {
    const info = await lstat(filePath);
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new Error(`preserved remote state is not an owned regular file: ${filePath}`);
    }
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new Error(`preserved remote state has the wrong owner: ${filePath}`);
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new Error(`preserved remote state permissions are too broad: ${filePath}`);
    }
    return JSON.parse(await readFile(filePath, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

async function readDirectoryOrEmpty(directory: string): Promise<string[]> {
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`preserved remote state is not an owned directory: ${directory}`);
    }
    return await readdir(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function assertOptionalOwnedDirectory(directory: string): Promise<void> {
  try {
    const info = await lstat(directory);
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`preserved remote state is not an owned directory: ${directory}`);
    }
    if (typeof process.getuid === "function" && info.uid !== process.getuid()) {
      throw new Error(`preserved remote state directory has the wrong owner: ${directory}`);
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new Error(`preserved remote state directory permissions are too broad: ${directory}`);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
}

async function updateCommand(parsed: ParsedCli, options: CliRuntimeOptions): Promise<number> {
  if (parsed.flags.auto !== undefined) {
    const { automaticUpdateStatus } = await import("../backend/updates/worker.js");
    const { updateInstallation, launchUpdateWorker } = await import("../backend/updates/control.js");
    const { updateAppConfig } = await import("../config/appConfig.js");
    const root = resolveCliDataRoot(parsed, options.env ?? process.env);
    const action = flagString(parsed.flags, "auto") ?? "on";
    if (action === "status") { console.log(JSON.stringify(await automaticUpdateStatus(root), null, 2)); return 0; }
    if (action !== "on" && action !== "off") { console.error("Use --auto on, off or status."); return 1; }
    const installation = await updateInstallation();
    if (action === "on" && !installation) {
      console.error("Automatic updates require a global npm installation; source checkouts are never replaced."); return 1;
    }
    await ensureDataLayout(root);
    await updateAppConfig(root, { updates: { enabled: action === "on" } });
    if (action === "on" && installation) launchUpdateWorker(installation);
    console.log(action === "on"
      ? "Idle updates enabled. Restart any older host/remote gateway once to register idle tracking."
      : "Idle updates disabled. Manual waifus update remains available.");
    return 0;
  }
  const runner = options.processRunner ?? defaultProcessRunner;
  const forceNpm = flagBoolean(parsed.flags, "npm") || flagBoolean(parsed.flags, "global");
  const forceGithub = flagBoolean(parsed.flags, "github") || flagBoolean(parsed.flags, "release");

  if (flagBoolean(parsed.flags, "git")) {
    console.error(
      "waifus update only updates installed packages. For source checkouts, run git pull, npm install, and npm run build yourself."
    );
    return 1;
  }

  if (forceNpm && forceGithub) {
    console.error("Use either --npm/--global or --github/--release, not both.");
    return 1;
  }

  const { updateInstallation, installationLock } = await import("../backend/updates/control.js");
  const installation = await updateInstallation();
  const update = () => forceGithub ? updateGithubReleasePackage(runner, options) : updateGlobalNpmPackage(runner, options);
  return installation ? installationLock(installation.stateDir, "transaction", update) : update();
}

async function updateGlobalNpmPackage(runner: CliProcessRunner, options: CliRuntimeOptions): Promise<number> {
  const npm = npmCommand(options.platform ?? process.platform);
  const installArgs = ["install", "-g", UPDATE_PACKAGE_SPEC, "--force"];

  console.log(`Updating ${UPDATE_PACKAGE_NAME} from npm...`);
  const code = await installAndRelinkAfterLegacyCleanup(npm, installArgs, runner, options);
  if (code !== 0) {
    console.error(`Failed to update ${UPDATE_PACKAGE_NAME}; npm exited with code ${code}.`);
    return code;
  }
  console.log(`Updated ${UPDATE_PACKAGE_NAME} globally. Restart any running waifus backend to use the new version.`);
  return 0;
}

async function updateGithubReleasePackage(runner: CliProcessRunner, options: CliRuntimeOptions): Promise<number> {
  const fetchRelease = options.githubReleaseFetcher ?? fetchLatestGithubRelease;
  console.log(`Checking latest GitHub release for ${UPDATE_PACKAGE_NAME}...`);
  const release = await fetchRelease();
  const asset = selectGithubReleaseTarball(release);
  if (!asset) {
    console.error(
      `Latest GitHub release does not include a ${GITHUB_RELEASE_TARBALL_PACKAGES.map(npmPackTarballPrefix).join("*.tgz or ")}*.tgz asset.`
    );
    return 1;
  }

  const npm = npmCommand(options.platform ?? process.platform);
  const label = release.tag_name ? ` ${release.tag_name}` : "";
  const installArgs = ["install", "-g", asset.browser_download_url, "--force"];
  console.log(`Updating ${UPDATE_PACKAGE_NAME} from GitHub release${label}...`);
  const code = await installAndRelinkAfterLegacyCleanup(npm, installArgs, runner, options);
  if (code !== 0) {
    console.error(`Failed to update ${UPDATE_PACKAGE_NAME}; npm exited with code ${code}.`);
    return code;
  }
  console.log(`Updated ${UPDATE_PACKAGE_NAME} from GitHub release. Restart any running waifus backend to use the new version.`);
  return 0;
}

async function installAndRelinkAfterLegacyCleanup(
  npm: string,
  installArgs: string[],
  runner: CliProcessRunner,
  options: CliRuntimeOptions
): Promise<number> {
  const env = options.env ?? process.env;
  const installCode = await runner.run(npm, installArgs, { env });
  if (installCode !== 0) {
    return installCode;
  }

  console.log(`Cleaning up legacy ${LEGACY_PACKAGE_NAME} package if present...`);
  const uninstallCode = await runner.run(npm, ["uninstall", "-g", LEGACY_PACKAGE_NAME], { env });
  if (uninstallCode !== 0) {
    return uninstallCode;
  }

  console.log("Relinking the waifus command to the WaifuCave package...");
  return runner.run(npm, installArgs, { env });
}

const defaultProcessRunner: CliProcessRunner = {
  run: runProcess
};

async function runProcess(command: string, args: string[], options: CliProcessOptions = {}): Promise<number> {
  return new Promise((resolve) => {
    let settled = false;
    const settle = (code: number) => {
      if (!settled) {
        settled = true;
        resolve(code);
      }
    };
    const child = spawn(command, args, {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: "inherit"
    });
    child.once("error", (error) => {
      console.error(`Failed to start ${command}: ${error.message}`);
      settle(1);
    });
    child.once("exit", (code, signal) => {
      if (signal) {
        console.error(`${command} exited from signal ${signal}.`);
        settle(1);
        return;
      }
      settle(code ?? 1);
    });
  });
}

async function fetchLatestGithubRelease(): Promise<GitHubRelease> {
  const response = await fetch(GITHUB_RELEASES_API, {
    headers: {
      accept: "application/vnd.github+json",
      "user-agent": "discord-waifus-cli"
    }
  });
  if (!response.ok) {
    throw new Error(`GitHub release lookup failed: ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as GitHubRelease;
}

function selectGithubReleaseTarball(release: GitHubRelease): GitHubReleaseAsset | undefined {
  for (const packageName of GITHUB_RELEASE_TARBALL_PACKAGES) {
    const asset = selectPackageTarball(release, packageName);
    if (asset) {
      return asset;
    }
  }
  return undefined;
}

function npmPackTarballPrefix(packageName: string): string {
  return `${packageName.replace(/^@/u, "").replace(/\//gu, "-")}-`;
}

function selectPackageTarball(release: GitHubRelease, packageName: string): GitHubReleaseAsset | undefined {
  const prefix = npmPackTarballPrefix(packageName);
  return release.assets?.find(
    (asset) => asset.name.startsWith(prefix) && asset.name.endsWith(".tgz") && looksLikeNpmPackVersion(asset.name, prefix)
  );
}

function looksLikeNpmPackVersion(assetName: string, prefix: string): boolean {
  const suffix = assetName.slice(prefix.length, -".tgz".length);
  return /^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(suffix);
}

function npmCommand(platform: NodeJS.Platform): string {
  return platform === "win32" ? "npm.cmd" : "npm";
}


async function fileSize(filePath: string): Promise<number> {
  try {
    const info = await stat(filePath);
    return info.size;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return 0;
    }
    throw error;
  }
}

async function tailShutdownLog(logFile: string, fromOffset: number, signal: AbortSignal): Promise<void> {
  let offset = fromOffset;
  let pending = "";
  while (!signal.aborted) {
    let size: number;
    try {
      size = (await stat(logFile)).size;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await new Promise((resolve) => setTimeout(resolve, 100));
      continue;
    }
    if (size > offset) {
      const handle = await open(logFile, "r");
      try {
        const buf = Buffer.alloc(size - offset);
        await handle.read(buf, 0, buf.length, offset);
        offset = size;
        pending += buf.toString("utf8");
        const lines = pending.split("\n");
        pending = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          let entry: { message?: unknown; context?: { step?: unknown; ms?: unknown; totalMs?: unknown } };
          try {
            entry = JSON.parse(line);
          } catch {
            continue;
          }
          const message = typeof entry.message === "string" ? entry.message : "";
          const step = typeof entry.context?.step === "string" ? entry.context.step : undefined;
          if (message === "Shutdown step start" && step) {
            console.log(`  ${step} ...`);
          } else if (message === "Shutdown step done" && step) {
            const ms = typeof entry.context?.ms === "number" ? entry.context.ms : undefined;
            console.log(`  ${step} done${ms !== undefined ? ` in ${ms}ms` : ""}`);
          } else if (message === "Backend stopped") {
            const totalMs = typeof entry.context?.totalMs === "number" ? entry.context.totalMs : undefined;
            console.log(`  backend stopped${totalMs !== undefined ? ` (total ${totalMs}ms)` : ""}`);
          }
        }
      } finally {
        await handle.close();
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function waitForBackendStart(dataRoot: string, pid: number, timeoutMs: number) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const runtime = await readProcessState(
      appDataPath(dataRoot, "runtime.json"),
      RuntimeStateReadSchema
    );
    if (runtime?.pid === pid && processIsAlive(pid)) {
      return runtime;
    }
    // A child that already exited (e.g. it lost the host lock to a concurrent start) will
    // never write runtime.json; stop waiting so the caller can report why.
    if (!processIsAlive(pid)) return undefined;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return undefined;
}

async function confirm(prompt: string): Promise<boolean> {
  const rl = createInterface({ input, output });
  try {
    const answer = await rl.question(prompt);
    return answer.trim().toLowerCase() === "delete";
  } finally {
    rl.close();
  }
}
