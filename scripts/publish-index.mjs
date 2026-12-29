#!/usr/bin/env node
/**
 * NetNest Store Index Builder & Ed25519 Signer (Zero-Dependency, Node 18+)
 *
 * Builds:
 *   <out>/store/v1/apps/<id>/r<revision>/manifest.json
 *   <out>/store/v1/apps/<id>/r<revision>/icon.png
 *   <out>/store/v1/index.json
 *   <out>/store/v1/index.json.sig
 *
 * Usage:
 *   node scripts/publish-index.mjs [--sequence <n>] [--prev-index <path>] \
 *     [--key-file <pkcs8.pem>] [--out <dir>] [--verify-public-key <base64>]
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { validateApps } from "./validate.mjs";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const APPS_DIR = path.join(REPO_ROOT, "apps");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function parseArgs(argv) {
  const opts = {
    sequence: null,
    prevIndexPath: null,
    keyFile: null,
    outDir: path.join(REPO_ROOT, "dist"),
    verifyPublicKey: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--sequence") {
      opts.sequence = parseIntStrict(argv[++i], "--sequence");
    } else if (arg.startsWith("--sequence=")) {
      opts.sequence = parseIntStrict(arg.slice("--sequence=".length), "--sequence");
    } else if (arg === "--prev-index") {
      opts.prevIndexPath = argv[++i];
    } else if (arg.startsWith("--prev-index=")) {
      opts.prevIndexPath = arg.slice("--prev-index=".length);
    } else if (arg === "--key-file") {
      opts.keyFile = argv[++i];
    } else if (arg.startsWith("--key-file=")) {
      opts.keyFile = arg.slice("--key-file=".length);
    } else if (arg === "--out") {
      opts.outDir = argv[++i];
    } else if (arg.startsWith("--out=")) {
      opts.outDir = arg.slice("--out=".length);
    } else if (arg === "--verify-public-key") {
      opts.verifyPublicKey = argv[++i];
    } else if (arg.startsWith("--verify-public-key=")) {
      opts.verifyPublicKey = arg.slice("--verify-public-key=".length);
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/publish-index.mjs [--sequence <n>] [--prev-index <path>] [--key-file <pem>] [--out <dir>] [--verify-public-key <base64>]"
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return opts;
}

function parseIntStrict(raw, flagName) {
  if (raw === undefined || !/^\d+$/.test(String(raw).trim())) {
    throw new Error(`${flagName} must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  const n = Number.parseInt(String(raw).trim(), 10);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new Error(`${flagName} must be >= 1`);
  }
  return n;
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function resolveSequence(opts) {
  let prevSeq = 0;
  if (opts.prevIndexPath && fs.existsSync(opts.prevIndexPath)) {
    const raw = fs.readFileSync(opts.prevIndexPath, "utf8").trim();
    if (raw.length > 0) {
      const prev = JSON.parse(raw);
      if (!Number.isInteger(prev.sequence) || prev.sequence < 0) {
        throw new Error(`Previous index ${opts.prevIndexPath} has invalid sequence: ${prev.sequence}`);
      }
      prevSeq = prev.sequence;
    }
  }

  if (opts.sequence !== null) {
    if (prevSeq > 0 && opts.sequence <= prevSeq) {
      throw new Error(
        `Refusing non-monotonic sequence ${opts.sequence} (previous sequence is ${prevSeq})`
      );
    }
    return opts.sequence;
  }

  return prevSeq + 1;
}

function loadPrivateKey(keyFile) {
  let pem;
  if (keyFile) {
    if (!fs.existsSync(keyFile)) {
      throw new Error(`Key file not found: ${keyFile}`);
    }
    pem = fs.readFileSync(keyFile, "utf8");
  } else if (process.env.STORE_SIGNING_PRIVATE_KEY && process.env.STORE_SIGNING_PRIVATE_KEY.trim()) {
    pem = process.env.STORE_SIGNING_PRIVATE_KEY;
  } else {
    throw new Error("Missing Ed25519 signing key: set STORE_SIGNING_PRIVATE_KEY or pass --key-file");
  }

  // Handle escaped newlines if provided via single-line env var
  const normalizedPem = pem.includes("\\n") && !pem.includes("\n") ? pem.replaceAll("\\n", "\n") : pem;
  const keyObj = crypto.createPrivateKey({
    key: normalizedPem.trim(),
    format: "pem",
  });
  if (keyObj.asymmetricKeyType !== "ed25519") {
    throw new Error(`Expected ed25519 private key, got ${keyObj.asymmetricKeyType}`);
  }
  return keyObj;
}

function publicKeyFromRawBase64(base64Str) {
  const raw = Buffer.from(base64Str.trim(), "base64");
  if (raw.length !== 32) {
    throw new Error(`Expected 32-byte raw Ed25519 public key, got ${raw.length} bytes`);
  }
  const spkiDer = Buffer.concat([ED25519_SPKI_PREFIX, raw]);
  return crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
}

function extractRawPublicKeyBase64(pubKeyObj) {
  const spkiDer = pubKeyObj.export({ format: "der", type: "spki" });
  if (spkiDer.length !== 44 || !spkiDer.subarray(0, 12).equals(ED25519_SPKI_PREFIX)) {
    throw new Error("Unexpected Ed25519 SPKI DER encoding");
  }
  return spkiDer.subarray(12).toString("base64");
}

function main() {
  const opts = parseArgs(process.argv.slice(2));

  // 1. Always validate all apps before building publish output
  const validationResults = validateApps({});
  const failed = validationResults.filter((r) => r.errors.length > 0);
  if (failed.length > 0) {
    for (const f of failed) {
      console.error(`✖ ${f.appId}: ${f.errors.join("; ")}`);
    }
    throw new Error(`Validation failed for ${failed.length} app(s); aborting publish build`);
  }

  const sequence = resolveSequence(opts);
  const privateKey = loadPrivateKey(opts.keyFile);
  const derivedPubKey = crypto.createPublicKey(privateKey);
  const derivedPubKeyB64 = extractRawPublicKeyBase64(derivedPubKey);

  const outRoot = path.resolve(opts.outDir);
  const v1Dir = path.join(outRoot, "store", "v1");
  fs.rmSync(v1Dir, { recursive: true, force: true });
  fs.mkdirSync(v1Dir, { recursive: true });

  const appsIndex = [];
  for (const r of validationResults.sort((a, b) => a.appId.localeCompare(b.appId))) {
    const id = r.appId;
    const rev = r.meta.revision;
    const srcManifestPath = path.join(APPS_DIR, id, "manifest.json");
    const srcIconPath = path.join(APPS_DIR, id, "icon.png");

    const manifestBytes = fs.readFileSync(srcManifestPath);
    const iconBytes = fs.readFileSync(srcIconPath);

    const revDirRel = `apps/${id}/r${rev}`;
    const revDirAbs = path.join(v1Dir, "apps", id, `r${rev}`);
    fs.mkdirSync(revDirAbs, { recursive: true });

    fs.writeFileSync(path.join(revDirAbs, "manifest.json"), manifestBytes);
    fs.writeFileSync(path.join(revDirAbs, "icon.png"), iconBytes);

    appsIndex.push({
      id,
      name: r.manifest.metadata.name,
      category: r.manifest.metadata.category,
      description: r.manifest.metadata.description || "",
      tags: Array.isArray(r.manifest.metadata.tags) ? r.manifest.metadata.tags : [],
      revision: rev,
      min_engine_version: r.meta.min_engine_version,
      listed: r.meta.listed,
      manifest_url: `${revDirRel}/manifest.json`,
      manifest_sha256: sha256Hex(manifestBytes),
      icon_url: `${revDirRel}/icon.png`,
      icon_sha256: sha256Hex(iconBytes),
      version: r.manifest.metadata.version || "latest",
    });
  }

  const indexPayload = {
    format_version: 1,
    generated_at: new Date().toISOString().replace(/\.\d{3}Z$/, "Z"),
    sequence,
    apps: appsIndex,
  };

  const indexPath = path.join(v1Dir, "index.json");
  const sigPath = path.join(v1Dir, "index.json.sig");

  const indexJsonText = JSON.stringify(indexPayload, null, 2) + "\n";
  const indexBytes = Buffer.from(indexJsonText, "utf8");
  fs.writeFileSync(indexPath, indexBytes);

  // Sign exact raw bytes of index.json
  const rawSig = crypto.sign(null, indexBytes, privateKey);
  if (rawSig.length !== 64) {
    throw new Error(`Unexpected Ed25519 signature length: ${rawSig.length}`);
  }
  const sigBase64 = rawSig.toString("base64");
  fs.writeFileSync(sigPath, sigBase64 + "\n", "utf8");

  // Self-verification: re-read files from disk, check every SHA-256 and Ed25519 signature
  const diskIndexBytes = fs.readFileSync(indexPath);
  const diskSigB64 = fs.readFileSync(sigPath, "utf8").trim();
  const diskSigBytes = Buffer.from(diskSigB64, "base64");
  if (diskSigBytes.length !== 64) {
    throw new Error("Written signature did not decode to 64 raw bytes");
  }

  if (!crypto.verify(null, diskIndexBytes, derivedPubKey, diskSigBytes)) {
    throw new Error("Ed25519 signature self-verification failed!");
  }

  if (opts.verifyPublicKey) {
    const expectedPubKey = publicKeyFromRawBase64(opts.verifyPublicKey);
    if (!crypto.verify(null, diskIndexBytes, expectedPubKey, diskSigBytes)) {
      throw new Error("Ed25519 signature verification failed against --verify-public-key!");
    }
  }

  const parsedIndex = JSON.parse(diskIndexBytes.toString("utf8"));
  for (const app of parsedIndex.apps) {
    const mAbs = path.join(v1Dir, app.manifest_url);
    const iAbs = path.join(v1Dir, app.icon_url);
    if (!fs.existsSync(mAbs) || sha256Hex(fs.readFileSync(mAbs)) !== app.manifest_sha256) {
      throw new Error(`Manifest SHA-256 verification failed for ${app.id}`);
    }
    if (!fs.existsSync(iAbs) || sha256Hex(fs.readFileSync(iAbs)) !== app.icon_sha256) {
      throw new Error(`Icon SHA-256 verification failed for ${app.id}`);
    }
  }

  console.log(`✔ Built and signed store index (sequence=${sequence}, apps=${appsIndex.length})`);
  console.log(`  Output: ${v1Dir}`);
  console.log(`  Public Key (raw Base64): ${derivedPubKeyB64}`);
  console.log(`  index.json SHA-256: ${sha256Hex(diskIndexBytes)}`);
}

try {
  main();
} catch (err) {
  console.error(`Error: ${err.message}`);
  process.exit(1);
}
