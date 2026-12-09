import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { desktopHostEnvironment, launchMacDesktopHost, shouldStartMacDesktopHost } from "../src/cli/macosDesktopHost.js";
import { remoteStatePaths } from "../src/remote/paths.js";
import { makeTempRoot, removeTempRoot } from "./testUtils.js";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(removeTempRoot)); });

async function config(enabled: boolean) {
  const root = await makeTempRoot(); roots.push(root);
  const target = remoteStatePaths(root).hostConfig;
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, JSON.stringify({ revision: "1", enabled, displayName: "Beta", updatedAt: "1" }));
  return root;
}

const base = { executable: "/opt/homebrew/bin/node", entrypoint: "/opt/homebrew/bin/waifus", args: ["--data-root", "/tmp/example&<root>"], cwd: "/tmp", env: { HOME: "/Users/test", PATH: "/opt/homebrew/bin:/usr/bin", SSH_CONNECTION: "network details", OPENAI_API_KEY: "must-not-copy", NODE_OPTIONS: "--require=secret" }, uid: 501 };

describe("macOS desktop-session host launch", () => {
  it("only selects a desktop handoff for a macOS SSH start with enabled remote access", async () => {
    const enabled = await config(true), disabled = await config(false);
    expect(await shouldStartMacDesktopHost("darwin", { SSH_CONNECTION: "yes" }, enabled)).toBe(true);
    expect(await shouldStartMacDesktopHost("darwin", { SSH_TTY: "/dev/ttys001" }, enabled)).toBe(true);
    expect(await shouldStartMacDesktopHost("darwin", {}, enabled)).toBe(false);
    expect(await shouldStartMacDesktopHost("darwin", { SSH_CONNECTION: "yes" }, disabled)).toBe(false);
    expect(await shouldStartMacDesktopHost("linux", { SSH_CONNECTION: "yes" }, enabled)).toBe(false);
    expect(await shouldStartMacDesktopHost("darwin", { SSH_CONNECTION: "yes" }, path.join(enabled,"missing"))).toBe(false);
  });
  it("does not copy arbitrary SSH environment variables, credentials or node options", () => {
    expect(desktopHostEnvironment(base.env)).toEqual({ HOME: "/Users/test", PATH: "/opt/homebrew/bin:/usr/bin" });
  });
  it("launches an ephemeral GUI job and removes the registration after its receipt", async () => {
    const calls: string[][] = [];
    let directory = "";
    const runLaunchctl = async (args: string[]) => {
      calls.push(args);
      if (args[0] === "bootstrap") {
        directory = path.dirname(args[2]!);
        const plist = await readFile(args[2]!, "utf8");
        expect(plist).toContain("AbandonProcessGroup");
        expect(plist).toContain("/tmp/example&amp;&lt;root&gt;");
        expect(plist).not.toContain("must-not-copy");
        expect(plist).not.toContain("network details");
        expect(plist).not.toContain("--require=secret");
        await writeFile(path.join(directory,"result.json"), JSON.stringify({ exitCode: 0 }));
      }
    };
    expect(await launchMacDesktopHost({ ...base, runLaunchctl })).toEqual({ kind:"completed", exitCode:0 });
    expect(calls.map((c)=>c[0])).toEqual(["print","bootstrap","bootout"]);
    expect(calls[2]![1]).toMatch(/^gui\/501\/com\.waifucave\.waifus\.desktop-start\./);
    await expect(readFile(path.join(directory,"start.plist"))).rejects.toThrow();
  });
  it("fails closed when no GUI session is available and doesn't launch anything", async () => {
    const runLaunchctl = vi.fn(async () => { throw new Error("unavailable"); });
    expect(await launchMacDesktopHost({ ...base, runLaunchctl })).toEqual({kind:"unavailable"});
    expect(runLaunchctl).toHaveBeenCalledExactlyOnceWith(["print","gui/501"]);
  });
  it("does not treat an accepted but timed-out launch as an unavailable GUI", async () => {
    let now = 0;
    const runLaunchctl = vi.fn(async () => undefined);
    expect(await launchMacDesktopHost({ ...base, runLaunchctl, now:()=>now, timeoutMs:200, waitMs:async (ms)=>{now+=ms;} })).toEqual({kind:"timed_out"});
    expect(runLaunchctl.mock.calls.map(([args])=>args[0])).toEqual(["print","bootstrap","bootout"]);
  });
});
