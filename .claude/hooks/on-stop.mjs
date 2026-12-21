#!/usr/bin/env node
// Stop hook: runs scripts/check.mjs before Claude finishes a turn that changed
// the site, and sends Claude back with the failures if it is red.
//
// - Skips when no site file (src/, public/, scripts/, config, lockfile) has an
//   uncommitted change, or when the changed files are exactly as they were at
//   the last green run, so a chat-only turn costs nothing.
// - Gives up after three tries in a row in one session, so it cannot loop.
// - Keeps its stamp and try counters in <git dir>/site-stop-check/; with no
//   git directory it does nothing.
// - Exit 0 lets Claude stop; exit 2 sends Claude back with stderr. A build
//   blocked by the GitHub API is reported to the user and does not block.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = process.env.CLAUDE_PROJECT_DIR || resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const MAX_TRIES = 3;
const RELEVANT = /^(src\/|public\/|scripts\/|astro\.config\.mjs$|package\.json$|pnpm-lock\.yaml$|tsconfig\.json$)/;

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8") || "{}");
} catch {
  // No or malformed input: treat it as a fresh, unnamed session.
}

const git = (args) => spawnSync("git", args, { cwd: root, encoding: "utf8" });

// State lives in the repo's own git directory, which only this checkout uses.
// Without one there is nowhere safe to keep it, so the hook does nothing.
const gitDir = git(["rev-parse", "--absolute-git-dir"]);
if (gitDir.status !== 0 || !gitDir.stdout.trim()) process.exit(0);
const stateDir = join(gitDir.stdout.trim(), "site-stop-check");
try {
  mkdirSync(stateDir, { recursive: true });
} catch {
  process.exit(0);
}
const stampFile = join(stateDir, "green.txt");
const session = String(input.session_id || "unknown").replace(/[^\w-]/g, "").slice(0, 64) || "unknown";
const triesFile = join(stateDir, `tries-${session}.txt`);

// Write by creating a fresh temp file in the same folder ("wx" refuses to
// open anything already there, a symlink included) and renaming it over the
// target, so a reader never sees a half-written file.
function writeAtomic(file, text) {
  const temp = join(stateDir, `.${process.pid}-${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temp, text, { flag: "wx" });
    renameSync(temp, file);
  } catch {
    rmSync(temp, { force: true });
  }
}

// Fingerprint the uncommitted state of the site files: HEAD plus each changed
// path with a hash of its content (or "deleted").
const status = git(["status", "--porcelain=v1", "-z", "--untracked-files=all"]);
if (status.status !== 0) process.exit(0);
// Each entry is "XY path"; a rename or copy is followed by an extra entry
// holding the old path, with no status prefix.
const entries = status.stdout.split("\0").filter(Boolean);
const paths = [];
for (let i = 0; i < entries.length; i++) {
  paths.push(entries[i].slice(3));
  if (/^[RC]/.test(entries[i])) paths.push(entries[++i]);
}
const changed = [...new Set(paths)].filter((p) => RELEVANT.test(p)).sort();
if (changed.length === 0) process.exit(0);

const hash = createHash("sha256").update(git(["rev-parse", "HEAD"]).stdout.trim());
for (const p of changed) {
  const abs = join(root, p);
  hash.update(`\0${p}\0`);
  hash.update(existsSync(abs) && statSync(abs).isFile() ? readFileSync(abs) : "deleted");
}
const fingerprint = hash.digest("hex");
if (existsSync(stampFile) && readFileSync(stampFile, "utf8") === fingerprint) {
  // Back at a known-green state: a later failure starts a fresh count.
  if (existsSync(triesFile)) rmSync(triesFile, { force: true });
  process.exit(0);
}

const tries = existsSync(triesFile) ? Number(readFileSync(triesFile, "utf8")) || 0 : 0;
if (input.stop_hook_active && tries >= MAX_TRIES) {
  writeAtomic(triesFile, "0");
  console.log(JSON.stringify({ systemMessage: `Site checks still failing after ${MAX_TRIES} tries; run node scripts/check.mjs to see them.` }));
  process.exit(0);
}

const res = spawnSync(process.execPath, [join(root, "scripts", "check.mjs")], {
  cwd: root,
  encoding: "utf8",
  maxBuffer: 64 * 1024 * 1024,
});
const out = `${res.stdout ?? ""}${res.stderr ?? ""}`.trimEnd();

if (res.status === 0) {
  writeAtomic(stampFile, fingerprint);
  writeAtomic(triesFile, "0");
  process.exit(0);
}

if (res.status === 3) {
  const reason = out.split("\n").filter((l) => l.startsWith("BLOCKED")).pop() ?? "build blocked by the environment";
  console.log(JSON.stringify({ systemMessage: `Site checks not run: ${reason}` }));
  process.exit(0);
}

writeAtomic(triesFile, String(tries + 1));
process.stderr.write(
  `${out.split("\n").slice(-80).join("\n")}\n\n` +
    "node scripts/check.mjs failed. Fix the failures above before finishing. " +
    "If a check is wrong or you can't reach something, don't work around it; say what's blocking you.\n",
);
console.log("Checks failed");
process.exit(2);
