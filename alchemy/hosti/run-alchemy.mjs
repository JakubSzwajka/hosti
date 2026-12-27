import { chmodSync, mkdirSync, lstatSync, realpathSync, symlinkSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { runtimeEnvironment } from "./runtime.mjs";

const ownerHashPattern = /^scrypt:16384:8:1:[A-Za-z0-9_-]{22}:[A-Za-z0-9_-]{43}$/;

function privateDirectory(path, tighten = false) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== process.getuid()) {
    throw new Error(`Expected an owned directory: ${path}`);
  }
  if (tighten) chmodSync(path, 0o700);
  else if ((info.mode & 0o777) !== 0o700) throw new Error(`Expected 0700 permissions: ${path}`);
  return path;
}

function checkedLink(path, target) {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (info) {
    if (!info.isSymbolicLink() || realpathSync(path) !== realpathSync(target)) {
      throw new Error(`Explicit migration required for unexpected path: ${path}`);
    }
  } else symlinkSync(target, path);
}

try {
  const runtime = runtimeEnvironment(process.env.HOSTI_RUNTIME_ENV);
  if (!ownerHashPattern.test(runtime.HOSTI_OWNER_PASSWORD_HASH.trim())) {
    throw new Error("Malformed HOSTI_OWNER_PASSWORD_HASH");
  }
  const values = [
    ...new Set(
      [process.env.HOSTI_RUNTIME_ENV, ...Object.values(runtime)]
        .filter(Boolean)
        .flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]),
    ),
  ].sort((a, b) => b.length - a.length);
  const state = privateDirectory(join(homedir(), ".local/share/alchemy/state"));
  const project = privateDirectory(join(process.cwd(), ".alchemy"), true);
  const protectedRuntime = privateDirectory(join(state, ".hosti-runtime"));
  checkedLink(join(project, "log"), privateDirectory(join(protectedRuntime, "project-log")));
  const home = privateDirectory(join(protectedRuntime, "auth-home"));
  privateDirectory(join(home, "logs"));
  const source = resolve(process.env.ALCHEMY_HOME || join(homedir(), ".alchemy"));
  for (const name of ["profiles", "credentials", "profiles.json", "lock", "id"]) {
    if (existsSync(join(source, name))) checkedLink(join(home, name), join(source, name));
  }
  const child = spawn(
    "bun",
    ["run", "alchemy", process.argv[2], "--stage", "prod", ...process.argv.slice(3)],
    {
      env: { ...process.env, ALCHEMY_HOME: home },
      stdio: ["inherit", "pipe", "pipe"],
      detached: true,
    },
  );
  for (const stream of [child.stdout, child.stderr]) {
    createInterface({ input: stream }).on("line", (line) => {
      for (const value of values) line = line.replaceAll(value, "[REDACTED]");
      console.log(line);
    });
  }
  let stopping = false,
    killTimer;
  const signalGroup = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  };
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      if (stopping) return;
      stopping = true;
      signalGroup(signal);
      killTimer = setTimeout(() => signalGroup("SIGKILL"), 10_000);
    });
  child.on("error", () => {
    console.error("Could not start Alchemy");
    process.exitCode = 1;
  });
  child.on("close", (code) => {
    clearTimeout(killTimer);
    process.exitCode = stopping ? 1 : (code ?? 1);
  });
} catch {
  console.error("Refusing unsafe runtime or Alchemy state/log storage");
  process.exitCode = 1;
}
