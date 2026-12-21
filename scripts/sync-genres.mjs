// Regenerates src/data/genres.json from the genre tree bundled with ramus.
// Usage: node scripts/sync-genres.mjs <path to ramus-tauri/data/open.json> [--check]
//   --check  compare instead of writing; exit 1 if the file is out of date
//
// The tree ships with the app (derived from the beets project's
// genres-tree.yaml, MIT, (c) Adrian Sampson). The site keeps only what the
// explorer needs: names, alternative names and nesting.
import { readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const check = args.includes("--check");
const source = args.find((a) => a !== "--check");
if (!source) {
  console.error("usage: node scripts/sync-genres.mjs <path/to/open.json> [--check]");
  process.exit(1);
}

const { genres } = JSON.parse(readFileSync(source, "utf8"));

const trim = (node) => {
  const out = { n: node.name };
  const aka = (node.aka ?? []).filter(
    (a) => a.toLowerCase() !== `${node.name.toLowerCase()} music`,
  );
  if (aka.length) out.a = aka;
  const children = (node.children ?? []).map(trim);
  if (children.length) out.c = children;
  return out;
};

const tree = genres.map(trim);
const target = new URL("../src/data/genres.json", import.meta.url);
const json = JSON.stringify(tree);

if (check) {
  if (readFileSync(target, "utf8") !== json) {
    console.error(`src/data/genres.json is out of date with ${source}; run node scripts/sync-genres.mjs ${source}`);
    process.exit(1);
  }
  console.log("src/data/genres.json is in sync");
  process.exit(0);
}

writeFileSync(target, json);

let count = 0;
const names = new Set();
const walk = (nodes) => nodes.forEach((g) => { count++; names.add(g.n.toLowerCase()); if (g.c) walk(g.c); });
walk(tree);
console.log(`wrote ${count} nodes (${names.size} unique genres) to src/data/genres.json`);
