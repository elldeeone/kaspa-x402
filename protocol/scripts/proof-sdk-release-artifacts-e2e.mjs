#!/usr/bin/env node
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { normalizeNpmPackOutput } from "./npm-pack-output.mjs";
import {
  EXPECTED_REPOSITORY_URL,
  PUBLIC_PACKAGE_DIRECTORIES,
  normalizeRepositoryUrl,
  validatePackageRepository,
} from "./sdk-release-artifacts.mjs";
import {
  DEFAULT_VERIFY_TIMEOUT_MS,
  GITHUB_OIDC_ENV_ALLOWLIST,
  resolvePublishAuthMode,
  preparePublishEnvironment,
  shouldEnableProvenance,
  buildPublishArgs,
} from "./publish-sdk-release.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
assert.equal(args.length, 2, "usage: proof-sdk-release-artifacts-e2e.mjs --out <report.json>");
assert.equal(args[0], "--out");
const output = path.resolve(args[1]);
fs.mkdirSync(path.dirname(output), { recursive: true });
const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "release-proof-"));
const records = [];
let releaseFixture;
const uploads = [];
const distTagUpdates = [];
const oidcTokenRequests = [];
const oidcTokenExchanges = [];
const mockOidcJwt = [
  Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT" })).toString("base64url"),
  Buffer.from(JSON.stringify({ sub: "repo:elldeeone/kaspa-x402:environment:npm-release", repository_visibility: "private" })).toString("base64url"),
  "local-proof-signature",
].join(".");
const published = new Map();
const postPublishMetadata404s = new Map();
const postPublishTarball404s = new Map();
const hideMetadataUntilConflict = new Map();
const remainingMetadata404s = new Map();
const remainingTarball404s = new Map();
let injected404s = 0;
let conflict403s = 0;
let registryFault;
let expectedUploadAuth;
function shouldInjectMetadata404(key) {
  if (hideMetadataUntilConflict.has(key)) { injected404s += 1; return true; }
  return consumeInjected404(remainingMetadata404s, key);
}
function consumeInjected404(map, key) {
  const remaining = map.get(key) ?? 0;
  if (remaining <= 0) return false;
  map.set(key, remaining - 1);
  injected404s += 1;
  return true;
}
const server = http.createServer((request, response) => {
  const reqUrl = new URL(request.url, "http://127.0.0.1");
  const name = decodeURIComponent(request.url.slice(1));
  if (request.method === "GET" && reqUrl.pathname === "/_oidc/token") {
    if (request.headers.authorization !== "Bearer LOCAL_OIDC_REQUEST_TOKEN") {
      response.writeHead(401, { "content-type": "application/json" });
      response.end('{"error":"unauthorized_oidc_request"}');
      return;
    }
    oidcTokenRequests.push({ audience: reqUrl.searchParams.get("audience") });
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ value: mockOidcJwt }));
    return;
  }
  if (request.method === "POST") {
    const exchangeMatch = /^\/-\/npm\/v1\/oidc\/token\/exchange\/package\/(.+)$/.exec(reqUrl.pathname);
    if (exchangeMatch) {
      request.resume();
      if (request.headers.authorization !== `Bearer ${mockOidcJwt}`) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end('{"error":"invalid_oidc_jwt"}');
        return;
      }
      oidcTokenExchanges.push({ packageName: decodeURIComponent(exchangeMatch[1]) });
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ token: "LOCAL_OIDC_EXCHANGED_TOKEN" }));
      return;
    }
  }
  if (request.method === "PUT") {
    let body = ""; request.on("data", b => { body += b; });
    request.on("end", () => {
      if (expectedUploadAuth && request.headers.authorization !== expectedUploadAuth) {
        response.writeHead(401, { "content-type": "application/json" });
        response.end('{"error":"unauthorized_upload"}');
        return;
      }
      const distTagPut = /^\/-\/package\/([^/]+)\/dist-tags\/([^/]+)$/.exec(request.url);
      if (distTagPut) {
        const pkgName = decodeURIComponent(distTagPut[1]), tagName = decodeURIComponent(distTagPut[2]);
        const entry = published.get(pkgName);
        if (!entry) { response.writeHead(404, { "content-type": "application/json" }); response.end('{"error":"not_found"}'); return; }
        const version = JSON.parse(body);
        entry.doc["dist-tags"] = { ...(entry.doc["dist-tags"] ?? {}), [tagName]: version };
        distTagUpdates.push({ name: pkgName, tag: tagName, version });
        response.writeHead(200, { "content-type": "application/json" }); response.end('{"ok":true}');
        return;
      }
      const doc = JSON.parse(body), attachment = Object.values(doc._attachments)[0];
      const existing = published.get(doc.name);
      const duplicateVersion = Object.keys(doc.versions ?? {}).find(v => Object.hasOwn(existing?.doc?.versions ?? {}, v));
      if (duplicateVersion) {
        conflict403s += 1;
        if (hideMetadataUntilConflict.has(doc.name)) {
          const postConflict404s = hideMetadataUntilConflict.get(doc.name);
          hideMetadataUntilConflict.delete(doc.name);
          if (postConflict404s > 0) remainingMetadata404s.set(doc.name, postConflict404s);
        }
        response.writeHead(403, { "content-type": "application/json" });
        response.end(JSON.stringify({ error: `You cannot publish over the previously published versions: ${duplicateVersion}.` }));
        return;
      }
      const bytes = Buffer.from(attachment.data, "base64");
      published.set(doc.name, { doc, bytes }); uploads.push({ name: doc.name, sha256: crypto.createHash("sha256").update(bytes).digest("hex") });
      if (postPublishMetadata404s.has(doc.name)) remainingMetadata404s.set(doc.name, postPublishMetadata404s.get(doc.name));
      if (postPublishTarball404s.has(doc.name)) remainingTarball404s.set(doc.name, postPublishTarball404s.get(doc.name));
      response.writeHead(201, { "content-type": "application/json" }); response.end('{"ok":true}');
    }); return;
  }
  if (request.method === "GET") {
    const distTagGet = /^\/-\/package\/([^/]+)\/dist-tags$/.exec(request.url);
    if (distTagGet) {
      const entry = published.get(decodeURIComponent(distTagGet[1]));
      if (entry) { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(entry.doc["dist-tags"] ?? {})); return; }
    }
    const versionGet = /^\/(@[^/]+\/[^/]+)\/([^/]+)$/.exec(request.url);
    if (versionGet) {
      const pkgName = decodeURIComponent(versionGet[1]), version = decodeURIComponent(versionGet[2]);
      const entry = published.get(pkgName);
      if (entry && Object.hasOwn(entry.doc.versions ?? {}, version)) {
        if (shouldInjectMetadata404(pkgName)) {
          response.writeHead(404, { "content-type": "application/json" }); response.end('{"error":"not_found"}'); return;
        }
        const versionDoc = structuredClone(entry.doc.versions[version]);
        if (registryFault === "metadata") versionDoc.dist.integrity = "sha512-WRONG";
        response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(versionDoc)); return;
      }
    }
    const entry = published.get(name);
    if (entry) {
      if (shouldInjectMetadata404(name)) {
        response.writeHead(404, { "content-type": "application/json" }); response.end('{"error":"not_found"}'); return;
      }
      const doc = structuredClone(entry.doc);
      if (registryFault === "metadata") for (const pkg of Object.values(doc.versions)) pkg.dist.integrity = "sha512-WRONG";
      response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(doc)); return;
    }
    for (const value of published.values()) for (const pkg of Object.values(value.doc.versions)) {
      if (new URL(pkg.dist.tarball).pathname === request.url) {
        if (consumeInjected404(remainingTarball404s, value.doc.name)) {
          response.writeHead(404, { "content-type": "application/json" }); response.end('{"error":"not_found"}'); return;
        }
        response.writeHead(200, { "content-type": "application/octet-stream" }); response.end(registryFault === "bytes" ? Buffer.from("SUBSTITUTED_REGISTRY_ARCHIVE") : value.bytes); return;
      }
    }
  }
  request.resume(); response.writeHead(404, { "content-type": "application/json" }); response.end('{"error":"not_found"}');
});
await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
const registry = `http://127.0.0.1:${server.address().port}/`;
const home = path.join(temporary, "home"); fs.mkdirSync(home);
const userconfig = path.join(home, "npmrc");
fs.writeFileSync(userconfig, `registry=${registry}\n//127.0.0.1:${server.address().port}/:_authToken=LOCAL_PROOF_ONLY\n`);
const env = { PATH: process.env.PATH, HOME: home, USERPROFILE: home,
  ...(process.env.SYSTEMROOT ? { SYSTEMROOT: process.env.SYSTEMROOT } : {}),
  NPM_CONFIG_USERCONFIG: userconfig, NPM_CONFIG_GLOBALCONFIG: path.join(home, "empty-npmrc"),
  NPM_CONFIG_CACHE: path.join(home, "cache"), NPM_CONFIG_AUDIT: "false", NPM_CONFIG_FUND: "false" };
fs.writeFileSync(env.NPM_CONFIG_GLOBALCONFIG, "");
function run(command, argv, cwd, extra = {}) {
  return new Promise(resolve => {
    const child = spawn(command, argv, { cwd, env: { ...env, ...extra }, shell: process.platform === "win32" && command === "npm" });
    let stdout = "", stderr = "";
    const timeout = setTimeout(() => child.kill(), 120000);
    child.stdout.on("data", b => { stdout += b; }); child.stderr.on("data", b => { stderr += b; });
    child.on("error", error => { clearTimeout(timeout); resolve({ code: null, stdout, stderr: error.message }); });
    child.on("close", code => { clearTimeout(timeout); resolve({ code, stdout, stderr }); });
  });
}
function fixture(name, pkg) {
  const protocol = path.join(temporary, name); const directory = path.join(protocol, "packages", pkg);
  fs.mkdirSync(path.join(protocol, "scripts"), { recursive: true });
  fs.cpSync(path.join(root, "packages", pkg), directory, { recursive: true, filter: f => !f.split(path.sep).includes("node_modules") });
  fs.copyFileSync(path.join(root, "scripts/assert-package-dist.mjs"), path.join(protocol, "scripts/assert-package-dist.mjs"));
  return directory;
}
async function check(name, callback) {
  try { records.push({ name, passed: true, evidence: await callback() }); }
  catch (error) { records.push({ name, passed: false, error: error.message }); }
}
function inspect(bundle, digest) {
  return run(process.execPath, [path.join(root, "scripts/inspect-sdk-release.mjs"), "--bundle", bundle,
    "--revision", releaseFixture.revision, "--manifest-sha256", digest], temporary);
}
try {
  await check("stale directory output cannot be published as reviewed SDK code", async () => {
    const directory = fixture("stale", "core");
    fs.writeFileSync(path.join(directory, "dist/index.js"), 'export const substituted = "STALE_DIST_PROOF";\n');
    const result = await run("npm", ["publish", "--dry-run", "--registry", registry], directory);
    assert.notEqual(result.code, 0, "directory publication accepted substituted dist");
    assert.match(result.stderr + result.stdout, /approved.*tarball|release.*artifact/i);
    return { rejected: true };
  });
  await check("missing server subpath export fails local package inspection", async () => {
    const directory = fixture("missing-export", "server");
    fs.rmSync(path.join(directory, "dist/hash-chain-grants.js"));
    const result = await run("npm", ["pack", "--dry-run", "--json"], directory);
    assert.notEqual(result.code, 0, "index-only check accepted a missing public export");
    return { rejected: true };
  });
  await check("legitimate local package inspection needs no Git history", async () => {
    const directory = fixture("control", "server");
    const result = await run("npm", ["pack", "--dry-run", "--json"], directory);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(normalizeNpmPackOutput(JSON.parse(result.stdout))[0].name, "@kaspa-x402/server");
    assert.equal(uploads.length, 0, "proof attempted a registry upload");
    return { localPackPassed: true, uploads: 0 };
  });
  await check("immutable SDK release preparation excludes substituted checkout output and credentials", async () => {
    const source = path.join(temporary, "source");
    fs.mkdirSync(source);
    fs.cpSync(root, path.join(source, "protocol"), { recursive: true,
      filter: f => !path.relative(root, f).split(path.sep).some(p => ["node_modules", "dist", ".git", ".npmrc", "coverage"].includes(p) || p.startsWith(".kaspa-x402-") || p.startsWith(".env")) });
    const manifestFile = path.join(source, "protocol/packages/core/package.json");
    const manifest = JSON.parse(fs.readFileSync(manifestFile));
    manifest.scripts["build:self"] = 'node -e "if(process.env.NODE_AUTH_TOKEN || process.env.NPM_TOKEN || process.env.NODE_OPTIONS)process.exit(91)" && ' + manifest.scripts["build:self"];
    manifest.scripts.prepublishOnly = `node -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(path.join(temporary, "lifecycle-ran"))}, 'executed')`)}`;
    fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
    for (const argv of [["init", "--quiet"], ["add", "."], ["-c", "user.name=SDK proof", "-c", "user.email=proof@example.invalid", "commit", "--quiet", "-m", "SDK release proof fixture"]]) {
      const r = await run("git", argv, source); assert.equal(r.code, 0, r.stderr);
    }
    const revision = (await run("git", ["rev-parse", "HEAD"], source)).stdout.trim();
    const hash = f => crypto.createHash("sha256").update(fs.readFileSync(path.join(source, "protocol", f))).digest("hex");
    // Controlled external compiler receipt: this proof tests binding, not SilverScript.
    const compiler = { ok: true, compilerReproduced: true, artifacts: [
      { templateId: "kaspa-x402-escrow-v5", check: true, fixtureSha256: hash("contracts/fixtures/kaspa-x402-escrow-v5.json"), generatedSha256: hash("packages/covenant/src/generated/escrow-v5-template.ts") },
      { templateId: "kaspa-x402-hash-chain-head-v2", check: true, fixtureSha256: hash("contracts/fixtures/kaspa-x402-hash-chain-head-v2.json"), generatedSha256: hash("packages/covenant/src/generated/hash-chain-head-v2.ts") },
    ], compilerProvenance: { compilerCommit: "3ed973335b59269293564805cc2c58a14595ec03", compilerTree: "1".repeat(40),
      sourceManifestSha256: "1".repeat(64), cargoManifestSha256: "2".repeat(64), cargoLockSha256: "3".repeat(64), compilerBinarySha256: "4".repeat(64),
      cargoVersion: "cargo 1.95.0 (controlled proof)", rustcVersion: "rustc 1.95.0 (controlled proof)",
      compilations: [["kaspa-x402-escrow-v5.sil", 9], ["kaspa-x402-hash-chain-head-v2.sil", 3]].flatMap(([f, count]) =>
        Array.from({ length: count }, () => ({ source: f, sourceSha256: hash(`contracts/${f}`), outputSha256: "5".repeat(64) }))) } };
    const compilerFile = path.join(source, "compiler-proof.json"); fs.writeFileSync(compilerFile, JSON.stringify(compiler));
    fs.mkdirSync(path.join(source, "protocol/packages/core/dist"));
    fs.writeFileSync(path.join(source, "protocol/packages/core/dist/index.js"), 'export const substituted = "STALE_DIST_PROOF";');
    fs.writeFileSync(path.join(source, "protocol/.npmrc"), "ignore-scripts=true\nregistry=http://127.0.0.1:1/\n");
    const bundle = path.join(temporary, "bundle");
    const r = await run(process.execPath, [path.join(root, "scripts/prepare-sdk-release.mjs"), "--revision", revision, "--out", bundle, "--compiler-proof", compilerFile], source,
      { NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY", NPM_TOKEN: "LOCAL_PROOF_ONLY", NODE_OPTIONS: "--no-warnings" });
    assert.equal(r.code, 0, r.stderr);
    const receipt = JSON.parse(fs.readFileSync(path.join(bundle, "manifest.json")));
    assert.equal(receipt.revision, revision);
    assert.equal(receipt.packages.length, 4);
    assert.equal(receipt.consumer.ok, true);
    assert.equal(receipt.consumer.networkProof.ok, true);
    assert.equal(receipt.consumer.networkProof.profiles.length, 8);
    for (const pkg of receipt.packages) assert.ok(!zlib.gunzipSync(fs.readFileSync(path.join(bundle, pkg.filename))).includes(Buffer.from("STALE_DIST_PROOF")));
    releaseFixture = { bundle, revision, tag: manifest.publishConfig.tag, manifestSha256: crypto.createHash("sha256").update(fs.readFileSync(path.join(bundle, "manifest.json"))).digest("hex") };
    return { revision, immutableBuild: true, packages: 4, installedConsumer: true,
      profiles: receipt.consumer.networkProof.profiles,
      archives: receipt.packages.map(p => ({ name: p.name, sha256: p.sha256, integrity: p.integrity })) };
  });
  await check("approved bundle inspection binds exact manifest, revision and four tarballs", async () => {
    const r = await inspect(releaseFixture.bundle, releaseFixture.manifestSha256);
    assert.equal(r.code, 0, r.stderr); return { inspected: true };
  });
  await check("publication requires the complete installed network/profile proof", async () => {
    const copy = path.join(temporary, "missing-profile-proof"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
    const m = JSON.parse(fs.readFileSync(path.join(copy, "manifest.json"))); delete m.consumer.networkProof;
    fs.writeFileSync(path.join(copy, "manifest.json"), JSON.stringify(m));
    const digest = crypto.createHash("sha256").update(fs.readFileSync(path.join(copy, "manifest.json"))).digest("hex");
    const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
      "--revision", releaseFixture.revision, "--manifest-sha256", digest, "--registry", registry, "--publish"], temporary,
      { NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY" });
    assert.notEqual(r.code, 0); assert.match(r.stderr, /installed SDK proof/); assert.equal(uploads.length, 0);
    return { uploads: 0, missingMatrixRejected: true };
  });
  await check("tarball substitution after inspection fails before publication", async () => {
    const copy = path.join(temporary, "substituted"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
    const m = JSON.parse(fs.readFileSync(path.join(copy, "manifest.json")));
    fs.appendFileSync(path.join(copy, m.packages[0].filename), "SUBSTITUTION");
    const r = await inspect(copy, releaseFixture.manifestSha256);
    assert.notEqual(r.code, 0); assert.match(r.stderr, /tarball SHA-256 mismatch/);
    return { rejectedBeforeUpload: true };
  });
  await check("modified approval receipt cannot authorize substituted provenance", async () => {
    const copy = path.join(temporary, "receipt-substitution"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
    fs.appendFileSync(path.join(copy, "manifest.json"), "\n");
    const r = await inspect(copy, releaseFixture.manifestSha256);
    assert.notEqual(r.code, 0); assert.match(r.stderr, /manifest digest mismatch/); return { rejected: true };
  });
  await check("a different source revision cannot reuse an approved bundle", async () => {
    const r = await run(process.execPath, [path.join(root, "scripts/inspect-sdk-release.mjs"), "--bundle", releaseFixture.bundle,
      "--revision", "0".repeat(40), "--manifest-sha256", releaseFixture.manifestSha256], temporary);
    assert.notEqual(r.code, 0); assert.match(r.stderr, /provenance.*mismatch/); return { rejected: true };
  });
  await check("a missing export in an actual archive is rejected even with updated digests", async () => {
    const directory = fixture("archive-missing-export", "server");
    fs.rmSync(path.join(directory, "dist/hash-chain-grants.js"));
    const copy = path.join(temporary, "bad-export-bundle"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
    const packed = await run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", copy], directory);
    assert.equal(packed.code, 0, packed.stderr);
    const m = JSON.parse(fs.readFileSync(path.join(copy, "manifest.json")));
    const pkg = m.packages.find(p => p.name === "@kaspa-x402/server"), bytes = fs.readFileSync(path.join(copy, pkg.filename));
    pkg.sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    pkg.integrity = "sha512-" + crypto.createHash("sha512").update(bytes).digest("base64");
    const manifestBytes = Buffer.from(JSON.stringify(m)); fs.writeFileSync(path.join(copy, "manifest.json"), manifestBytes);
    const r = await inspect(copy, crypto.createHash("sha256").update(manifestBytes).digest("hex"));
    assert.notEqual(r.code, 0); assert.match(r.stderr, /missing public export/); return { rejected: true };
  });
  await check("all public SDK package manifests declare valid provenance repository metadata", async () => {
    const verified = [];
    for (const [name, expectedDirectory] of Object.entries(PUBLIC_PACKAGE_DIRECTORIES)) {
      const manifest = JSON.parse(fs.readFileSync(path.join(root, expectedDirectory.slice("protocol/".length), "package.json"), "utf8"));
      assert.equal(manifest.name, name);
      const validated = validatePackageRepository(manifest);
      assert.equal(validated.normalizedUrl, EXPECTED_REPOSITORY_URL);
      assert.equal(validated.directory, expectedDirectory);
      verified.push({ name, url: validated.url, normalizedUrl: validated.normalizedUrl, directory: validated.directory });
    }
    assert.equal(normalizeRepositoryUrl("https://github.com/elldeeone/kaspa-x402.git"), EXPECTED_REPOSITORY_URL);
    assert.equal(normalizeRepositoryUrl("git+https://github.com/elldeeone/kaspa-x402.git"), EXPECTED_REPOSITORY_URL);
    assert.equal(normalizeRepositoryUrl("https://github.com/elldeeone/kaspa-x402"), EXPECTED_REPOSITORY_URL);
    for (const badUrl of [
      "",
      "git://github.com/elldeeone/kaspa-x402.git",
      "https://github.com/elldeeone/kaspa-x402.git?ref=main",
      "https://github.com/elldeeone/kaspa-x402/sub/..",
    ]) {
      assert.throws(() => normalizeRepositoryUrl(badUrl), /repository\.url/);
    }
    assert.throws(() => validatePackageRepository({ name: "@kaspa-x402/core" }), /repository object/);
    assert.throws(() => validatePackageRepository({
      name: "@kaspa-x402/core",
      repository: { type: "svn", url: "https://github.com/elldeeone/kaspa-x402.git", directory: "protocol/packages/core" },
    }), /repository\.type/);
    assert.throws(() => validatePackageRepository({
      name: "@kaspa-x402/core",
      repository: { type: "git", url: "https://github.com/Elldeeone/kaspa-x402.git", directory: "protocol/packages/core" },
    }), /repository\.url/);
    assert.throws(() => validatePackageRepository({
      name: "@kaspa-x402/core",
      repository: { type: "git", url: "https://github.com/elldeeone/kaspa-x402.git", directory: "packages/core" },
    }), /repository\.directory/);
    return { packages: verified };
  });
  await check("missing or mismatched repository metadata fails release preparation and archive inspection", async () => {
    const badSource = path.join(temporary, "missing-repo-source");
    fs.mkdirSync(badSource);
    fs.cpSync(root, path.join(badSource, "protocol"), {
      recursive: true,
      filter: f => !path.relative(root, f).split(path.sep).some(p => ["node_modules", "dist", ".git", ".npmrc", "coverage"].includes(p) || p.startsWith(".kaspa-x402-") || p.startsWith(".env")),
    });
    const coreManifestPath = path.join(badSource, "protocol/packages/core/package.json");
    const coreManifest = JSON.parse(fs.readFileSync(coreManifestPath, "utf8"));
    delete coreManifest.repository;
    fs.writeFileSync(coreManifestPath, JSON.stringify(coreManifest, null, 2) + "\n");
    for (const argv of [["init", "--quiet"], ["add", "."], ["-c", "user.name=SDK proof", "-c", "user.email=proof@example.invalid", "commit", "--quiet", "-m", "Missing repository fixture"]]) {
      const r = await run("git", argv, badSource);
      assert.equal(r.code, 0, r.stderr);
    }
    const badRevision = (await run("git", ["rev-parse", "HEAD"], badSource)).stdout.trim();
    const badOut = path.join(temporary, "missing-repo-bundle");
    const prepResult = await run(process.execPath, [path.join(root, "scripts/prepare-sdk-release.mjs"), "--revision", badRevision, "--out", badOut], badSource);
    assert.notEqual(prepResult.code, 0);
    assert.match(prepResult.stderr, /repository object/);
    assert.equal(fs.existsSync(badOut), false);

    const directory = fixture("archive-bad-repo", "server");
    const serverManifestPath = path.join(directory, "package.json");
    const serverManifest = JSON.parse(fs.readFileSync(serverManifestPath, "utf8"));
    serverManifest.repository = { ...serverManifest.repository, directory: "protocol/packages/client" };
    fs.writeFileSync(serverManifestPath, JSON.stringify(serverManifest, null, 2) + "\n");
    const copy = path.join(temporary, "bad-repo-bundle");
    fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
    const packed = await run("npm", ["pack", "--ignore-scripts", "--json", "--pack-destination", copy], directory);
    assert.equal(packed.code, 0, packed.stderr);
    const m = JSON.parse(fs.readFileSync(path.join(copy, "manifest.json")));
    const pkg = m.packages.find(p => p.name === "@kaspa-x402/server");
    const bytes = fs.readFileSync(path.join(copy, pkg.filename));
    pkg.sha256 = crypto.createHash("sha256").update(bytes).digest("hex");
    pkg.integrity = "sha512-" + crypto.createHash("sha512").update(bytes).digest("base64");
    const manifestBytes = Buffer.from(JSON.stringify(m));
    fs.writeFileSync(path.join(copy, "manifest.json"), manifestBytes);
    const inspectResult = await inspect(copy, crypto.createHash("sha256").update(manifestBytes).digest("hex"));
    assert.notEqual(inspectResult.code, 0);
    assert.match(inspectResult.stderr, /repository\.directory/);
    return { preparationRejected: true, archiveInspectionRejected: true };
  });
  let baselinePublished;
  await check("publisher uploads only the approved archives without lifecycle execution", async () => {
    const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", releaseFixture.bundle,
      "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
      "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, { NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY" });
    assert.equal(r.code, 0, r.stderr); assert.equal(uploads.length, 4);
    const manifest = JSON.parse(fs.readFileSync(path.join(releaseFixture.bundle, "manifest.json")));
    for (const upload of uploads) assert.equal(upload.sha256, manifest.packages.find(p => p.name === upload.name).sha256);
    assert.equal(fs.existsSync(path.join(temporary, "lifecycle-ran")), false);
    baselinePublished = new Map([...published].map(([k, v]) => [k, { doc: structuredClone(v.doc), bytes: Buffer.from(v.bytes) }]));
    return { approvedArchivesPublished: 4, loopbackOnly: true };
  });
  await check("transient registry 404 propagation lag after publish succeeds on retry", async () => {
    published.clear(); uploads.length = 0; distTagUpdates.length = 0;
    postPublishMetadata404s.clear(); postPublishTarball404s.clear(); remainingMetadata404s.clear(); remainingTarball404s.clear();
    injected404s = 0;
    postPublishMetadata404s.set("@kaspa-x402/core", 4);
    postPublishTarball404s.set("@kaspa-x402/core", 1);
    try {
      const copy = path.join(temporary, "transient-404"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
      fs.rmSync(path.join(copy, "publication.json"), { force: true });
      const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
        "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
        "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, {
        NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY",
        KASPA_X402_PUBLISH_VERIFY_TIMEOUT_MS: "5000",
        KASPA_X402_PUBLISH_VERIFY_RETRY_DELAY_MS: "20",
      });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(uploads.length, 4);
      assert.equal(injected404s, 5);
      const journal = JSON.parse(fs.readFileSync(path.join(copy, "publication.json"), "utf8"));
      assert.equal(journal.packages.length, 4);
      assert.ok(journal.packages.every(p => p.uploaded === true && p.verified === true));
      return { uploaded: 4, retried404s: injected404s };
    } finally {
      postPublishMetadata404s.clear(); postPublishTarball404s.clear(); remainingMetadata404s.clear(); remainingTarball404s.clear();
    }
  });
  await check("persistent registry 404 after publish fails closed when retry window expires", async () => {
    published.clear(); uploads.length = 0; distTagUpdates.length = 0;
    postPublishMetadata404s.clear(); postPublishTarball404s.clear(); remainingMetadata404s.clear(); remainingTarball404s.clear();
    injected404s = 0;
    postPublishMetadata404s.set("@kaspa-x402/core", 100);
    try {
      const copy = path.join(temporary, "persistent-404"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
      fs.rmSync(path.join(copy, "publication.json"), { force: true });
      const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
        "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
        "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, {
        NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY",
        KASPA_X402_PUBLISH_VERIFY_TIMEOUT_MS: "120",
        KASPA_X402_PUBLISH_VERIFY_RETRY_DELAY_MS: "20",
      });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /registry verification timed out/);
      assert.equal(uploads.length, 1, "publication continued after verification timeout");
      assert.ok(injected404s >= 4);
      return { timedOutClosed: true, stoppedAfterUpload: 1, retried404s: injected404s };
    } finally {
      postPublishMetadata404s.clear(); postPublishTarball404s.clear(); remainingMetadata404s.clear(); remainingTarball404s.clear();
    }
  });
  await check("idempotent resume skips identical already-published packages and publishes the remainder", async () => {
    published.clear(); uploads.length = 0; distTagUpdates.length = 0;
    const coreSeed = baselinePublished.get("@kaspa-x402/core");
    const covenantSeed = baselinePublished.get("@kaspa-x402/covenant");
    const expectedVersion = Object.keys(coreSeed.doc.versions)[0];
    published.set("@kaspa-x402/core", { doc: structuredClone(coreSeed.doc), bytes: Buffer.from(coreSeed.bytes) });
    const staleCovenantDoc = structuredClone(covenantSeed.doc);
    staleCovenantDoc["dist-tags"][releaseFixture.tag] = "0.0.0-stale";
    published.set("@kaspa-x402/covenant", { doc: staleCovenantDoc, bytes: Buffer.from(covenantSeed.bytes) });
    const copy = path.join(temporary, "idempotent-resume"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
    fs.rmSync(path.join(copy, "publication.json"), { force: true });
    const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
      "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
      "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, {
      NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY",
      KASPA_X402_PUBLISH_VERIFY_TIMEOUT_MS: "5000",
      KASPA_X402_PUBLISH_VERIFY_RETRY_DELAY_MS: "20",
    });
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(uploads.map(u => u.name), ["@kaspa-x402/client", "@kaspa-x402/server"]);
    assert.deepEqual(distTagUpdates, [{ name: "@kaspa-x402/covenant", tag: releaseFixture.tag, version: expectedVersion }]);
    const journal = JSON.parse(fs.readFileSync(path.join(copy, "publication.json"), "utf8"));
    const byName = Object.fromEntries(journal.packages.map(p => [p.name, p]));
    assert.equal(byName["@kaspa-x402/core"].alreadyPublished, true);
    assert.equal(byName["@kaspa-x402/core"].uploaded, false);
    assert.equal(byName["@kaspa-x402/core"].verified, true);
    assert.equal(byName["@kaspa-x402/core"].distTagUpdated, undefined);
    assert.equal(byName["@kaspa-x402/covenant"].alreadyPublished, true);
    assert.equal(byName["@kaspa-x402/covenant"].uploaded, false);
    assert.equal(byName["@kaspa-x402/covenant"].distTagUpdated, true);
    assert.equal(byName["@kaspa-x402/covenant"].verified, true);
    assert.equal(byName["@kaspa-x402/client"].uploaded, true);
    assert.equal(byName["@kaspa-x402/client"].verified, true);
    assert.equal(byName["@kaspa-x402/server"].uploaded, true);
    assert.equal(byName["@kaspa-x402/server"].verified, true);
    for (const pkgName of ["@kaspa-x402/core", "@kaspa-x402/covenant", "@kaspa-x402/client", "@kaspa-x402/server"]) {
      assert.equal(published.get(pkgName).doc["dist-tags"][releaseFixture.tag], expectedVersion);
    }
    return { resumedPackages: 2, uploadedRemaining: 2, distTagRepaired: "@kaspa-x402/covenant" };
  });
  await check("publish conflict after stale pre-publish 404 recovers via byte-verified resume", async () => {
    published.clear(); uploads.length = 0; distTagUpdates.length = 0;
    postPublishMetadata404s.clear(); postPublishTarball404s.clear(); hideMetadataUntilConflict.clear(); remainingMetadata404s.clear(); remainingTarball404s.clear();
    injected404s = 0; conflict403s = 0;
    try {
      const coreSeed = baselinePublished.get("@kaspa-x402/core");
      const expectedVersion = Object.keys(coreSeed.doc.versions)[0];
      const staleCoreDoc = structuredClone(coreSeed.doc);
      staleCoreDoc["dist-tags"][releaseFixture.tag] = "0.0.0-stale";
      published.set("@kaspa-x402/core", { doc: staleCoreDoc, bytes: Buffer.from(coreSeed.bytes) });
      // Hide metadata until PUT triggers a publish conflict, then inject 2 more 404s to force a retry cycle.
      hideMetadataUntilConflict.set("@kaspa-x402/core", 2);
      const copy = path.join(temporary, "conflict-resume"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
      fs.rmSync(path.join(copy, "publication.json"), { force: true });
      const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
        "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
        "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, {
        NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY",
        KASPA_X402_PUBLISH_VERIFY_TIMEOUT_MS: "5000",
        KASPA_X402_PUBLISH_VERIFY_RETRY_DELAY_MS: "20",
      });
      assert.equal(r.code, 0, r.stderr);
      assert.equal(conflict403s, 1);
      assert.ok(injected404s >= 4);
      assert.deepEqual(uploads.map(u => u.name), ["@kaspa-x402/covenant", "@kaspa-x402/client", "@kaspa-x402/server"]);
      assert.deepEqual(distTagUpdates, [{ name: "@kaspa-x402/core", tag: releaseFixture.tag, version: expectedVersion }]);
      const journal = JSON.parse(fs.readFileSync(path.join(copy, "publication.json"), "utf8"));
      const byName = Object.fromEntries(journal.packages.map(p => [p.name, p]));
      assert.equal(byName["@kaspa-x402/core"].alreadyPublished, true);
      assert.equal(byName["@kaspa-x402/core"].uploaded, false);
      assert.equal(byName["@kaspa-x402/core"].distTagUpdated, true);
      assert.equal(byName["@kaspa-x402/core"].verified, true);
      for (const pkgName of ["@kaspa-x402/covenant", "@kaspa-x402/client", "@kaspa-x402/server"]) {
        assert.equal(byName[pkgName].uploaded, true);
        assert.equal(byName[pkgName].verified, true);
      }
      return { recoveredConflicts: conflict403s, retried404s: injected404s, uploadedRemaining: 3 };
    } finally {
      postPublishMetadata404s.clear(); postPublishTarball404s.clear(); hideMetadataUntilConflict.clear(); remainingMetadata404s.clear(); remainingTarball404s.clear();
    }
  });
  await check("publish conflict with mismatched already-published bytes fails closed", async () => {
    published.clear(); uploads.length = 0; distTagUpdates.length = 0;
    postPublishMetadata404s.clear(); postPublishTarball404s.clear(); hideMetadataUntilConflict.clear(); remainingMetadata404s.clear(); remainingTarball404s.clear();
    injected404s = 0; conflict403s = 0; registryFault = "bytes";
    try {
      const coreSeed = baselinePublished.get("@kaspa-x402/core");
      const staleCoreDoc = structuredClone(coreSeed.doc);
      staleCoreDoc["dist-tags"][releaseFixture.tag] = "0.0.0-stale";
      published.set("@kaspa-x402/core", { doc: staleCoreDoc, bytes: Buffer.from(coreSeed.bytes) });
      hideMetadataUntilConflict.set("@kaspa-x402/core", 0);
      const copy = path.join(temporary, "conflict-mismatch-bytes"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
      fs.rmSync(path.join(copy, "publication.json"), { force: true });
      const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
        "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
        "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, {
        NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY",
        KASPA_X402_PUBLISH_VERIFY_TIMEOUT_MS: "5000",
        KASPA_X402_PUBLISH_VERIFY_RETRY_DELAY_MS: "20",
      });
      assert.notEqual(r.code, 0);
      assert.equal(conflict403s, 1);
      assert.match(r.stderr, /registry bytes differ/);
      assert.equal(uploads.length, 0);
      assert.equal(distTagUpdates.length, 0);
      const journal = JSON.parse(fs.readFileSync(path.join(copy, "publication.json"), "utf8"));
      assert.equal(journal.packages.length, 1);
      assert.equal(journal.packages[0].alreadyPublished, true);
      assert.equal(journal.packages[0].verified, false);
      return { failedClosed: true, conflicts: conflict403s, uploads: 0, distTagUpdates: 0 };
    } finally {
      registryFault = undefined;
      postPublishMetadata404s.clear(); postPublishTarball404s.clear(); hideMetadataUntilConflict.clear(); remainingMetadata404s.clear(); remainingTarball404s.clear();
    }
  });
  for (const fault of ["metadata", "bytes"]) await check(`already-published package with mismatched ${fault} fails closed`, async () => {
    published.clear(); uploads.length = 0; distTagUpdates.length = 0; registryFault = fault;
    try {
      const coreSeed = baselinePublished.get("@kaspa-x402/core");
      const staleCoreDoc = structuredClone(coreSeed.doc);
      staleCoreDoc["dist-tags"][releaseFixture.tag] = "0.0.0-stale";
      published.set("@kaspa-x402/core", { doc: staleCoreDoc, bytes: Buffer.from(coreSeed.bytes) });
      const copy = path.join(temporary, `resume-mismatch-${fault}`); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
      fs.rmSync(path.join(copy, "publication.json"), { force: true });
      const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
        "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
        "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, { NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY" });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, fault === "metadata" ? /registry integrity differs/ : /registry bytes differ/);
      assert.equal(uploads.length, 0, "publication uploaded remaining packages after mismatch");
      assert.equal(distTagUpdates.length, 0, "dist-tag updated for mismatched already-published package");
      const journal = JSON.parse(fs.readFileSync(path.join(copy, "publication.json"), "utf8"));
      assert.equal(journal.packages.length, 1);
      assert.equal(journal.packages[0].alreadyPublished, true);
      assert.equal(journal.packages[0].verified, false);
      return { failedClosed: true, uploads: 0, distTagUpdates: 0 };
    } finally { registryFault = undefined; }
  });
  for (const fault of ["metadata", "bytes"]) await check(`registry ${fault} substitution is detected after upload`, async () => {
    published.clear(); uploads.length = 0; registryFault = fault;
    try {
      const copy = path.join(temporary, `registry-fault-${fault}`); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
      fs.rmSync(path.join(copy, "publication.json"), { force: true });
      const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
        "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
        "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, { NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY" });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, fault === "metadata" ? /registry integrity differs/ : /registry bytes differ/);
      assert.equal(uploads.length, 1, "publication continued after registry integrity failure");
      return { detected: true, stoppedAfterUpload: 1 };
    } finally { registryFault = undefined; }
  });
  await check("publication refuses to overwrite a prior journal before uploading", async () => {
    published.clear(); uploads.length = 0;
    const copy = path.join(temporary, "prior-publication"); fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
    fs.writeFileSync(path.join(copy, "publication.json"), "PRIOR_APPROVAL_RECORD");
    const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
      "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
      "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, { NODE_AUTH_TOKEN: "LOCAL_PROOF_ONLY" });
    assert.notEqual(r.code, 0); assert.equal(uploads.length, 0);
    assert.equal(fs.readFileSync(path.join(copy, "publication.json"), "utf8"), "PRIOR_APPROVAL_RECORD");
    return { priorJournalRetained: true, uploads: 0 };
  });
  await check("publisher fails closed when neither NODE_AUTH_TOKEN nor OIDC env vars are present", async () => {
    published.clear(); uploads.length = 0;
    const cases = [
      { label: "none", extra: {} },
      { label: "oidc-url-only", extra: { ACTIONS_ID_TOKEN_REQUEST_URL: `${registry}_oidc/token` } },
      { label: "oidc-token-only", extra: { ACTIONS_ID_TOKEN_REQUEST_TOKEN: "LOCAL_OIDC_REQUEST_TOKEN" } },
    ];
    for (const c of cases) {
      const copy = path.join(temporary, `no-auth-${c.label}`);
      fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
      fs.rmSync(path.join(copy, "publication.json"), { force: true });
      const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
        "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
        "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, c.extra);
      assert.notEqual(r.code, 0, `${c.label} unexpectedly succeeded without credentials`);
      assert.match(r.stderr, /NODE_AUTH_TOKEN or GitHub Actions OIDC environment/);
      assert.equal(uploads.length, 0, `${c.label} attempted an upload`);
      assert.equal(fs.existsSync(path.join(copy, "publication.json")), false, `${c.label} created a journal before auth check`);
    }
    return { rejectedCases: cases.map(c => c.label), uploads: 0 };
  });
  await check("OIDC mode detects GitHub OIDC, forwards only allowlisted env vars, omits _authToken, and passes --provenance", async () => {
    assert.equal(DEFAULT_VERIFY_TIMEOUT_MS, 180_000);
    const oidcSourceEnv = {
      ACTIONS_ID_TOKEN_REQUEST_URL: "https://token.actions.githubusercontent.com/request",
      ACTIONS_ID_TOKEN_REQUEST_TOKEN: "OIDC_REQ_TOKEN_VALUE",
      GITHUB_ACTIONS: "true",
      GITHUB_REPOSITORY: "elldeeone/kaspa-x402",
      GITHUB_REPOSITORY_ID: "123456",
      GITHUB_REPOSITORY_OWNER_ID: "654321",
      GITHUB_SHA: "a".repeat(40),
      GITHUB_REF: "refs/heads/main",
      GITHUB_WORKFLOW_REF: "elldeeone/kaspa-x402/.github/workflows/publish-sdk-release.yml@refs/heads/main",
      GITHUB_WORKFLOW_SHA: "b".repeat(40),
      GITHUB_RUN_ID: "987654321",
      GITHUB_RUN_ATTEMPT: "1",
      GITHUB_SERVER_URL: "https://github.com",
      GITHUB_EVENT_NAME: "workflow_dispatch",
      RUNNER_ENVIRONMENT: "github-hosted",
      // Non-allowlisted secrets/overrides that must never be forwarded.
      GITHUB_TOKEN: "SHOULD_NOT_BE_FORWARDED",
      NPM_TOKEN: "SHOULD_NOT_BE_FORWARDED",
      NODE_OPTIONS: "--require=evil.js",
      CLOUDFLARE_PAGES_DEPLOY_HOOK: "https://api.cloudflare.com/secret-hook",
    };
    assert.equal(resolvePublishAuthMode(oidcSourceEnv), "oidc");
    assert.equal(resolvePublishAuthMode({ ...oidcSourceEnv, NODE_AUTH_TOKEN: "EXPLICIT_TOKEN" }), "token");
    assert.throws(() => resolvePublishAuthMode({}), /NODE_AUTH_TOKEN or GitHub Actions OIDC/);

    const publicRegistry = new URL("https://registry.npmjs.org/");
    const oidcHome = path.join(temporary, "oidc-env-home");
    const oidcPrepared = preparePublishEnvironment(oidcHome, publicRegistry, oidcSourceEnv);
    assert.equal(oidcPrepared.authMode, "oidc");
    assert.equal(oidcPrepared.env.NODE_AUTH_TOKEN, undefined);
    for (const key of GITHUB_OIDC_ENV_ALLOWLIST) {
      assert.equal(oidcPrepared.env[key], oidcSourceEnv[key], `missing allowlisted OIDC env var: ${key}`);
    }
    for (const forbidden of ["GITHUB_TOKEN", "NPM_TOKEN", "NODE_OPTIONS", "CLOUDFLARE_PAGES_DEPLOY_HOOK"]) {
      assert.equal(oidcPrepared.env[forbidden], undefined, `leaked non-allowlisted env var: ${forbidden}`);
    }
    assert.equal(fs.readFileSync(oidcPrepared.env.NPM_CONFIG_USERCONFIG, "utf8"), "");

    const tokenHome = path.join(temporary, "token-env-home");
    const tokenPrepared = preparePublishEnvironment(tokenHome, publicRegistry, { ...oidcSourceEnv, NODE_AUTH_TOKEN: "EXPLICIT_TOKEN" });
    assert.equal(tokenPrepared.authMode, "token");
    assert.equal(tokenPrepared.env.NODE_AUTH_TOKEN, "EXPLICIT_TOKEN");
    for (const key of GITHUB_OIDC_ENV_ALLOWLIST) {
      assert.equal(tokenPrepared.env[key], undefined, `OIDC env var should not be forwarded in token mode: ${key}`);
    }
    assert.equal(fs.readFileSync(tokenPrepared.env.NPM_CONFIG_USERCONFIG, "utf8"), "//registry.npmjs.org/:_authToken=${NODE_AUTH_TOKEN}\n");

    const approvedRevision = "a".repeat(40);
    const mismatchedRevision = "c".repeat(40);
    assert.equal(shouldEnableProvenance(publicRegistry, "oidc", approvedRevision, oidcSourceEnv), true);
    assert.equal(shouldEnableProvenance(publicRegistry, "oidc", mismatchedRevision, oidcSourceEnv), false);
    assert.equal(shouldEnableProvenance(publicRegistry, "oidc", approvedRevision, { ...oidcSourceEnv, GITHUB_SHA: "" }), false);
    assert.equal(shouldEnableProvenance(publicRegistry, "token", approvedRevision, oidcSourceEnv), false);
    assert.equal(shouldEnableProvenance(new URL(registry), "oidc", approvedRevision, oidcSourceEnv), false);

    const oidcPublicArgs = buildPublishArgs("/tmp/pkg.tgz", "latest", publicRegistry, "oidc", {
      provenance: shouldEnableProvenance(publicRegistry, "oidc", approvedRevision, oidcSourceEnv),
    });
    assert.ok(oidcPublicArgs.includes("--provenance"), "OIDC public npm publish with matching GITHUB_SHA must pass --provenance");
    assert.equal(oidcPublicArgs.includes("--provenance=false"), false);
    const oidcMismatchedArgs = buildPublishArgs("/tmp/pkg.tgz", "latest", publicRegistry, "oidc", {
      provenance: shouldEnableProvenance(publicRegistry, "oidc", mismatchedRevision, oidcSourceEnv),
    });
    assert.ok(oidcMismatchedArgs.includes("--provenance=false"), "OIDC public npm publish with mismatched GITHUB_SHA must disable automatic provenance");
    assert.equal(oidcMismatchedArgs.includes("--provenance"), false);
    const tokenPublicArgs = buildPublishArgs("/tmp/pkg.tgz", "latest", publicRegistry, "token", { provenance: false });
    assert.equal(tokenPublicArgs.includes("--provenance"), false, "token mode should not force --provenance");
    assert.equal(tokenPublicArgs.includes("--provenance=false"), false);
    const oidcLoopbackArgs = buildPublishArgs("/tmp/pkg.tgz", "latest", new URL(registry), "oidc", {
      provenance: shouldEnableProvenance(new URL(registry), "oidc", approvedRevision, oidcSourceEnv),
    });
    assert.ok(oidcLoopbackArgs.includes("--provenance=false"), "loopback proof registry must disable automatic provenance");
    assert.equal(oidcLoopbackArgs.includes("--provenance"), false);

    return {
      defaultVerifyTimeoutMs: DEFAULT_VERIFY_TIMEOUT_MS,
      allowlistedVars: GITHUB_OIDC_ENV_ALLOWLIST.length,
      oidcNpmrcEmpty: true,
      provenancePassedWhenRevisionMatches: true,
      provenanceDisabledOnRevisionMismatch: true,
    };
  });
  await check("OIDC publication uploads approved archives without NODE_AUTH_TOKEN or _authToken", async () => {
    published.clear(); uploads.length = 0; distTagUpdates.length = 0;
    oidcTokenRequests.length = 0; oidcTokenExchanges.length = 0;
    const npmCliPath = [
      path.join(path.dirname(process.execPath), "node_modules/npm/bin/npm-cli.js"),
      path.resolve(path.dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js"),
    ].find(f => fs.existsSync(f));
    const hostNpmSupportsOidc = Boolean(npmCliPath && fs.existsSync(path.resolve(path.dirname(npmCliPath), "../lib/utils/oidc.js")));
    const copy = path.join(temporary, "oidc-loopback-publish");
    fs.cpSync(releaseFixture.bundle, copy, { recursive: true });
    fs.rmSync(path.join(copy, "publication.json"), { force: true });
    expectedUploadAuth = "Bearer LOCAL_OIDC_EXCHANGED_TOKEN";
    try {
      const r = await run(process.execPath, [path.join(root, "scripts/publish-sdk-release.mjs"), "--bundle", copy,
        "--revision", releaseFixture.revision, "--manifest-sha256", releaseFixture.manifestSha256,
        "--registry", registry, "--tag", releaseFixture.tag, "--publish"], temporary, {
        GITHUB_ACTIONS: "true",
        ACTIONS_ID_TOKEN_REQUEST_URL: `${registry}_oidc/token`,
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: "LOCAL_OIDC_REQUEST_TOKEN",
        GITHUB_TOKEN: "CANARY_SECRET_SHOULD_NOT_BE_USED",
        KASPA_X402_PUBLISH_VERIFY_TIMEOUT_MS: "5000",
        KASPA_X402_PUBLISH_VERIFY_RETRY_DELAY_MS: "20",
      });
      if (hostNpmSupportsOidc) {
        assert.equal(r.code, 0, r.stderr);
        assert.equal(uploads.length, 4);
        assert.equal(oidcTokenRequests.length, 4);
        assert.ok(oidcTokenRequests.every(req => req.audience === "npm:127.0.0.1"));
        assert.equal(oidcTokenExchanges.length, 4);
        const journal = JSON.parse(fs.readFileSync(path.join(copy, "publication.json"), "utf8"));
        assert.equal(journal.authMode, "oidc");
        assert.equal(journal.provenance, false);
        assert.equal(journal.packages.length, 4);
        assert.ok(journal.packages.every(p => p.uploaded === true && p.verified === true));
        return { hostNpmSupportsOidc: true, uploaded: 4, oidcExchanges: oidcTokenExchanges.length };
      }
      assert.notEqual(r.code, 0);
      assert.doesNotMatch(r.stderr, /NODE_AUTH_TOKEN or GitHub Actions OIDC/);
      assert.doesNotMatch(r.stderr, /LOCAL_OIDC_REQUEST_TOKEN/);
      assert.match(r.stderr, /ENEEDAUTH|logged in/i);
      assert.equal(uploads.length, 0);
      return { hostNpmSupportsOidc: false, oidcModeAcceptedWithoutToken: true, npmFailedClosedWithoutOidcSupport: true };
    } finally {
      expectedUploadAuth = undefined;
    }
  });
} finally {
  await new Promise(resolve => server.close(resolve));
  const sourceFiles = ["scripts/assert-package-dist.mjs", "scripts/proof-sdk-release-artifacts-e2e.mjs",
    "scripts/sdk-release-artifacts.mjs", "scripts/prepare-sdk-release.mjs", "scripts/inspect-sdk-release.mjs",
    "scripts/publish-sdk-release.mjs", "scripts/sdk-release-consumer.mjs", "scripts/sdk-network-consumer.mjs", "scripts/sdk-network-fixture.mjs"];
  const report = { schema: "kaspa-x402-sdk-release-e2e/v1", evidenceBoundary: "Real Git/npm/build/consumer/registry bytes; controlled compiler receipt; loopback uploads only, no public publication.",
    cases: records, passed: records.filter(c => c.passed).length, failed: records.filter(c => !c.passed).length,
    sourceSha256: Object.fromEntries(sourceFiles.map(f => [f, crypto.createHash("sha256").update(fs.readFileSync(path.join(root, f))).digest("hex")])) };
  fs.writeFileSync(output, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  fs.rmSync(temporary, { recursive: true, force: true });
  console.log(JSON.stringify({ report: output, passed: report.passed, failed: report.failed }));
  if (report.failed) process.exitCode = 1;
}
