#!/usr/bin/env node
/**
 * NetNest Store Manifest & Asset Validator (Zero-Dependency, Node 18+)
 *
 * Usage:
 *   node scripts/validate.mjs [apps/<id> ...] [--base-ref <git-ref>] [--risk-summary <out.md>]
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const REPO_ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
const APPS_DIR = path.join(REPO_ROOT, "apps");

const APP_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const CLI_WRAPPER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ENV_VAR_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const HEX_COLOR_RE = /^#[0-9A-Fa-f]{6}([0-9A-Fa-f]{2})?$/;

const VALID_RUNTIMES = new Set(["nodejs", "python", "binary", "go", "rust", "static"]);
const VALID_SOURCES = new Set(["git", "archive", "binary_release", "npm"]);
const VALID_STEP_ACTIONS = new Set([
  "git_clone",
  "git_pull",
  "npm_install",
  "pip_install",
  "github_release_install",
  "download",
  "extract",
  "shell",
  "copy",
  "mkdir",
  "write_file",
]);
const VALID_CONFIG_FIELD_TYPES = new Set(["boolean", "number", "string", "password", "select"]);
const VALID_CONFIG_FORMATS = new Set(["yaml", "json", "env", "text"]);
const VALID_PROMPT_TYPES = new Set(["string", "password", "number"]);

// Red-line config key & target path bans (no built-in proxy, LAN exposure, IP whitelist, or HTTP Basic Auth)
const FORBIDDEN_FIELD_KEY_SUBSTRINGS = [
  "proxy",
  "lan",
  "whitelist",
  "basic_auth",
  "basic-auth",
  "allow_remote",
  "allow-remote",
  "bind_host",
  "trusted_prox",
  "tunnel",
];
const FORBIDDEN_FIELD_KEYS_EXACT = new Set([
  "listen",
  "enable_discreet_login",
  "request_proxy_enabled",
  "request_proxy_url",
]);
const FORBIDDEN_TARGET_PATHS_LOWER = new Set([
  "proxy",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "requests.proxy-url",
  "requestproxy.enabled",
  "requestproxy.url",
  "management.allow-remote",
  "server.host",
  "listen",
  "whitelistmode",
  "whitelist",
  "basicauthmode",
  "basic_auth",
  "basic_auth_mode",
]);
const FORBIDDEN_PRESET_IDS = new Set(["lan", "public", "remote", "proxy"]);

const MAX_MANIFEST_BYTES = 512 * 1024;
const MAX_ICON_BYTES = 256 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function parseArgs(argv) {
  const opts = {
    targets: [],
    baseRef: null,
    riskSummaryPath: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--base-ref") {
      if (i + 1 >= argv.length) throw new Error("--base-ref requires a value");
      opts.baseRef = argv[++i];
    } else if (arg.startsWith("--base-ref=")) {
      opts.baseRef = arg.slice("--base-ref=".length);
    } else if (arg === "--risk-summary") {
      if (i + 1 >= argv.length) throw new Error("--risk-summary requires a file path");
      opts.riskSummaryPath = argv[++i];
    } else if (arg.startsWith("--risk-summary=")) {
      opts.riskSummaryPath = arg.slice("--risk-summary=".length);
    } else if (arg === "-h" || arg === "--help") {
      console.log(
        "Usage: node scripts/validate.mjs [apps/<id> ...] [--base-ref <ref>] [--risk-summary <out.md>]"
      );
      process.exit(0);
    } else if (arg.startsWith("--")) {
      throw new Error(`Unknown option: ${arg}`);
    } else {
      opts.targets.push(arg);
    }
  }
  return opts;
}

function isPlainObject(v) {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

function isNonEmptyString(v) {
  return typeof v === "string" && v.trim().length > 0;
}

function validateRelativePath(raw, label) {
  if (typeof raw !== "string" || raw.trim() === "") {
    return `${label} must be a non-empty string`;
  }
  const trimmed = raw.trim();
  if (trimmed.includes("\0")) {
    return `${label} contains null byte`;
  }
  if (trimmed.startsWith("/") || trimmed.startsWith("\\") || path.isAbsolute(trimmed)) {
    return `${label} (${JSON.stringify(raw)}) must be relative to app work_dir (no leading '/' or '\\')`;
  }
  const normalized = trimmed.replaceAll("\\", "/");
  const segments = normalized.split("/");
  if (segments.includes("..")) {
    return `${label} (${JSON.stringify(raw)}) must not contain '..' path traversal`;
  }
  const cleaned = path.posix.normalize(normalized);
  if (cleaned === "." || cleaned === ".." || cleaned.startsWith("../") || cleaned.startsWith("/")) {
    return `${label} (${JSON.stringify(raw)}) must not escape app work_dir`;
  }
  return null;
}

function isLoopbackUrl(rawUrl) {
  if (typeof rawUrl !== "string" || rawUrl.trim() === "") return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost";
  } catch {
    return false;
  }
}

function validatePngIcon(iconPath) {
  const errors = [];
  if (!fs.existsSync(iconPath)) {
    return ["icon.png is missing"];
  }
  const stat = fs.statSync(iconPath);
  if (!stat.isFile()) {
    return ["icon.png is not a regular file"];
  }
  if (stat.size === 0) {
    return ["icon.png is empty"];
  }
  if (stat.size > MAX_ICON_BYTES) {
    errors.push(`icon.png exceeds max size of ${MAX_ICON_BYTES} bytes (got ${stat.size} bytes)`);
  }
  const buf = fs.readFileSync(iconPath);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    errors.push("icon.png is not a valid PNG file (invalid signature)");
    return errors;
  }
  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.subarray(12, 16).toString("ascii");
  if (ihdrType !== "IHDR" || ihdrLen !== 13) {
    errors.push(`icon.png missing valid IHDR chunk (got ${ihdrType} len=${ihdrLen})`);
    return errors;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  const bitDepth = buf[24];
  const colorType = buf[25];
  const interlace = buf[28];

  if (width !== 192 || height !== 192) {
    errors.push(`icon.png must be 192x192 (got ${width}x${height})`);
  }
  if (bitDepth !== 8) {
    errors.push(`icon.png must be 8-bit per channel (got ${bitDepth}-bit)`);
  }
  if (colorType !== 2 && colorType !== 6) {
    errors.push(`icon.png must be RGB (2) or RGBA (6) (got colorType=${colorType})`);
  }
  if (interlace !== 0) {
    errors.push(`icon.png must be non-interlaced (got interlace=${interlace})`);
  }
  return errors;
}

function validateMetaJson(metaPath) {
  const errors = [];
  if (!fs.existsSync(metaPath)) {
    return { meta: null, errors: ["meta.json is missing"] };
  }
  let meta;
  try {
    meta = JSON.parse(fs.readFileSync(metaPath, "utf8"));
  } catch (err) {
    return { meta: null, errors: [`meta.json invalid JSON: ${err.message}`] };
  }
  if (!isPlainObject(meta)) {
    return { meta: null, errors: ["meta.json must be a JSON object"] };
  }
  if (!Number.isInteger(meta.revision) || meta.revision < 1) {
    errors.push("meta.json: revision must be an integer >= 1");
  }
  if (typeof meta.min_engine_version !== "string" || !SEMVER_RE.test(meta.min_engine_version)) {
    errors.push(
      `meta.json: min_engine_version must be valid semver (got ${JSON.stringify(meta.min_engine_version)})`
    );
  }
  if (typeof meta.listed !== "boolean") {
    errors.push("meta.json: listed must be a boolean");
  }
  return { meta, errors };
}

function validateConfigTarget(target, label, errors) {
  if (!isPlainObject(target)) {
    errors.push(`${label} must be an object`);
    return;
  }
  const fileErr = validateRelativePath(target.file, `${label}.file`);
  if (fileErr) errors.push(fileErr);

  if (!VALID_CONFIG_FORMATS.has(target.format)) {
    errors.push(`${label}.format (${JSON.stringify(target.format)}) must be one of yaml|json|env|text`);
  } else if (target.format !== "text" && !isNonEmptyString(target.path)) {
    errors.push(`${label}.path is required for format ${JSON.stringify(target.format)}`);
  }
  if (target.value_prefix !== undefined && typeof target.value_prefix !== "string") {
    errors.push(`${label}.value_prefix must be a string`);
  }
}

function validateManifest(dirName, manifestPath) {
  const errors = [];
  const warnings = [];
  if (!fs.existsSync(manifestPath)) {
    return { manifest: null, errors: ["manifest.json is missing"], warnings };
  }
  const stat = fs.statSync(manifestPath);
  if (stat.size > MAX_MANIFEST_BYTES) {
    errors.push(`manifest.json exceeds max size of ${MAX_MANIFEST_BYTES} bytes (got ${stat.size})`);
  }

  let m;
  try {
    m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  } catch (err) {
    return { manifest: null, errors: [`manifest.json invalid JSON: ${err.message}`], warnings };
  }
  if (!isPlainObject(m)) {
    return { manifest: null, errors: ["manifest.json root must be a JSON object"], warnings };
  }

  // schema_version
  if (!isNonEmptyString(m.schema_version)) {
    errors.push("schema_version is required");
  }

  // metadata
  if (!isPlainObject(m.metadata)) {
    errors.push("metadata object is required");
  } else {
    const md = m.metadata;
    if (!isNonEmptyString(md.id)) {
      errors.push("metadata.id is required");
    } else {
      if (!APP_ID_RE.test(md.id)) {
        errors.push(`metadata.id (${JSON.stringify(md.id)}) must match ${APP_ID_RE}`);
      }
      if (md.id !== dirName) {
        errors.push(`directory name (${JSON.stringify(dirName)}) must match metadata.id (${JSON.stringify(md.id)})`);
      }
    }
    if (!isNonEmptyString(md.name)) errors.push("metadata.name is required");
    if (!isNonEmptyString(md.category)) errors.push("metadata.category is required");
    if (!isNonEmptyString(md.description)) errors.push("metadata.description is required");
    if (md.highlights !== undefined) {
      if (!Array.isArray(md.highlights) || md.highlights.some((h) => !isNonEmptyString(h))) {
        errors.push("metadata.highlights must be an array of non-empty strings");
      }
    }
    if (md.tags !== undefined) {
      if (!Array.isArray(md.tags) || md.tags.some((t) => !isNonEmptyString(t))) {
        errors.push("metadata.tags must be an array of non-empty strings");
      }
    }
  }

  // runtime
  if (!isPlainObject(m.runtime)) {
    errors.push("runtime object is required");
  } else {
    if (!VALID_RUNTIMES.has(m.runtime.type)) {
      errors.push(`unsupported runtime.type: ${JSON.stringify(m.runtime.type)}`);
    }
    if (m.runtime.apt_packages !== undefined) {
      if (!Array.isArray(m.runtime.apt_packages) || m.runtime.apt_packages.some((p) => !isNonEmptyString(p))) {
        errors.push("runtime.apt_packages must be an array of non-empty strings");
      }
    }
  }

  // source
  if (!isPlainObject(m.source)) {
    errors.push("source object is required");
  } else {
    if (!VALID_SOURCES.has(m.source.type)) {
      errors.push(`unsupported source.type: ${JSON.stringify(m.source.type)}`);
    } else if (m.source.type === "git" && !isNonEmptyString(m.source.repo)) {
      errors.push("source.repo is required when source.type is 'git'");
    } else if (m.source.type === "archive" && !isNonEmptyString(m.source.archive_url)) {
      errors.push("source.archive_url is required when source.type is 'archive'");
    }
  }

  // lifecycle
  if (!isPlainObject(m.lifecycle)) {
    errors.push("lifecycle object is required");
  } else {
    for (const stepListKey of ["install_steps", "update_steps", "uninstall_steps"]) {
      const steps = m.lifecycle[stepListKey];
      if (stepListKey === "install_steps" && (!Array.isArray(steps) || steps.length === 0)) {
        errors.push("lifecycle.install_steps must be a non-empty array");
        continue;
      }
      if (steps !== undefined) {
        if (!Array.isArray(steps)) {
          errors.push(`lifecycle.${stepListKey} must be an array`);
          continue;
        }
        steps.forEach((step, idx) => {
          if (!isPlainObject(step) || !VALID_STEP_ACTIONS.has(step.action)) {
            errors.push(`lifecycle.${stepListKey}[${idx}].action (${JSON.stringify(step?.action)}) is invalid`);
          }
          if (step?.args !== undefined) {
            if (!Array.isArray(step.args) || step.args.some((a) => typeof a !== "string")) {
              errors.push(`lifecycle.${stepListKey}[${idx}].args must be an array of strings`);
            }
          }
        });
      }
    }
    if (m.lifecycle.hooks !== undefined) {
      if (!isPlainObject(m.lifecycle.hooks)) {
        errors.push("lifecycle.hooks must be an object");
      } else {
        for (const k of ["post_install", "pre_start", "post_stop", "custom_script"]) {
          if (m.lifecycle.hooks[k] !== undefined && typeof m.lifecycle.hooks[k] !== "string") {
            errors.push(`lifecycle.hooks.${k} must be a string`);
          }
        }
      }
    }
  }

  // process
  if (!isPlainObject(m.process)) {
    errors.push("process object is required");
  } else {
    if (!isNonEmptyString(m.process.command)) errors.push("process.command is required");
    if (!isNonEmptyString(m.process.work_dir)) errors.push("process.work_dir is required");
    if (m.process.env !== undefined) {
      if (!isPlainObject(m.process.env)) {
        errors.push("process.env must be an object");
      } else {
        for (const [k, v] of Object.entries(m.process.env)) {
          if (!ENV_VAR_NAME_RE.test(k)) {
            errors.push(`process.env key ${JSON.stringify(k)} is not a valid env var name`);
          }
          if (typeof v !== "string") {
            errors.push(`process.env[${JSON.stringify(k)}] must be a string`);
          }
        }
      }
    }
    if (m.process.ports !== undefined) {
      if (
        !Array.isArray(m.process.ports) ||
        m.process.ports.some((p) => !Number.isInteger(p) || p < 1 || p > 65535)
      ) {
        errors.push("process.ports must be an array of integers in 1..65535");
      }
    }
    if (m.process.health_check !== undefined && m.process.health_check !== null) {
      const hc = m.process.health_check;
      if (!isPlainObject(hc)) {
        errors.push("process.health_check must be an object");
      } else {
        if (hc.type !== "http" && hc.type !== "tcp") {
          errors.push(`process.health_check.type must be 'http' or 'tcp' (got ${JSON.stringify(hc.type)})`);
        }
        if (hc.type === "http") {
          if (!isNonEmptyString(hc.url)) {
            errors.push("process.health_check.url is required when type is 'http'");
          } else if (!isLoopbackUrl(hc.url)) {
            errors.push(
              `[RED-LINE] process.health_check.url (${JSON.stringify(hc.url)}) must target 127.0.0.1 or localhost`
            );
          }
        }
        if (hc.type === "tcp") {
          if (!Number.isInteger(hc.port) || hc.port <= 0 || hc.port > 65535) {
            errors.push("process.health_check.port must be an integer in 1..65535 when type is 'tcp'");
          }
        }
      }
    }
  }

  // cli_wrappers
  if (m.cli_wrappers !== undefined) {
    if (!Array.isArray(m.cli_wrappers)) {
      errors.push("cli_wrappers must be an array");
    } else {
      const names = new Set();
      m.cli_wrappers.forEach((w, idx) => {
        if (!isPlainObject(w)) {
          errors.push(`cli_wrappers[${idx}] must be an object`);
          return;
        }
        if (typeof w.name !== "string" || !CLI_WRAPPER_NAME_RE.test(w.name)) {
          errors.push(`cli_wrappers[${idx}].name (${JSON.stringify(w.name)}) is invalid`);
        } else if (names.has(w.name)) {
          errors.push(`duplicate cli_wrappers name: ${w.name}`);
        } else {
          names.add(w.name);
        }
        if (!Array.isArray(w.exec) || w.exec.length === 0 || !isNonEmptyString(w.exec[0])) {
          errors.push(`cli_wrappers[${idx}] (${w.name}) requires non-empty exec array`);
        }
        if (w.env !== undefined) {
          if (!isPlainObject(w.env)) {
            errors.push(`cli_wrappers[${idx}].env must be an object`);
          } else {
            for (const [k, v] of Object.entries(w.env)) {
              if (!ENV_VAR_NAME_RE.test(k)) {
                errors.push(`cli_wrappers[${idx}] (${w.name}) has invalid env key ${JSON.stringify(k)}`);
              }
              if (typeof v !== "string") {
                errors.push(`cli_wrappers[${idx}] (${w.name}).env[${JSON.stringify(k)}] must be a string`);
              }
            }
          }
        }
      });
    }
  }

  // ui
  if (m.ui !== undefined) {
    if (!isPlainObject(m.ui)) {
      errors.push("ui must be an object");
    } else {
      if (m.ui.has_web_ui !== undefined && typeof m.ui.has_web_ui !== "boolean") {
        errors.push("ui.has_web_ui must be a boolean");
      }
      if (m.ui.has_web_ui) {
        if (!isNonEmptyString(m.ui.web_entry)) {
          errors.push("ui.web_entry is required when ui.has_web_ui is true");
        } else if (!isLoopbackUrl(m.ui.web_entry)) {
          errors.push(
            `[RED-LINE] ui.web_entry (${JSON.stringify(m.ui.web_entry)}) must target 127.0.0.1 or localhost`
          );
        }
      } else if (isNonEmptyString(m.ui.web_entry) && !isLoopbackUrl(m.ui.web_entry)) {
        errors.push(
          `[RED-LINE] ui.web_entry (${JSON.stringify(m.ui.web_entry)}) must target 127.0.0.1 or localhost`
        );
      }
      if (m.ui.theme_color !== undefined && m.ui.theme_color !== "" && !HEX_COLOR_RE.test(m.ui.theme_color)) {
        errors.push(`ui.theme_color (${JSON.stringify(m.ui.theme_color)}) must be a hex color like #1A73E8`);
      }
    }
  }

  // config
  if (m.config !== undefined && m.config !== null) {
    if (!isPlainObject(m.config)) {
      errors.push("config must be an object");
    } else {
      const c = m.config;
      const fieldKeys = new Set();
      if (c.fields !== undefined) {
        if (!Array.isArray(c.fields)) {
          errors.push("config.fields must be an array");
        } else {
          c.fields.forEach((f, idx) => {
            if (!isPlainObject(f)) {
              errors.push(`config.fields[${idx}] must be an object`);
              return;
            }
            if (!isNonEmptyString(f.key)) {
              errors.push(`config.fields[${idx}].key is required`);
            } else {
              if (fieldKeys.has(f.key)) {
                errors.push(`duplicate config field key: ${f.key}`);
              }
              fieldKeys.add(f.key);

              // Red-line scan on field key
              const keyLower = f.key.toLowerCase();
              if (FORBIDDEN_FIELD_KEYS_EXACT.has(keyLower)) {
                errors.push(`[RED-LINE] config field key ${JSON.stringify(f.key)} is banned (proxy/LAN/BasicAuth)`);
              }
              for (const bad of FORBIDDEN_FIELD_KEY_SUBSTRINGS) {
                if (keyLower.includes(bad)) {
                  errors.push(
                    `[RED-LINE] config field key ${JSON.stringify(f.key)} matches banned pattern ${JSON.stringify(bad)}`
                  );
                }
              }
            }
            if (!isNonEmptyString(f.label)) {
              errors.push(`config.fields[${idx}].label is required`);
            }
            if (!VALID_CONFIG_FIELD_TYPES.has(f.type)) {
              errors.push(`config field ${JSON.stringify(f.key)} has unsupported type ${JSON.stringify(f.type)}`);
            }
            if (f.min !== undefined && f.max !== undefined && f.min > f.max) {
              errors.push(`config field ${JSON.stringify(f.key)} min (${f.min}) > max (${f.max})`);
            }
            validateConfigTarget(f.target, `config.fields[${idx}] (${f.key}).target`, errors);

            // Red-line scan on target path
            if (isPlainObject(f.target) && typeof f.target.path === "string") {
              const targetPathLower = f.target.path.trim().toLowerCase();
              if (FORBIDDEN_TARGET_PATHS_LOWER.has(targetPathLower)) {
                errors.push(
                  `[RED-LINE] config field ${JSON.stringify(f.key)} targets banned path ${JSON.stringify(f.target.path)}`
                );
              }
            }
          });
        }
      }

      if (isNonEmptyString(c.port_field) && !fieldKeys.has(c.port_field)) {
        errors.push(`config.port_field (${JSON.stringify(c.port_field)}) does not match any declared field`);
      }
      if (c.port_env_vars !== undefined) {
        if (!Array.isArray(c.port_env_vars)) {
          errors.push("config.port_env_vars must be an array");
        } else {
          c.port_env_vars.forEach((v, idx) => {
            if (typeof v !== "string" || !ENV_VAR_NAME_RE.test(v)) {
              errors.push(`config.port_env_vars[${idx}] (${JSON.stringify(v)}) is not a valid env var name`);
            }
          });
        }
      }

      if (c.presets !== undefined) {
        if (!Array.isArray(c.presets)) {
          errors.push("config.presets must be an array");
        } else {
          const presetIds = new Set();
          c.presets.forEach((p, idx) => {
            if (!isPlainObject(p)) {
              errors.push(`config.presets[${idx}] must be an object`);
              return;
            }
            if (!isNonEmptyString(p.id)) {
              errors.push(`config.presets[${idx}].id is required`);
            } else {
              if (presetIds.has(p.id)) errors.push(`duplicate config preset id: ${p.id}`);
              presetIds.add(p.id);
              if (FORBIDDEN_PRESET_IDS.has(p.id.toLowerCase())) {
                errors.push(`[RED-LINE] config preset id ${JSON.stringify(p.id)} is banned`);
              }
            }
            if (Array.isArray(p.reset_files)) {
              p.reset_files.forEach((rf, rIdx) => {
                const err = validateRelativePath(rf, `config.presets[${idx}] (${p.id}).reset_files[${rIdx}]`);
                if (err) errors.push(err);
              });
            }
            if (Array.isArray(p.extra_values)) {
              p.extra_values.forEach((ew, eIdx) => {
                validateConfigTarget(
                  ew?.target,
                  `config.presets[${idx}] (${p.id}).extra_values[${eIdx}].target`,
                  errors
                );
              });
            }
          });
        }
      }

      if (c.actions !== undefined) {
        if (!Array.isArray(c.actions)) {
          errors.push("config.actions must be an array");
        } else {
          const actionIds = new Set();
          c.actions.forEach((a, idx) => {
            if (!isPlainObject(a)) {
              errors.push(`config.actions[${idx}] must be an object`);
              return;
            }
            if (!isNonEmptyString(a.id)) {
              errors.push(`config.actions[${idx}].id is required`);
            } else {
              if (actionIds.has(a.id)) errors.push(`duplicate config action id: ${a.id}`);
              actionIds.add(a.id);
            }
            if (a.kind !== "exec") {
              errors.push(`config.actions[${idx}] (${a.id}).kind must be 'exec'`);
            }
            if (!isNonEmptyString(a.command)) {
              errors.push(`config.actions[${idx}] (${a.id}).command is required`);
            }
            if (Array.isArray(a.prompt_fields)) {
              a.prompt_fields.forEach((pf, pfIdx) => {
                if (!isPlainObject(pf) || !isNonEmptyString(pf.key) || !VALID_PROMPT_TYPES.has(pf.type)) {
                  errors.push(`config.actions[${idx}].prompt_fields[${pfIdx}] is invalid`);
                }
              });
            }
          });
        }
      }
    }
  }

  // persistence
  if (m.persistence !== undefined) {
    if (!isPlainObject(m.persistence)) {
      errors.push("persistence must be an object");
    } else if (m.persistence.paths !== undefined) {
      if (!Array.isArray(m.persistence.paths)) {
        errors.push("persistence.paths must be an array");
      } else {
        if (m.persistence.paths.length === 0) {
          warnings.push("persistence.paths is empty; stateful apps should declare backup paths");
        }
        m.persistence.paths.forEach((p, idx) => {
          const err = validateRelativePath(p, `persistence.paths[${idx}]`);
          if (err) errors.push(err);
        });
      }
    }
  } else {
    warnings.push("persistence.paths is not declared; stateful apps should declare backup paths");
  }

  return { manifest: m, errors, warnings };
}

function runGit(args) {
  return execFileSync("git", args, {
    cwd: REPO_ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function gitRefHasFile(ref, relPath) {
  try {
    runGit(["cat-file", "-e", `${ref}:${relPath}`]);
    return true;
  } catch {
    return false;
  }
}

function gitReadFile(ref, relPath) {
  return runGit(["show", `${ref}:${relPath}`]);
}

function gitReadFileBuffer(ref, relPath) {
  return execFileSync("git", ["show", `${ref}:${relPath}`], {
    cwd: REPO_ROOT,
    stdio: ["ignore", "pipe", "pipe"],
  });
}

function checkRevisionBump(baseRef, appId, currentMeta, appDir) {
  const errors = [];
  const baseMetaRel = `apps/${appId}/meta.json`;
  const baseManifestRel = `apps/${appId}/manifest.json`;
  const baseIconRel = `apps/${appId}/icon.png`;

  if (!gitRefHasFile(baseRef, baseMetaRel)) {
    return { status: "new", baseRevision: null, changedFiles: ["manifest.json", "icon.png", "meta.json"], errors };
  }

  let baseMeta;
  try {
    baseMeta = JSON.parse(gitReadFile(baseRef, baseMetaRel));
  } catch (err) {
    return { status: "modified", baseRevision: null, changedFiles: [], errors: [`Failed to parse ${baseRef}:${baseMetaRel}: ${err.message}`] };
  }

  const changedFiles = [];
  const checkChanged = (fileName, baseRel) => {
    const curPath = path.join(appDir, fileName);
    if (!fs.existsSync(curPath)) {
      changedFiles.push(fileName);
      return;
    }
    if (!gitRefHasFile(baseRef, baseRel)) {
      changedFiles.push(fileName);
      return;
    }
    const baseBuf = gitReadFileBuffer(baseRef, baseRel);
    const curBuf = fs.readFileSync(curPath);
    if (!baseBuf.equals(curBuf)) {
      changedFiles.push(fileName);
    }
  };

  checkChanged("manifest.json", baseManifestRel);
  checkChanged("icon.png", baseIconRel);

  const assetChanged = changedFiles.length > 0;
  if (assetChanged && currentMeta && Number.isInteger(baseMeta.revision)) {
    if (currentMeta.revision <= baseMeta.revision) {
      errors.push(
        `meta.json revision must be strictly greater than ${baseRef} (${baseMeta.revision}) when ${changedFiles.join(" / ")} changed (got ${currentMeta.revision})`
      );
    }
  }

  // Also detect meta.json-only changes (e.g. listed / min_engine_version updates)
  const curMetaBuf = fs.existsSync(path.join(appDir, "meta.json"))
    ? fs.readFileSync(path.join(appDir, "meta.json"))
    : Buffer.alloc(0);
  const baseMetaBuf = gitReadFileBuffer(baseRef, baseMetaRel);
  if (!curMetaBuf.equals(baseMetaBuf)) {
    changedFiles.push("meta.json");
  }

  return {
    status: changedFiles.length > 0 ? "modified" : "unchanged",
    baseRevision: baseMeta.revision ?? null,
    changedFiles,
    errors,
  };
}

function extractDomainsFromString(text, domainsSet) {
  if (typeof text !== "string" || !text) return;
  const urlRe = /https?:\/\/([a-zA-Z0-9.-]+)(?::\d+)?(?:\/[^\s"'`<>)]*)?/g;
  let match;
  while ((match = urlRe.exec(text)) !== null) {
    const host = match[1].toLowerCase();
    if (host !== "127.0.0.1" && host !== "localhost" && host !== "dsh.invalid") {
      domainsSet.add(host);
    }
  }
}

function collectRiskInfo(appId, manifest, meta, diffInfo) {
  const domains = new Set();
  const src = manifest?.source || {};
  if (src.type === "binary_release" && isNonEmptyString(src.repo)) {
    domains.add("github.com");
    domains.add("api.github.com");
  } else if (src.type === "npm") {
    domains.add("registry.npmjs.org");
  }
  extractDomainsFromString(src.repo, domains);
  extractDomainsFromString(src.archive_url, domains);
  extractDomainsFromString(manifest?.metadata?.project_url, domains);

  const formatStep = (step) => {
    const args = Array.isArray(step.args) ? step.args : [];
    for (const a of args) {
      extractDomainsFromString(a, domains);
      if (step.action === "github_release_install") {
        domains.add("github.com");
        domains.add("api.github.com");
      }
      if (step.action === "npm_install") domains.add("registry.npmjs.org");
      if (step.action === "pip_install") domains.add("pypi.org");
    }
    if (args.length === 0) return step.action;
    const joined = args.join(" ").replace(/\s+/g, " ").trim();
    const preview = joined.length > 140 ? `${joined.slice(0, 137)}...` : joined;
    return `${step.action}: ${preview}`;
  };

  const lc = manifest?.lifecycle || {};
  const installSteps = (lc.install_steps || []).map(formatStep);
  const updateSteps = (lc.update_steps || []).map(formatStep);
  const uninstallSteps = (lc.uninstall_steps || []).map(formatStep);

  const hooks = [];
  if (isPlainObject(lc.hooks)) {
    for (const k of ["post_install", "pre_start", "post_stop", "custom_script"]) {
      if (isNonEmptyString(lc.hooks[k])) {
        extractDomainsFromString(lc.hooks[k], domains);
        const flat = lc.hooks[k].replace(/\s+/g, " ").trim();
        hooks.push(`${k}: ${flat.length > 120 ? `${flat.slice(0, 117)}...` : flat}`);
      }
    }
  }

  const processCmdRaw = manifest?.process?.command || "";
  extractDomainsFromString(processCmdRaw, domains);
  const processCmdFlat = processCmdRaw.replace(/\s+/g, " ").trim();
  const processCmd = processCmdFlat.length > 140 ? `${processCmdFlat.slice(0, 137)}...` : processCmdFlat;

  const cliWrappers = (manifest?.cli_wrappers || []).map((w) => {
    const execStr = Array.isArray(w.exec) ? w.exec.join(" ") : "";
    extractDomainsFromString(execStr, domains);
    return `${w.name} -> ${execStr}`;
  });

  const configActions = (manifest?.config?.actions || []).map((a) => {
    extractDomainsFromString(a.command, domains);
    return `${a.id}: ${a.command}`;
  });

  return {
    appId,
    name: manifest?.metadata?.name || appId,
    revision: meta?.revision ?? "?",
    baseRevision: diffInfo?.baseRevision ?? null,
    status: diffInfo?.status || "checked",
    installSteps,
    updateSteps,
    uninstallSteps,
    hooks,
    processCmd,
    cliWrappers,
    configActions,
    domains: [...domains].sort(),
  };
}

function escapeMdCell(str) {
  return String(str || "—")
    .replaceAll("|", "\\|")
    .replaceAll("\r", "")
    .replaceAll("\n", "<br>");
}

function renderListCell(items) {
  if (!items || items.length === 0) return "—";
  return items.map((s) => `\`${escapeMdCell(s.replaceAll("`", "'"))}\``).join("<br>");
}

function buildRiskSummaryMarkdown(results, opts) {
  const totalCount = results.length;
  const failedCount = results.filter((r) => r.errors.length > 0).length;
  const changed = opts.baseRef
    ? results.filter((r) => r.diffInfo && r.diffInfo.status !== "unchanged")
    : results;

  const lines = [
    "<!-- netnest-store-risk-summary -->",
    "## NetNest Store PR Review & Risk Summary",
    "",
    `- **Validation**: ${failedCount === 0 ? `✅ PASSED (${totalCount}/${totalCount} apps)` : `❌ FAILED (${failedCount}/${totalCount} apps with errors)`}`,
  ];

  if (opts.baseRef) {
    lines.push(`- **Base Ref**: \`${opts.baseRef}\` (${changed.length} changed app(s) detected)`);
  }
  lines.push("");

  if (failedCount > 0) {
    lines.push("### ❌ Validation Errors", "");
    for (const r of results) {
      if (r.errors.length === 0) continue;
      lines.push(`- **\`${r.appId}\`**`);
      for (const e of r.errors) {
        lines.push(`  - ${e}`);
      }
    }
    lines.push("");
  }

  if (changed.length === 0) {
    lines.push("_No app manifests or icons changed compared to base ref._", "");
    return lines.join("\n");
  }

  lines.push(
    "### High-Risk Commands & External Domains (30s Review Table)",
    "",
    "| App | Rev | Lifecycle Steps (`install` / `update` / `uninstall`) | Hooks | `process.command` | `cli_wrappers` | `config.actions` | External Domains |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |"
  );

  for (const r of changed) {
    const info = r.risk;
    if (!info) continue;
    const revStr =
      info.baseRevision !== null ? `r${info.baseRevision} → r${info.revision}` : `r${info.revision} (new)`;
    const stepsCombined = [
      ...info.installSteps.map((s) => `[install] ${s}`),
      ...info.updateSteps.map((s) => `[update] ${s}`),
      ...info.uninstallSteps.map((s) => `[uninstall] ${s}`),
    ];
    lines.push(
      `| **${escapeMdCell(info.appId)}**<br>${escapeMdCell(info.name)} | ${escapeMdCell(revStr)} | ${renderListCell(stepsCombined)} | ${renderListCell(info.hooks)} | ${info.processCmd ? `\`${escapeMdCell(info.processCmd.replaceAll("`", "'"))}\`` : "—"} | ${renderListCell(info.cliWrappers)} | ${renderListCell(info.configActions)} | ${renderListCell(info.domains)} |`
    );
  }

  lines.push("");
  return lines.join("\n");
}

function discoverAppDirs(targets) {
  if (!fs.existsSync(APPS_DIR)) {
    throw new Error(`apps directory not found at ${APPS_DIR}`);
  }
  if (targets.length === 0) {
    return fs
      .readdirSync(APPS_DIR, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort();
  }
  return targets.map((t) => {
    const cleaned = t.replace(/\/+$/, "");
    if (cleaned.startsWith("apps/")) return cleaned.slice("apps/".length);
    return path.basename(cleaned);
  });
}

export function validateApps(opts = {}) {
  const targets = opts.targets || [];
  const appIds = discoverAppDirs(targets);

  // Check duplicate IDs across entire apps/ directory
  const seenIds = new Map();
  const allDirs = fs
    .readdirSync(APPS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  const globalDupErrors = new Map();
  for (const dirName of allDirs) {
    const mp = path.join(APPS_DIR, dirName, "manifest.json");
    if (!fs.existsSync(mp)) continue;
    try {
      const m = JSON.parse(fs.readFileSync(mp, "utf8"));
      const id = m?.metadata?.id;
      if (typeof id === "string" && id.trim() !== "") {
        if (seenIds.has(id)) {
          const prev = seenIds.get(id);
          globalDupErrors.set(dirName, `duplicate metadata.id ${JSON.stringify(id)} (already defined in apps/${prev})`);
        } else {
          seenIds.set(id, dirName);
        }
      }
    } catch {
      // JSON parse errors will be reported per-app below
    }
  }

  const results = [];
  for (const dirName of appIds) {
    const appDir = path.join(APPS_DIR, dirName);
    const errors = [];
    const warnings = [];

    if (!fs.existsSync(appDir) || !fs.statSync(appDir).isDirectory()) {
      errors.push(`directory apps/${dirName} does not exist`);
      results.push({ appId: dirName, manifest: null, meta: null, diffInfo: null, risk: null, errors, warnings });
      continue;
    }

    if (!APP_ID_RE.test(dirName)) {
      errors.push(`directory name ${JSON.stringify(dirName)} must match ${APP_ID_RE}`);
    }
    if (globalDupErrors.has(dirName)) {
      errors.push(globalDupErrors.get(dirName));
    }

    const { manifest, errors: mErrors, warnings: mWarnings } = validateManifest(
      dirName,
      path.join(appDir, "manifest.json")
    );
    errors.push(...mErrors);
    warnings.push(...mWarnings);

    const { meta, errors: metaErrors } = validateMetaJson(path.join(appDir, "meta.json"));
    errors.push(...metaErrors);

    const iconErrors = validatePngIcon(path.join(appDir, "icon.png"));
    errors.push(...iconErrors);

    let diffInfo = null;
    if (opts.baseRef) {
      diffInfo = checkRevisionBump(opts.baseRef, dirName, meta, appDir);
      errors.push(...diffInfo.errors);
    }

    const risk = manifest ? collectRiskInfo(dirName, manifest, meta, diffInfo) : null;
    results.push({ appId: dirName, manifest, meta, diffInfo, risk, errors, warnings });
  }

  return results;
}

function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    process.exit(2);
  }

  const results = validateApps(opts);
  if (results.length === 0) {
    console.error("No apps found under apps/");
    process.exit(1);
  }

  let failed = 0;
  for (const r of results) {
    if (r.errors.length === 0) {
      const revTag = r.meta ? `r${r.meta.revision}` : "";
      console.log(`✔ ${r.appId} (${revTag}) OK`);
    } else {
      failed++;
      console.error(`✖ ${r.appId}: ${r.errors.length} error(s)`);
      for (const e of r.errors) {
        console.error(`    - ${e}`);
      }
    }
    for (const w of r.warnings) {
      console.warn(`    ! warning: ${w}`);
    }
  }

  if (opts.riskSummaryPath) {
    const md = buildRiskSummaryMarkdown(results, opts);
    fs.mkdirSync(path.dirname(path.resolve(opts.riskSummaryPath)), { recursive: true });
    fs.writeFileSync(opts.riskSummaryPath, md, "utf8");
    console.log(`Wrote PR risk summary to ${opts.riskSummaryPath}`);
  }

  console.log(`\nValidated ${results.length} app(s): ${results.length - failed} passed, ${failed} failed.`);
  if (failed > 0) {
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
