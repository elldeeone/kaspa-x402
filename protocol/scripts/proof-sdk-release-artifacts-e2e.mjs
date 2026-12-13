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
const published = new Map();
const postPublishMetadata404s = new Map();
const postPublishTarball404s = new Map();
const hideMetadataUntilConflict = new Map();
const remainingMetadata404s = new Map();
const remainingTarball404s = new Map();
let injected404s = 0;
let conflict403s = 0;
let registryFault;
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
  const name = decodeURIComponent(request.url.slice(1));
  if (request.method === "PUT") {
    let body = ""; request.on("data", b => { body += b; });
    request.on("end", () => {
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
