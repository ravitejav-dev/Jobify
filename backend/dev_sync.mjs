#!/usr/bin/env node
// Auto-pull watcher for your personal laptop while changes are pushed from Jetski.
// Usage on personal laptop:
//   node backend/dev_sync.mjs            pull new commits from origin/main as they land
//   node backend/dev_sync.mjs --server   also run backend/server.py and restart it after any
//                                        pull that changes backend/ (the web app and its APIs)

import { execFileSync, spawn } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS || 5000);
const MANAGE_SERVER = process.argv.includes("--server");
const PYTHON = process.env.PYTHON || (process.platform === "win32" ? "python" : "python3");

function git(...args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", timeout: 30000 }).trim();
}

let server = null;
let shuttingDown = false;

function startServer() {
  const child = spawn(PYTHON, [path.join(ROOT, "backend", "server.py")], { cwd: ROOT, stdio: "inherit" });
  server = child;
  child.on("error", (err) => console.error(`⚠️ Could not start server.py with "${PYTHON}": ${err.message}`));
  child.on("exit", (code, signal) => {
    if (server === child) server = null;
    if (!shuttingDown && !child.jobifyRestarting) {
      console.warn(
        `⚠️ server.py stopped (${signal || `exit code ${code}`}). If another copy is already running on port 18765, ` +
          "stop it or run this watcher without --server."
      );
    }
  });
}

function stopServer() {
  const child = server;
  if (!child || child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  child.jobifyRestarting = true;
  return new Promise((resolve) => {
    const force = setTimeout(() => child.kill("SIGKILL"), 5000);
    child.once("exit", () => {
      clearTimeout(force);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

console.log(`🔄 Jobify Live Sync Watcher started in ${ROOT}`);
console.log(`   Polling origin/main every ${INTERVAL_MS / 1000}s. Whenever changes are pushed, this pulls them.`);
console.log(
  MANAGE_SERVER
    ? "   Running backend/server.py too; it restarts by itself when a pull changes backend/.\n"
    : "   Tip: add --server to also run backend/server.py and restart it after backend updates.\n"
);
if (MANAGE_SERVER) startServer();

let warnedDirty = false;
let busy = false;

async function tick() {
  if (busy || shuttingDown) return;
  busy = true;
  try {
    git("fetch", "origin", "main", "--quiet");
    const localSha = git("rev-parse", "HEAD");
    const remoteSha = git("rev-parse", "origin/main");
    // Only act when origin/main has commits we lack (not when we are merely ahead).
    const behind = Number(git("rev-list", "--count", `${localSha}..${remoteSha}`));
    if (behind > 0) {
      // Never stash/rebase over local edits: that can leave conflict markers in the live extension.
      if (git("status", "--porcelain", "--untracked-files=no")) {
        if (!warnedDirty) console.warn(`⚠️ ${behind} new commit(s) on origin/main, but you have uncommitted changes. Commit or discard them, then the watcher will pull.`);
        warnedDirty = true;
        return;
      }
      warnedDirty = false;
      const summary = git("log", "--oneline", `${localSha}..${remoteSha}`);
      const changed = git("diff", "--name-only", localSha, remoteSha).split("\n").filter(Boolean);
      git("merge", "--ff-only", "origin/main");
      const now = new Date().toLocaleTimeString();
      process.stdout.write("\x07");
      console.log(`\n[${now}] ✅ Synced new commit(s) from GitHub:\n${summary}`);

      const backendChanged = changed.some((f) => f.startsWith("backend/"));
      const extensionChanged = changed.some((f) => f.startsWith("extension/"));
      if (backendChanged && MANAGE_SERVER) {
        await stopServer();
        if (!shuttingDown) startServer();
        console.log("🔁 Restarted server.py. Refresh the web app tab to load the new version.");
      } else if (backendChanged) {
        console.log("👉 Backend changed: restart python3 backend/server.py (or use --server), then refresh the web app tab.");
      }
      if (extensionChanged) {
        console.log("👉 Extension changed: click [↻] in the Jobify popup or drawer to load it.");
      }
      if (changed.includes("backend/dev_sync.mjs")) {
        console.log("👉 This watcher was updated too: press Ctrl+C and start it again to use the new version.");
      }
      console.log("");
    }
  } catch (err) {
    console.error(`⚠️ Sync check skipped: ${err.message?.split("\n")[0]}`);
  } finally {
    busy = false;
  }
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await stopServer();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);

setInterval(tick, INTERVAL_MS);
tick();
