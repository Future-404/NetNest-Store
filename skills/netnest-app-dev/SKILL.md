---
name: netnest-app-dev
description: >-
  Port any open-source self-hosted Web app to NetNest Store: research upstream
  distribution (GitHub Release / npm / git / Python), select a starter template,
  author a compliant declarative manifest.json + 192x192 PNG icon + meta.json,
  enforce security red lines, run scripts/validate.mjs, and package for local
  import (.nnapp.zip) or Pull Request submission.
---

# NetNest Local App Porting Skill (`netnest-app-dev`)

Use this skill whenever porting an open-source self-hosted Web application to run inside NetNest's built-in Android Linux (Debian PRoot) environment, or updating an existing app recipe in `Future-404/NetNest-Store`.

---

## 1. Suitability Check (Before Writing Any File)

Confirm the target project belongs in the NetNest local Linux store:
- **Good fit**: self-hosted open-source apps requiring a persistent backend process, SQLite / local filesystem / workspace, Python `.venv`, Node.js runtime, native Go/Rust binary, or per-user credentials/IP (e.g., AI gateways, note apps, RSS readers, chat frontends, coding agents, file sync tools).
- **Poor fit**: pure static frontend websites or stateless online tools (those should be added directly in NetNest as PWAs), or services requiring root kernel modules / Docker daemon / systemd (PRoot is unprivileged userspace Linux without systemd or Docker).
- **Architecture requirement**: Must support Linux `arm64` (`aarch64`) at minimum, and ideally `amd64` (`x86_64`) as well. Avoid requiring heavy native C/C++/Rust compilation on-device whenever prebuilt Linux binaries or pure JS/Python packages exist.

---

## 2. Step-by-Step Porting Workflow

### Step 1: Research Upstream Distribution & Runtime

Inspect the upstream repository (README, Releases API, `package.json`, `pyproject.toml`, Dockerfile, default config files):

```bash
# Check latest GitHub Releases and exact Linux arm64/amd64 asset filenames
curl -fsSL "https://api.github.com/repos/<owner>/<repo>/releases/latest" | jq '{tag: .tag_name, assets: [.assets[].name]}'
```

Record these 7 facts before drafting `manifest.json`:
1. **App ID (`metadata.id`)**: lowercase slug matching `^[a-z0-9][a-z0-9_-]*$` (must match directory name `apps/<id>/` and must not collide with any existing app).
2. **Runtime & Source**:
   - Prebuilt Go/Rust/C single binary on GitHub Releases → `templates/binary_release.manifest.json` (`runtime.type: "binary"`, `source.type: "binary_release"`, action `github_release_install`)
   - Node.js project (`npm` package or `git` repo) → `templates/nodejs.manifest.json` (`runtime.type: "nodejs"`, `source.type: "npm"` or `"git"`)
   - Python project (`git` repo with `requirements.txt` / `pyproject.toml`) → `templates/python.manifest.json` (`runtime.type: "python"`, `source.type: "git"`, runs inside `.venv/bin/python`)
3. **Default Port & Loopback Binding**: pick a port that avoids colliding with existing apps (or document default), and ensure the process binds strictly to `127.0.0.1` (never `0.0.0.0` unless unconfigurable, and NEVER expose LAN/bind-host toggles in config UI).
4. **WebUI Entry & Health Check**: exact loopback URL (`http://127.0.0.1:<port>/...`) and lightweight health endpoint (or `tcp` health check if the HTTP root returns 401/404 before auth).
5. **Config File Format**: `.env` (`env`), `config.yaml` (`yaml`), `config.json` (`json`), or single-value file (`text`, e.g. `memory.conf` for Node.js heap limit in MB).
6. **Persistence Paths**: list all user data, databases, auth credentials, workspaces, and config files relative to `{WORK_DIR}` in `persistence.paths`.
7. **Container Caveats (PRoot)**:
   - No `systemd`, no `docker`, no privileged ports (`< 1024`).
   - Prefer `127.0.0.1` binding and disable auto-open-browser flags (`--no-open`, `-open-ui=false`, `-no-browser`, etc.).
   - Keep default memory low (`memory.conf` `1024` MB for heavy Node.js apps; `GOGC` tuning for Go apps if helpful).
   - For Node.js apps requiring Node 24+, set `runtime.version_req: ">=24.16.0"`. NetNest automatically provisions Node.js / Python + `uv` on demand.

---

### Step 2: Author `apps/<id>/manifest.json`

Copy the closest starter template from `skills/netnest-app-dev/templates/`:
- `templates/binary_release.manifest.json`
- `templates/nodejs.manifest.json`
- `templates/python.manifest.json`

#### Supported Lifecycle Step Actions
- `git_clone`: clones `source.repo` (and optional `source.branch`) into `{WORK_DIR}`.
- `git_pull`: updates existing git clone.
- `npm_install`: runs npm install inside `{WORK_DIR}` (pass e.g. `["pkg@latest", "--no-audit", "--no-fund"]` or `["--omit=dev"]`).
- `pip_install`: creates/uses `.venv` and installs Python packages (e.g. `["-r", "requirements.txt"]`).
- `github_release_install`: downloads & extracts matching GitHub Release asset natively (supports `.tar.gz`/`.tgz`, `.zip`, and raw executables). Supported `args` key-value pairs:
  - `repo=<owner>/<repo>` (defaults to `source.repo`)
  - `tag=<tag>` (defaults to `latest`)
  - `asset=<glob>` using `{arch}` (`arm64`/`amd64`) or `{uarch}` (`arm64`/`x86_64`)
  - `asset_arm64=<glob>` and `asset_amd64=<glob>` (explicit per-arch patterns)
  - `exclude=<comma-separated substrings>` (e.g. `desktop,.deb,.appimage`)
  - `binary=<target executable name>`
  - `overwrite_files=<comma-separated relative files>` / `overwrite_dirs=<comma-separated relative dirs>` (for multi-binary archives or static asset folders updated on upgrade without wiping user data)
- `mkdir`: creates directories (supports `{WORK_DIR}`, `{APPS_DIR}`, `{DATA_DIR}`, `{APP_ID}`).
- `copy`: copies `[src, dest]`.
- `shell`: shell escape hatch executed inside `{WORK_DIR}` — keep concise, idempotent (`[ -f .env ] || ...`), and never wipe user data on reinstall/update.

#### Declarative Config Best Practices (`config`)
- Always wire `"port_field": "port"` (and `"port_env_vars"` if the app reads port from env vars like `PORT`).
- For `.env` `LISTEN_ADDR=127.0.0.1:<port>`, use a `number` field with:
  ```json
  "target": {
    "file": ".env",
    "format": "env",
    "path": "LISTEN_ADDR",
    "value_prefix": "127.0.0.1:"
  }
  ```
- Layer fields cleanly:
  - Core everyday fields: `"advanced": false` (port, API key, core switches).
  - Infrequent / debugging fields: `"advanced": true` (log level, concurrency, memory limit).
- Include a `"reset"` preset with `"style": "warning"` and a clear `"confirm_message"` stating that only configuration files are reset and user data is preserved.
- Optional `cli_wrappers`: expose container CLIs at `/usr/local/bin/<name>` while the app is installed (and clean them up in `uninstall_steps` if desired).
- Optional `config.actions`: declare safe operational commands (`"kind": "exec"`), using `"prompt_fields"` whose values are injected as `$NETNEST_ARG_<UPPER_KEY>`.

---

### Step 3: Mandatory Security & Product Red Lines

Violating ANY of these will fail `scripts/validate.mjs` and PR CI:

1. **Loopback Only**: `ui.web_entry` and `process.health_check.url` MUST target `127.0.0.1` or `localhost`.
2. **NO Proxy / LAN / Whitelist / Basic Auth Configs**:
   - NEVER add config fields for HTTP/SOCKS proxies (`proxy`, `http_proxy`, `request_proxy_url`, etc.) — NetNest users use Android per-app proxy tools.
   - NEVER add config fields or presets for LAN exposure (`lan`, `listen`, `bind_host`, `allow_remote`, `server.host`), IP whitelists (`whitelist`), tunnels (`tunnel`), or HTTP Basic Auth (`basic_auth`).
3. **No Path Escape**: Every `config` target `file`, preset `reset_files` entry, and `persistence.paths` entry MUST be a relative path inside `{WORK_DIR}` with NO leading `/` or `\` and NO `..` traversal.
4. **No Obfuscated or Untrusted Downloads**: Download only from official upstream repositories, GitHub Releases, npm, or PyPI. Avoid `curl | sh` installers from unverified third-party domains.
5. **Preserve User Data**: `update_steps` and `reset` presets MUST NEVER delete user databases, auth folders, workspaces, or chat history.

---

### Step 4: Prepare `icon.png` and `meta.json`

1. **`icon.png`**: Fetch the official upstream logo/favicon and convert to **`192×192`, 8-bit RGB (or RGBA), non-interlaced PNG, `<= 256 KB`**:
   ```bash
   # Example using ImageMagick or Python Pillow
   python3 -c '
   from PIL import Image
   im = Image.open("raw_logo.png").convert("RGB").resize((192, 192), Image.Resampling.LANCZOS)
   im.save("apps/<id>/icon.png", format="PNG", optimize=True)
   '
   ```
2. **`meta.json`**:
   ```json
   {
     "revision": 1,
     "min_engine_version": "1.0.0",
     "listed": true
   }
   ```
   - For a **new app**: set `"revision": 1`.
   - For an **existing app update**: whenever `manifest.json` or `icon.png` changes, you MUST strictly increment `"revision"` (e.g., `1` → `2`).

---

### Step 5: Validate Locally (Zero Dependencies, Node 18+)

```bash
# Validate your app
node scripts/validate.mjs apps/<id>

# Validate all apps and preview the PR risk summary table
node scripts/validate.mjs --base-ref origin/main --risk-summary /tmp/risk-summary.md
```

Fix every reported error before testing on device or opening a PR.

---

### Step 6: Test on Device (Custom App Import) & Optional PR

#### Local Verification (or Private Personal Use)
Package `manifest.json` and `icon.png` at the archive root as `<id>.nnapp.zip`:
```bash
(cd "apps/<id>" && zip -9 "../../<id>.nnapp.zip" manifest.json icon.png)
```
In NetNest on Android:
1. Open the **Linux Environment → App Store** screen.
2. Open the top-right overflow menu → **「导入自定义应用」** and select `<id>.nnapp.zip` (or raw `manifest.json`).
3. Review the risk preview dialog and confirm import.
4. Install, start, verify WebUI opens cleanly, test modifying a declarative config field and restarting, and verify the `reset` preset preserves data.

> Note: If the recipe is strictly for personal use, you can stop here — custom apps work permanently without submitting a PR.

#### Submitting a Pull Request to the Official Store
1. Ensure `apps/<id>/` contains only `manifest.json`, `icon.png`, `meta.json` (and optional `README.md`).
2. Confirm `node scripts/validate.mjs --base-ref origin/main` exits with `0`.
3. Open a PR against `main`. CI will validate all checks and post a 30-second risk summary comment listing all lifecycle commands, hooks, process command, CLI wrappers, actions, and external download domains for fast maintainer review.
