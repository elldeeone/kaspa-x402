#!/usr/bin/env node
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { argumentsFor, verifyBundle, cleanEnvironment, run, MAX_TARBALL_BYTES, sha256, integrity } from "./sdk-release-artifacts.mjs";

const REQUEST_TIMEOUT_MS = 30_000;
const TRANSIENT_FETCH_ERROR_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EAI_AGAIN",
  "EPIPE",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_SOCKET",
]);

function positiveIntEnv(name, fallback, max) {
  const raw = process.env[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new Error(`${name} must be a positive integer`);
  const value = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be between 1 and ${max}`);
  }
  return value;
}

function encodePackageName(name) {
  return name.startsWith("@") ? "@" + encodeURIComponent(name.slice(1)) : encodeURIComponent(name);
}

function isTransientHttpStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function isTransientNetworkError(error) {
  if (error?.name === "TimeoutError") return true;
  const code = error?.cause?.code ?? error?.code;
  return typeof code === "string" && TRANSIENT_FETCH_ERROR_CODES.has(code);
}

function isPublishConflictError(error) {
  const message = String(error?.message ?? "");
  return /cannot publish over the previously published versions|EPUBLISHCONFLICT|\bE409\b|\b409\s+Conflict\b/i.test(message);
}

async function readBoundedBytes(response, maxBytes, tooLargeMessage) {
  const declaredLength = response.headers.get("content-length");
  if (declaredLength !== null && /^\d+$/.test(declaredLength) && BigInt(declaredLength) > BigInt(maxBytes)) {
    await response.body?.cancel();
    throw new Error(tooLargeMessage);
  }
  if (!response.body) throw new Error("registry response body missing");
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > maxBytes) throw new Error(tooLargeMessage);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

const args = argumentsFor(process.argv.slice(2), ["--bundle", "--revision", "--manifest-sha256", "--registry", "--tag"], ["--publish"]);
if (!args["--bundle"]) throw new Error("--bundle is required");
const bundle = path.resolve(args["--bundle"] ?? "");
const { receipt, captured } = verifyBundle(bundle, args["--revision"], args["--manifest-sha256"], true);
const registry = new URL(args["--registry"] ?? "https://registry.npmjs.org/");
if (registry.username || registry.password || registry.search || registry.hash || registry.pathname !== "/" ||
  !(registry.protocol === "https:" || (registry.protocol === "http:" && registry.hostname === "127.0.0.1"))) throw new Error("registry must be an HTTPS origin (HTTP loopback is for proofs)");
const tag = args["--tag"] ?? "rc";
if (!/^[a-z][a-z0-9-]*$/.test(tag) || captured.some(p => p.manifest.publishConfig?.tag !== tag)) throw new Error("tag must match the approved package publication configuration");
if (!args["--publish"]) {
  console.log(JSON.stringify({ ok: true, publicationRequested: false, revision: receipt.revision, packages: captured.length }));
} else {
  if (!process.env.NODE_AUTH_TOKEN) throw new Error("NODE_AUTH_TOKEN is required only for the isolated publication step");
  const verifyTimeoutMs = positiveIntEnv("KASPA_X402_PUBLISH_VERIFY_TIMEOUT_MS", 90_000, 300_000);
  const retryDelayMs = positiveIntEnv("KASPA_X402_PUBLISH_VERIFY_RETRY_DELAY_MS", 1_000, 30_000);
  const maxRetryDelayMs = Math.max(retryDelayMs, Math.min(5_000, retryDelayMs * 5));

  function assertRegistryOrigin(url, label) {
    if (url.origin !== registry.origin || url.username || url.password || url.hash) {
      throw new Error(`${label} must stay on the selected origin`);
    }
    return url;
  }

  async function fetchRegistryJson(url, headers, { allow404 = false, allow405 = false } = {}) {
    const response = await fetch(url, {
      redirect: "error",
      cache: "no-store",
      headers,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if ((allow404 && response.status === 404) || (allow405 && response.status === 405)) {
      await response.body?.cancel();
      return { status: response.status, json: null };
    }
    if (!response.ok) {
      await response.body?.cancel();
      const error = new Error(`registry metadata request failed (${response.status})`);
      error.status = response.status;
      throw error;
    }
    const bytes = await readBoundedBytes(response, MAX_TARBALL_BYTES, "registry metadata exceeds release bound");
    return { status: response.status, json: JSON.parse(bytes.toString("utf8")) };
  }

  function validateVersionMetadata(doc, pkg) {
    if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
      throw new Error("registry version metadata must be a JSON object");
    }
    assert.equal(doc.name, pkg.name, "registry metadata package name mismatch");
    assert.equal(doc.version, pkg.version, "registry metadata package version mismatch");
    if (!doc.dist || typeof doc.dist !== "object" || Array.isArray(doc.dist)) {
      throw new Error("registry version metadata is missing dist");
    }
    return doc.dist;
  }

  async function lookupPublishedVersion(pkg) {
    const versionUrl = assertRegistryOrigin(
      new URL(`/${pkg.name}/${encodeURIComponent(pkg.version)}`, registry),
      "registry version metadata",
    );
    const direct = await fetchRegistryJson(versionUrl, { accept: "application/json" }, { allow404: true, allow405: true });
    if (direct.status === 200) {
      return { exists: true, dist: validateVersionMetadata(direct.json, pkg) };
    }
    const packumentUrl = assertRegistryOrigin(
      new URL(`/${encodePackageName(pkg.name)}`, registry),
      "registry package metadata",
    );
    const packument = await fetchRegistryJson(
      packumentUrl,
      { accept: "application/vnd.npm.install-v1+json, application/json;q=0.9" },
      { allow404: true },
    );
    if (packument.status === 404) return { exists: false, dist: null };
    if (!packument.json || typeof packument.json !== "object" || Array.isArray(packument.json)) {
      throw new Error("registry package metadata must be a JSON object");
    }
    if (packument.json.name !== undefined) {
      assert.equal(packument.json.name, pkg.name, "registry metadata package name mismatch");
    }
    const versions = packument.json.versions;
    if (!versions || typeof versions !== "object" || Array.isArray(versions) || !Object.hasOwn(versions, pkg.version)) {
      return { exists: false, dist: null };
    }
    return { exists: true, dist: validateVersionMetadata(versions[pkg.version], pkg) };
  }

  async function withTransientRetry(operation, deadline) {
    let delay = retryDelayMs;
    for (;;) {
      try {
        return await operation();
      } catch (error) {
        const remaining = deadline - Date.now();
        if (!(isTransientHttpStatus(error?.status) || isTransientNetworkError(error)) || remaining <= 0) throw error;
        await sleep(Math.min(delay, remaining));
        delay = Math.min(delay * 2, maxRetryDelayMs);
      }
    }
  }

  async function waitForPublishedVersion(pkg, deadline) {
    let delay = retryDelayMs;
    let lastReason = "package version not found on registry";
    for (;;) {
      try {
        const result = await lookupPublishedVersion(pkg);
        if (result.exists) return result;
        lastReason = `${pkg.name}@${pkg.version} not yet visible on registry`;
      } catch (error) {
        if (!(isTransientHttpStatus(error?.status) || isTransientNetworkError(error))) throw error;
        lastReason = error.message;
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`registry verification timed out for ${pkg.name}@${pkg.version}: ${lastReason}`);
      }
      await sleep(Math.min(delay, remaining));
      delay = Math.min(delay * 2, maxRetryDelayMs);
    }
  }

  async function verifyPackageDistAndTarball(pkg, dist, deadline) {
    assert.equal(dist.integrity, pkg.integrity, "registry integrity differs from approved archive");
    if (typeof dist.tarball !== "string") throw new Error("registry tarball URL is missing");
    const url = assertRegistryOrigin(new URL(dist.tarball), "registry tarball");
    let delay = retryDelayMs;
    for (;;) {
      let response;
      try {
        response = await fetch(url, {
          redirect: "error",
          cache: "no-store",
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
        });
      } catch (error) {
        const remaining = deadline - Date.now();
        if (isTransientNetworkError(error) && remaining > 0) {
          await sleep(Math.min(delay, remaining));
          delay = Math.min(delay * 2, maxRetryDelayMs);
          continue;
        }
        throw error;
      }
      if (!response.ok) {
        await response.body?.cancel();
        const transient = response.status === 404 || isTransientHttpStatus(response.status);
        const remaining = deadline - Date.now();
        if (transient && remaining > 0) {
          await sleep(Math.min(delay, remaining));
          delay = Math.min(delay * 2, maxRetryDelayMs);
          continue;
        }
        throw new Error(`registry tarball download failed (${response.status})`);
      }
      let downloaded;
      try {
        downloaded = await readBoundedBytes(response, MAX_TARBALL_BYTES, "registry tarball exceeds release bound");
      } catch (error) {
        const remaining = deadline - Date.now();
        if (isTransientNetworkError(error) && remaining > 0) {
          await sleep(Math.min(delay, remaining));
          delay = Math.min(delay * 2, maxRetryDelayMs);
          continue;
        }
        throw error;
      }
      assert.equal(sha256(downloaded), pkg.sha256, "registry bytes differ from approved archive");
      assert.equal(integrity(downloaded), pkg.integrity, "registry download integrity mismatch");
      return;
    }
  }

  async function readDistTag(pkg) {
    const tagsUrl = assertRegistryOrigin(
      new URL(`/-/package/${encodePackageName(pkg.name)}/dist-tags`, registry),
      "registry dist-tags",
    );
    const res = await fetchRegistryJson(tagsUrl, { accept: "application/json" }, { allow404: true, allow405: true });
    if (res.status === 200) {
      if (!res.json || typeof res.json !== "object" || Array.isArray(res.json)) {
        throw new Error("registry dist-tags response must be a JSON object");
      }
      return Object.hasOwn(res.json, tag) ? res.json[tag] : undefined;
    }
    const packumentUrl = assertRegistryOrigin(
      new URL(`/${encodePackageName(pkg.name)}`, registry),
      "registry package metadata",
    );
    const packRes = await fetchRegistryJson(
      packumentUrl,
      { accept: "application/vnd.npm.install-v1+json, application/json;q=0.9" },
      { allow404: true },
    );
    if (packRes.status === 200 && packRes.json?.["dist-tags"] && typeof packRes.json["dist-tags"] === "object" && !Array.isArray(packRes.json["dist-tags"])) {
      return Object.hasOwn(packRes.json["dist-tags"], tag) ? packRes.json["dist-tags"][tag] : undefined;
    }
    return undefined;
  }

  async function ensureDistTag(pkg, deadline, temporary, env) {
    const current = await withTransientRetry(() => readDistTag(pkg), deadline);
    if (current === pkg.version) return false;
    run("npm", ["dist-tag", "add", `${pkg.name}@${pkg.version}`, tag, "--registry", registry.href, "--workspaces=false"], temporary, env);
    let delay = retryDelayMs;
    for (;;) {
      const updated = await withTransientRetry(() => readDistTag(pkg), deadline);
      if (updated === pkg.version) return true;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`registry dist-tag ${tag} for ${pkg.name} points to ${updated ?? "<unset>"}, expected ${pkg.version}`);
      }
      await sleep(Math.min(delay, remaining));
      delay = Math.min(delay * 2, maxRetryDelayMs);
    }
  }

  async function verifyAlreadyPublishedPackage(pkg, dist, temporary, env) {
    await verifyPackageDistAndTarball(pkg, dist, Date.now() + verifyTimeoutMs);
    const distTagUpdated = await ensureDistTag(pkg, Date.now() + verifyTimeoutMs, temporary, env);
    if (distTagUpdated) status.packages.at(-1).distTagUpdated = true;
    status.packages.at(-1).verified = true;
    recordStatus();
  }

  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), "sdk-release-publish-"));
  const status = { revision: receipt.revision, manifestSha256: args["--manifest-sha256"], registry: registry.href, tag, packages: [] };
  let journal;
  function recordStatus() {
    const bytes = Buffer.from(JSON.stringify(status, null, 2) + "\n");
    fs.ftruncateSync(journal, 0);
    let offset = 0;
    while (offset < bytes.length) offset += fs.writeSync(journal, bytes, offset, bytes.length - offset, offset);
    fs.fsyncSync(journal);
  }
  try {
    // Create a fresh journal before any upload; never overwrite an earlier
    // publication record or follow a substituted output symlink.
    journal = fs.openSync(path.join(bundle, "publication.json"), "wx", 0o600);
    recordStatus();
    const env = cleanEnvironment(path.join(temporary, "home"));
    env.NODE_AUTH_TOKEN = process.env.NODE_AUTH_TOKEN;
    env.NPM_CONFIG_REGISTRY = registry.href;
    fs.writeFileSync(env.NPM_CONFIG_USERCONFIG, `//${registry.host}/:_authToken=\${NODE_AUTH_TOKEN}\n`, { mode: 0o600 });
    // Capture and verify every input before npm runs. Never reread mutable bundle
    // paths or execute the candidate's source/build/lifecycle with credentials.
    for (const pkg of captured) fs.writeFileSync(path.join(temporary, pkg.filename), pkg.bytes, { flag: "wx", mode: 0o600 });
    for (const pkg of captured) {
      const existing = await withTransientRetry(() => lookupPublishedVersion(pkg), Date.now() + verifyTimeoutMs);
      if (existing.exists) {
        status.packages.push({ name: pkg.name, version: pkg.version, uploaded: false, alreadyPublished: true, verified: false });
        recordStatus();
        await verifyAlreadyPublishedPackage(pkg, existing.dist, temporary, env);
        continue;
      }
      let publishConflict = false;
      try {
        run("npm", ["publish", path.join(temporary, pkg.filename), "--ignore-scripts", "--workspaces=false", "--access", "public", "--tag", tag, "--registry", registry.href], temporary, env);
      } catch (error) {
        if (!isPublishConflictError(error)) throw error;
        publishConflict = true;
      }
      if (publishConflict) {
        status.packages.push({ name: pkg.name, version: pkg.version, uploaded: false, alreadyPublished: true, verified: false });
        recordStatus();
        const published = await waitForPublishedVersion(pkg, Date.now() + verifyTimeoutMs);
        await verifyAlreadyPublishedPackage(pkg, published.dist, temporary, env);
        continue;
      }
      status.packages.push({ name: pkg.name, version: pkg.version, uploaded: true, verified: false });
      recordStatus();
      const verifyDeadline = Date.now() + verifyTimeoutMs;
      const published = await waitForPublishedVersion(pkg, verifyDeadline);
      await verifyPackageDistAndTarball(pkg, published.dist, verifyDeadline);
      status.packages.at(-1).verified = true;
      recordStatus();
    }
    console.log(JSON.stringify({ ok: true, registryVerified: true, revision: receipt.revision, packages: status.packages }));
  } finally { if (journal !== undefined) fs.closeSync(journal); fs.rmSync(temporary, { recursive: true, force: true }); }
}
