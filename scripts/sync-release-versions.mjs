import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PUBLIC_PACKAGES = [
  "@kaspa-x402/core",
  "@kaspa-x402/covenant",
  "@kaspa-x402/client",
  "@kaspa-x402/server",
];
const PUBLIC_PACKAGE_SET = new Set(PUBLIC_PACKAGES);
const DEPENDENCY_FIELDS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

const skipLockfiles = process.argv.includes("--no-lockfiles");

const publicManifestPaths = [
  "protocol/packages/core/package.json",
  "protocol/packages/covenant/package.json",
  "protocol/packages/client/package.json",
  "protocol/packages/server/package.json",
];

const publicVersions = new Set();
for (const relPath of publicManifestPaths) {
  const pkg = readJson(path.join(root, relPath));
  if (!PUBLIC_PACKAGE_SET.has(pkg.name)) {
    throw new Error(`unexpected public package at ${relPath}: ${pkg.name}`);
  }
  if (typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?$/.test(pkg.version)) {
    throw new Error(`invalid version in ${relPath}: ${pkg.version}`);
  }
  publicVersions.add(pkg.version);
}

if (publicVersions.size !== 1) {
  throw new Error(
    `public SDK packages must share one version, found: ${[...publicVersions].join(", ")}`,
  );
}

const [sdkVersion] = publicVersions;

const workspaceManifestPaths = [
  ...fs
    .readdirSync(path.join(root, "protocol/packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => path.join("protocol/packages", entry.name, "package.json"))
    .sort(),
  "packages/demo-gateway/package.json",
  "site/package.json",
];

const updatedFiles = [];

for (const relPath of workspaceManifestPaths) {
  const fullPath = path.join(root, relPath);
  const pkg = readJson(fullPath);
  let changed = false;

  for (const field of DEPENDENCY_FIELDS) {
    const deps = pkg[field];
    if (!deps || typeof deps !== "object") continue;
    for (const depName of Object.keys(deps)) {
      if (PUBLIC_PACKAGE_SET.has(depName) && deps[depName] !== sdkVersion) {
        deps[depName] = sdkVersion;
        changed = true;
      }
    }
  }

  if (changed) {
    fs.writeFileSync(fullPath, `${JSON.stringify(pkg, null, 2)}\n`);
    updatedFiles.push(relPath);
  }
}

const wranglerPath = "packages/demo-gateway/wrangler.jsonc";
const wranglerFullPath = path.join(root, wranglerPath);
const wranglerBefore = fs.readFileSync(wranglerFullPath, "utf8");
const wranglerPattern = /("KASPA_X402_RELEASE_VERSION"\s*:\s*")([^"]+)(")/;
if (!wranglerPattern.test(wranglerBefore)) {
  throw new Error(`missing KASPA_X402_RELEASE_VERSION in ${wranglerPath}`);
}
const wranglerAfter = wranglerBefore.replace(wranglerPattern, `$1${sdkVersion}$3`);
if (wranglerAfter !== wranglerBefore) {
  fs.writeFileSync(wranglerFullPath, wranglerAfter);
  updatedFiles.push(wranglerPath);
}

for (const relPath of publicManifestPaths) {
  const changelogRelPath = path.join(path.dirname(relPath), "CHANGELOG.md");
  const changelogFullPath = path.join(root, changelogRelPath);
  if (!fs.existsSync(changelogFullPath)) continue;
  const before = fs.readFileSync(changelogFullPath, "utf8");
  const after = before.replace(/[ \t]+$/gm, "");
  if (after !== before) {
    fs.writeFileSync(changelogFullPath, after);
    updatedFiles.push(changelogRelPath);
  }
}

if (!skipLockfiles) {
  for (const dir of [root, path.join(root, "protocol")]) {
    runNpm(
      ["install", "--package-lock-only", "--ignore-scripts", "--no-audit", "--no-fund"],
      dir,
    );
  }
}

console.log(
  JSON.stringify(
    {
      sdkVersion,
      updatedFiles,
      lockfilesRefreshed: !skipLockfiles,
    },
    null,
    2,
  ),
);

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function runNpm(args, cwd) {
  const result = spawnSync("npm", args, {
    cwd,
    stdio: "inherit",
    shell: process.platform === "win32",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `npm ${args.join(" ")} failed in ${path.relative(root, cwd) || "."} (${result.status ?? result.signal})`,
    );
  }
}
