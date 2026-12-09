import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { promisify } from "node:util";
import { RemoteAccessConfigV1Schema } from "../shared/schemas/remoteLifecycle.js";
import { remoteStatePaths } from "../remote/paths.js";

const execute = promisify(execFile);
const HANDOFF_TIMEOUT_MS = 40_000;

export type MacDesktopHostResult =
  | { kind: "unavailable" }
  | { kind: "completed"; exitCode: number }
  | { kind: "timed_out" };

export type MacDesktopHostOptions = {
  executable: string;
  entrypoint: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  uid?: number;
  /** Test seams. The real implementation uses the current user's GUI bootstrap, never sudo. */
  runLaunchctl?: (args: string[]) => Promise<void>;
  waitMs?: (ms: number) => Promise<void>;
  now?: () => number;
  timeoutMs?: number;
};

export async function shouldStartMacDesktopHost(platform: NodeJS.Platform, env: NodeJS.ProcessEnv, dataRoot: string): Promise<boolean> {
  if (platform !== "darwin" || !(env.SSH_CONNECTION || env.SSH_CLIENT || env.SSH_TTY)) return false;
  try {
    return RemoteAccessConfigV1Schema.parse(JSON.parse(await readFile(remoteStatePaths(dataRoot).hostConfig, "utf8"))).enabled;
  } catch { return false; }
}

// The desktop launch is a same-user session handoff, not a keychain unlock. Never write the
// SSH session's entire environment (potential credentials, SSH agent sockets or NODE_OPTIONS)
// into a plist. The data root/HTTP options are in the explicit CLI arguments.
export function desktopHostEnvironment(env: NodeJS.ProcessEnv): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of ["HOME", "PATH", "LANG", "LC_CTYPE", "DC_WAIFUS_LAYA_PYTHON"] as const) {
    if (typeof env[key] === "string" && env[key]!.length > 0) out[key] = env[key]!;
  }
  return out;
}

const xml = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;").replaceAll("'", "&apos;");
const string = (value: string) => `<string>${xml(value)}</string>`;
const field = (key: string, value: string) => `<key>${xml(key)}</key>${value}`;

// A short-lived wrapper invokes the ordinary detached start inside the GUI audit session. It
// reports only an exit status in a private directory; no authentication information is copied.
const WRAPPER = `const {spawnSync}=require('node:child_process');const {writeFileSync}=require('node:fs');const [receipt,...argv]=process.argv.slice(1);const env={...process.env};for(const k of ['SSH_CONNECTION','SSH_CLIENT','SSH_TTY'])delete env[k];const result=spawnSync(process.execPath,argv,{stdio:'ignore',env});writeFileSync(receipt,JSON.stringify({exitCode:Number.isInteger(result.status)?result.status:1}),{mode:0o600,flag:'wx'});`;

function agentPlist(label: string, receipt: string, opts: MacDesktopHostOptions): string {
  const args = [opts.executable, "-e", WRAPPER, "--", receipt, path.resolve(opts.cwd, opts.entrypoint), "start", ...opts.args];
  const env = Object.entries(desktopHostEnvironment(opts.env)).map(([k,v]) => field(k, string(v))).join("");
  return `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd"><plist version="1.0"><dict>${field("Label", string(label))}${field("ProgramArguments", `<array>${args.map(string).join("")}</array>`)}${field("WorkingDirectory", string(opts.cwd))}${field("EnvironmentVariables", `<dict>${env}</dict>`)}${field("RunAtLoad", "<true/>")}${field("AbandonProcessGroup", "<true/>")}</dict></plist>`;
}

export async function launchMacDesktopHost(opts: MacDesktopHostOptions): Promise<MacDesktopHostResult> {
  const uid = opts.uid ?? process.getuid?.();
  if (uid === undefined || !Number.isInteger(uid) || uid < 0) return { kind: "unavailable" };
  const domain = `gui/${uid}`;
  const run = opts.runLaunchctl ?? (async (args) => { await execute("/bin/launchctl", args, { timeout: 5_000, maxBuffer: 8 * 1024 * 1024 }); });
  const wait = opts.waitMs ?? ((ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = opts.now ?? Date.now;
  try { await run(["print", domain]); } catch { return { kind: "unavailable" }; }
  let directory: string;
  try { directory = await mkdtemp("/tmp/waifus-desktop-"); } catch { return { kind: "unavailable" }; } // mode 0700; not a persistent LaunchAgent
  const label = `com.waifucave.waifus.desktop-start.${randomUUID()}`;
  const plist = path.join(directory, "start.plist");
  const receipt = path.join(directory, "result.json");
  let registered = false;
  try {
    try { await writeFile(plist, agentPlist(label, receipt, opts), { mode: 0o600, flag: "wx" }); }
    catch { return { kind: "unavailable" }; }
    try { await run(["bootstrap", domain, plist]); registered = true; }
    catch {
      // launchctl can report an error after registering a job. Do not spawn again if it exists.
      try { await run(["print", `${domain}/${label}`]); registered = true; }
      catch { return { kind: "unavailable" }; }
    }
    const deadline = now() + (opts.timeoutMs ?? HANDOFF_TIMEOUT_MS);
    while (now() < deadline) {
      try {
        const result = JSON.parse(await readFile(receipt, "utf8")) as { exitCode?: unknown };
        if (typeof result.exitCode === "number" && Number.isInteger(result.exitCode)) return { kind: "completed", exitCode: result.exitCode };
      } catch { /* The wrapper may still be starting. */ }
      await wait(100);
    }
    return { kind: "timed_out" };
  } finally {
    // AbandonProcessGroup leaves the ordinary detached backend alive when this wrapper exits.
    // Never leave a launchd registration or a readable plist behind.
    if (registered) await run(["bootout", `${domain}/${label}`]).catch(() => undefined);
    await rm(directory, { recursive: true, force: true });
  }
}
