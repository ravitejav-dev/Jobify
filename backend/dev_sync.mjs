#!/usr/bin/env node
// Lightweight auto-pull watcher for your personal laptop while iterating in Jetski.
// Usage on personal laptop: node backend/dev_sync.mjs

import { execFileSync } from "node:child_process";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..");
const INTERVAL_MS = Number(process.env.SYNC_INTERVAL_MS || 5000);

function git(...args) {
  return execFileSync("git", args, { cwd: ROOT, encoding: "utf8", timeout: 30000 }).trim();
}

console.log(`🔄 Jobify Live Sync Watcher started in ${ROOT}`);
console.log(`   Polling origin/main every ${INTERVAL_MS / 1000}s — whenever changes are pushed, this auto-pulls them.`);
console.log(`   After an update lands, click the [↻] button inside Jobify Popup or Copilot Drawer!\n`);

let warnedDirty = false;

async function tick() {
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
      git("merge", "--ff-only", "origin/main");
      const now = new Date().toLocaleTimeString();
      process.stdout.write("\x07");
      console.log(`\n[${now}] ✅ Synced new commit(s) from GitHub:\n${summary}`);
      console.log(`👉 Click [↻] in Jobify Popup or Copilot Drawer to hot-reload immediately.\n`);
    }
  } catch (err) {
    console.error(`⚠️ Sync check skipped: ${err.message?.split("\n")[0]}`);
  }
}

setInterval(tick, INTERVAL_MS);
tick();
