#!/usr/bin/env node
// Runs every check that decides whether the site is ready to ship, then prints
// one line per check and a summary.
//
// Usage: node scripts/check.mjs [--skip-build]
//   --skip-build  check an existing dist/ instead of building (CI builds first)
//
// Exit codes: 0 all checks passed, 1 a check failed, 3 the environment blocked
// the build (the GitHub API was unreachable, rate-limited or refused the token), which says
// nothing about the site itself.
//
// The build reads the latest ramus release from the GitHub API. Without a
// GITHUB_TOKEN in the environment it is unauthenticated (60 requests an hour).
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const skipBuild = process.argv.includes("--skip-build");
const win = process.platform === "win32";

// Each platform card should get a direct download from the latest release.
// iOS is left out: it ships through the SideStore source, and a release
// without an .ipa is normal.
const EXPECTED_DOWNLOADS = [
  ["macOS disk image", /\.dmg$/],
  ["Windows installer", /-setup\.exe$/],
  ["Linux AppImage", /\.AppImage$/],
  ["Android apk", /\.apk$/],
];

const results = [];
const record = (name, failures, note = "") => results.push({ name, failures, note });

function run(cmd, args, opts = {}) {
  // pnpm is a .cmd shim on Windows, which Node only spawns through a shell.
  // The arguments here are fixed strings, so the shell sees nothing untrusted.
  const res = spawnSync(cmd, args, {
    cwd: root,
    encoding: "utf8",
    shell: win && cmd === "pnpm",
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, NO_COLOR: "1", FORCE_COLOR: "0" },
    ...opts,
  });
  return { code: res.status ?? 1, out: `${res.stdout ?? ""}${res.stderr ?? ""}`, error: res.error };
}

// Last n lines, without terminal colour codes (astro check colours its output).
const tail = (text, n = 40) =>
  text.replace(/\x1b\[[0-9;]*m/g, "").trimEnd().split("\n").slice(-n).join("\n");

function walk(dir, keep) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(p, keep));
    else if (keep(p)) out.push(p);
  }
  return out;
}

// 1. Dependencies, so the script works from a fresh clone.
if (!existsSync(join(root, "node_modules", ".modules.yaml"))) {
  const res = run("pnpm", ["install", "--frozen-lockfile"]);
  if (res.code !== 0) {
    console.log(tail(res.out));
    console.log("FAIL install: pnpm install --frozen-lockfile failed");
    process.exit(1);
  }
}

// 2. Types and Astro diagnostics.
{
  const res = run("pnpm", ["exec", "astro", "check"]);
  record("astro check", res.code === 0 ? [] : [tail(res.out)]);
}

// 3. Production build. lightningcss only runs here, so CSS traps show up
// in dist/ and not in the dev server.
if (!skipBuild) {
  const res = run("pnpm", ["exec", "astro", "build"]);
  if (res.code !== 0) {
    const blocked =
      /\[release\] GitHub API returned (401|403|429|5\d\d)/.test(res.out) ||
      /fetch failed|ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN/.test(res.out);
    console.log(tail(res.out));
    if (blocked) {
      console.log("BLOCKED build: the GitHub API was unreachable, rate-limited or refused GITHUB_TOKEN; this is not a site failure");
      process.exit(3);
    }
    console.log("FAIL build: astro build failed");
    process.exit(1);
  }
  record("astro build", []);
}

if (!existsSync(join(dist, "index.html"))) {
  console.log("FAIL dist: dist/index.html is missing; run without --skip-build");
  process.exit(1);
}

const pages = walk(dist, (p) => p.endsWith(".html"));
const html = new Map(pages.map((p) => [p, readFileSync(p, "utf8")]));

// 4. Every root-relative href, src, srcset and poster in the built pages
// resolves to a file in dist/, and every same-page #fragment names an id.
{
  const failures = [];
  const attr = /\s(?:href|src|poster|srcset)=("([^"]*)"|'([^']*)')/g;
  const resolves = (urlPath) => {
    const clean = decodeURIComponent(urlPath.split(/[?#]/)[0]);
    const p = join(dist, clean);
    if (clean.endsWith("/")) return existsSync(join(p, "index.html"));
    if (existsSync(p) && statSync(p).isFile()) return true;
    return !extname(clean) && existsSync(join(p, "index.html"));
  };
  for (const [file, text] of html) {
    const ids = new Set([...text.matchAll(/\sid=("([^"]*)"|'([^']*)')/g)].map((m) => m[2] ?? m[3]));
    const page = relative(dist, file);
    for (const m of text.matchAll(attr)) {
      const value = m[2] ?? m[3];
      const isSrcset = m[0].trimStart().startsWith("srcset");
      const urls = isSrcset ? value.split(",").map((s) => s.trim().split(/\s+/)[0]) : [value];
      for (const url of urls) {
        if (url.startsWith("#") && url.length > 1) {
          if (!ids.has(decodeURIComponent(url.slice(1)))) failures.push(`${page}: no element with id ${url}`);
        } else if (url.startsWith("/") && !url.startsWith("//")) {
          if (!resolves(url)) failures.push(`${page}: ${url} is not in dist/`);
        }
      }
    }
  }
  record("internal links and assets", [...new Set(failures)]);
}

// 5. The download section carries a direct link for each expected platform.
{
  const index = html.get(join(dist, "index.html"));
  const links = [...index.matchAll(/href="([^"]*\/releases\/download\/[^"]*)"/g)].map((m) => m[1]);
  const failures = EXPECTED_DOWNLOADS.filter(([, re]) => !links.some((l) => re.test(l))).map(
    ([label]) => `no ${label} link: the latest release has no matching asset, or a rule in src/lib/release.ts no longer matches its name`,
  );
  record("release downloads", failures);
}

// 6. lightningcss must not fold animation-timeline into the animation
// shorthand: Chrome drops the whole declaration. It happens when
// vite.build.cssTarget in astro.config.mjs is missing or too new.
{
  const failures = [];
  for (const file of walk(join(dist, "_astro"), (p) => p.endsWith(".css"))) {
    const css = readFileSync(file, "utf8");
    for (const m of css.matchAll(/(?:^|[;{\s])animation:([^;}]*)/g)) {
      if (/\b(view|scroll)\(/.test(m[1])) {
        failures.push(`${relative(root, file)}: animation shorthand carries a timeline: "animation:${m[1].slice(0, 80)}"`);
      }
    }
  }
  record("built CSS", failures);
}

// 7. Every raster in src/assets and public carries an origin note. Needs the
// impeccable launcher; skipped where it is not installed (CI).
{
  const launcher = findImpeccable();
  if (!launcher) {
    record("origin notes", [], "skipped: impeccable launcher not found (set IMPECCABLE_BIN)");
  } else {
    const res = run(launcher, ["embed-prompt", "--scan", "src/assets", "public"], { shell: win && launcher.endsWith(".cmd") });
    const missing = Number(/(\d+) missing/.exec(res.out)?.[1] ?? NaN);
    record("origin notes", res.code === 0 && missing === 0 ? [] : [tail(res.out, 30)]);
  }
}

// 8. src/data/genres.json matches the tree bundled with ramus, when a ramus
// checkout sits beside this one (or RAMUS_OPEN_JSON points at open.json).
{
  const source = process.env.RAMUS_OPEN_JSON ?? join(root, "..", "ramus", "ramus-tauri", "data", "open.json");
  if (!existsSync(source)) {
    record("genres in sync", [], "skipped: no ramus open.json found (set RAMUS_OPEN_JSON)");
  } else {
    const res = run(process.execPath, [join(root, "scripts", "sync-genres.mjs"), source, "--check"]);
    record("genres in sync", res.code === 0 ? [] : [res.out.trim()]);
  }
}

function findImpeccable() {
  if (process.env.IMPECCABLE_BIN && existsSync(process.env.IMPECCABLE_BIN)) return process.env.IMPECCABLE_BIN;
  const onPath = spawnSync(win ? "where" : "which", ["impeccable"], { encoding: "utf8" });
  if (onPath.status === 0) return onPath.stdout.split(/\r?\n/)[0].trim();
  const cache = join(homedir(), ".claude", "plugins", "cache", "impeccable", "impeccable");
  if (!existsSync(cache)) return null;
  const versions = readdirSync(cache).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  for (const v of versions.reverse()) {
    const p = join(cache, v, "skills", "impeccable", "scripts", win ? "impeccable.cmd" : "impeccable");
    if (existsSync(p)) return p;
  }
  return null;
}

// Report.
let failed = 0;
for (const { name, failures, note } of results) {
  if (failures.length === 0) {
    console.log(`ok   ${name}${note ? ` (${note})` : ""}`);
  } else {
    failed++;
    console.log(`FAIL ${name}`);
    for (const f of failures.slice(0, 20)) console.log(`     ${f.replace(/\n/g, "\n     ")}`);
    if (failures.length > 20) console.log(`     ... and ${failures.length - 20} more`);
  }
}
console.log(failed === 0 ? "All checks passed" : `Checks failed: ${failed}`);
process.exit(failed === 0 ? 0 : 1);
