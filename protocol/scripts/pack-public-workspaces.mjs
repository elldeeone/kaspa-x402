import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { normalizeNpmPackOutput } from "./npm-pack-output.mjs";
import {
  PUBLIC_PACKAGES,
  PUBLIC_PACKAGE_DIRECTORIES,
  validatePackageRepository,
} from "./sdk-release-artifacts.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
for (const [name, directory] of Object.entries(PUBLIC_PACKAGE_DIRECTORIES)) {
  const manifestPath = path.join(root, directory.slice("protocol/".length), "package.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  if (manifest.name !== name) {
    throw new Error(`unexpected package manifest at ${manifestPath}`);
  }
  validatePackageRepository(manifest);
}

const args = [
  "pack",
  "--dry-run",
  "--json",
  ...PUBLIC_PACKAGES.flatMap((name) => ["--workspace", name]),
];
const result = spawnSync("npm", args, {
  cwd: root,
  encoding: "utf8",
});

if (result.status !== 0) {
  process.stderr.write(result.stderr);
  process.stderr.write(result.stdout);
  process.exit(result.status ?? 1);
}

let output;
try {
  output = JSON.parse(result.stdout);
} catch (error) {
  process.stderr.write(result.stdout);
  throw new Error(
    `npm pack did not emit JSON: ${error instanceof Error ? error.message : String(error)}`,
  );
}

const packed = normalizeNpmPackOutput(output);
const names = packed.map((entry) => entry?.name).sort();
const expected = [...PUBLIC_PACKAGES].sort();
if (JSON.stringify(names) !== JSON.stringify(expected)) {
  throw new Error(
    `unexpected packed workspaces: expected ${expected.join(", ")}, got ${names.join(", ")}`,
  );
}

console.log(JSON.stringify(packed, null, 2));
