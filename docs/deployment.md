# Deployment

English | [中文](deployment.zh-CN.md)

The backend's web listener binds only to `127.0.0.1`, using port `3010` by default. To access it from
another device, put it behind an HTTPS reverse proxy or a private-network entry point. Do not expose
the Node.js listener directly to a local network or the public internet.

The `deploy/` directory contains generic systemd and launchd examples whose values are all
`__PLACEHOLDERS__`. They are starting points rather than production configurations. Each deployment
environment manages its own service name, account, paths, port mapping, and network entry point.
Do not commit completed configuration files.

## 1. Prerequisites

- Node.js 24 or later
- A project root directory: when creating a group, its working directory is selected from the
  immediate subdirectories of this root
- At least one supported AI CLI installed: Claude Code, Codex, Grok, Pi, Cursor,
  Antigravity, Kimi Code, Kiro CLI, or OpenCode. Sign in as required by the selected provider. Pi also requires its permission extension,
  `pi-minimal-permission-system`, installed through Pi's package manager so lanting can route tool
  confirmations to the web interface.
  Cursor uses the Cursor Agent CLI; install it according to Cursor's documentation and sign in with
  `cursor-agent login`. lanting does not select a Cursor model and uses Cursor's current default.
  Antigravity uses Google's Antigravity ACP Server (`agy_acp_server.par`); install it according to
  Google's documentation. It has no separate login command, so follow section 7. lanting can select
  Antigravity's model and thinking level and display context usage and Gemini quota limits. ACP
  Server only returns its model list and `/usage` quota report from an open session, so lanting
  keeps one resident ACP Server process with a single empty Antigravity session, saves its id under
  `DATA_DIR/agents/antigravity/`, and reuses it for model lookups and quota queries. lanting cannot
  compact Antigravity's context and does not delete Antigravity's saved session when a group is
  permanently deleted.
  For Kimi Code, install Git and a CLI with Kimi Agent Protocol (KAP) 1.0.0 support. Run
  `kimi login` as the account that runs lanting. On first use, lanting starts its own
  `kimi web` service on a random loopback port. Groups share it until shutdown, each with
  a separate session. Direct and proxied requests use separate processes only when both
  routes are used. Model lookups also count as use.
  New sessions append the group rules to Kimi's system prompt. The workspace must be writable.
  The rules remain in plaintext in `.kimi-code/agents/lanting-*.md`, even after group deletion.
  Identical rules reuse the same file. In Git repositories lanting adds a local exclusion
  to `info/exclude`. It leaves `.gitignore` unchanged.
  lanting supports model and thinking level selection, manual context compaction and native
  session deletion. The usage row shows session context usage, the percentages remaining in
  the five-hour and monthly plan limits, and reset times when available. Context usage remains
  visible if the quota lookup fails. Existing ACP sessions are not migrated. Start a new group for KAP.
  Install Kiro CLI using the [official installation instructions](https://kiro.dev/docs/getting-started/installation/)
  and run `kiro-cli login` as the account that runs lanting. lanting starts
  `kiro-cli acp --agent-engine v3` and supports only the v3 engine, with Default (`vibe`) mode fixed.
  It uses the CLI's existing login and reads the account's `~/.kiro` configuration and project
  configuration normally. lanting supports model and reasoning effort selection, tool approvals,
  context and account credit usage, and deletion of saved sessions, but not manual context
  compaction. lanting keeps one resident Kiro ACP process for account usage queries.
  Content collection is disabled for every lanting session. Optionally disable content sharing for
  other CLI sessions too with
  `kiro-cli settings codeWhisperer.shareCodeWhispererContentWithAWS false`;
  this setting name comes from `kiro-cli settings list --all`.
  OpenCode uses `opencode acp` and its own permission configuration determines which actions require
  approval. lanting supports model and reasoning effort selection, context usage, and native session
  deletion, but not compaction. It closes the process after each turn; unfinished background
  subagents stop.
- A random login token of at least 32 characters
- To upload attachments and deliver files, [ai-remote-upload](https://github.com/lizzyhague/ai-remote-upload) running
  under the same system account, at a version that recognizes `lanting` as a caller and supports retrieving attachment bytes by ID.
  lanting works without it, but attachment uploads and file deliveries are unavailable.

## 2. Install and configure

```bash
npm ci
cp deploy/lanting.env.example .env
cp config.example.json config.json
chmod 600 .env config.json
```

Edit `.env` and set at least the login token. The available environment variables are:

| Variable | Purpose |
| --- | --- |
| `ACCESS_TOKEN` | Browser login credential; must be at least 32 characters |
| `PORT` | Listening port; defaults to `3010` |
| `CONFIG_PATH` | Path to the JSON configuration; defaults to `./config.json` |
| `DATA_DIR` | Directory for groups, transcripts, settings, and state kept by CLI integrations; defaults to `./data` |
| `AI_REMOTE_UPLOAD_SOCKET` | Unix socket for ai-remote-upload; defaults to `~/.local/share/ai-remote/upload.sock` |
| `AI_REMOTE_UPLOAD_ROOT` | Storage directory for ai-remote-upload; used when deriving the default `blobs` directory passed to Antigravity (defaults to `${XDG_DATA_HOME:-~/.local/share}/ai-remote/uploads`) |
| `LANTING_EXPORT_SOCKET` | Local read-only export socket; defaults to `${XDG_DATA_HOME:-~/.local/share}/ai-remote/lanting-export.sock`; `off` disables the listener |
| `WS_COMPRESSION` | WebSocket compression, enabled by default; `1`/`true`/`on` enables it and `0`/`false`/`off` disables it; other values prevent startup |
| `ALLOWED_ORIGINS` | Additional allowed browser origins, separated by commas |
| `FRAME_ANCESTORS` | Exact HTTP(S) origins allowed to embed lanting, comma-separated; unset or empty forbids embedding. No paths, credentials, wildcards or CSP keywords. Invalid values stop startup. Restart after changing. |

To embed lanting in a trusted shell, set a deployment-local value such as `FRAME_ANCESTORS=https://shell.example.com:9443`. Use origins only, without even a trailing slash; multiple origins may be separated by commas and surrounding spaces. Hosts and default ports are normalized and duplicates removed. This setting changes the static pages' CSP `frame-ancestors` directive only; login/API/WebSocket Origin checks and the `/raw` and `/deliveries/...` sandboxes remain unchanged. Only allow shell origins you control: pages served from those origins can frame the signed-in UI. Keep real deployment values out of Git.

Group views initially load the latest 40 entries, with a 512 KiB soft budget per history page. Earlier entries load on demand; a single oversized entry is kept whole. Full stored transcripts and exports are unaffected. Connections use 30-second heartbeat probes and tolerate three unanswered probes. Returning to the foreground probes stale connections and immediately reconnects when needed.

`config.json` defines the project root and the path to each AI CLI:

```json
{
  "projectRoot": "/absolute/path/to/projects",
  "agents": {
    "claude": { "executable": "/absolute/path/to/claude" },
    "codex": { "executable": "/absolute/path/to/codex" },
    "grok": { "executable": "/absolute/path/to/grok" },
    "pi": { "executable": "/absolute/path/to/pi" },
    "cursor": { "executable": "/absolute/path/to/cursor-agent" },
    "antigravity": { "executable": "/absolute/path/to/agy_acp_server.par" },
    "kimi": { "executable": "/absolute/path/to/kimi" },
    "kiro": { "executable": "/absolute/path/to/kiro-cli" },
    "opencode": { "executable": "/absolute/path/to/opencode" }
  }
}
```

The `agents` object determines which CLI types are available on this machine. Types that are not
listed appear unavailable in Settings. Paths may start with `~/`.

For `antigravity`, lanting automatically passes `projectRoot`, `~/preview`, and the shared
ai-remote-upload `blobs` directory as additional workspace roots on every group session so its
built-in file tools can read attachments, write previews, and access sibling repositories. To allow
more directories, set an optional `additionalDirectories` array of existing directory paths under
`agents.antigravity` (paths may start with `~/`, and `/` is not allowed).

Manage the AIs that can join groups in the web interface's Settings page. Each AI has one CLI type
and one primary color, and multiple AIs may use the same CLI type. On first startup, lanting creates
one AI for each CLI configured in `config.json`; it does not add more automatically afterward.

`.env`, `config.json`, and `data/` contain local data and must not be committed.

### Read-only conversation export

lanting offers a separate HTTP API over a Unix socket for local tools running under the same system
account. The socket directory has mode `0700` and the socket has mode `0600`; access is controlled by
filesystem permissions. These routes are separate from the browser's HTTP and WebSocket entry points.

The listener starts by default, but conversation export is denied by default, including for existing
data without export settings. In Settings, use the **Conversation export** tab to choose the overall
Allow/Deny default and a Follow default/Allow/Deny rule for each current project directory. In a group,
use **+ → Conversation export** to choose Follow directory/Allow/Deny. A group's explicit choice takes
precedence over its directory rule, which takes precedence over the overall default. Changing the
overall default preserves explicit directory choices. Archived groups remain exportable when allowed;
groups in trash or being permanently deleted are excluded.

Directory rules use real paths relative to the project root: symbolic links to the same directory
share one rule, and links to nested directories appear as paths such as `beta/nested`.

The API provides:

- `GET /v1/groups`: currently allowed groups and metadata, including the last chat message's sequence
  and time;
- `GET /v1/groups/:groupId/messages?afterSeq=0&limit=200`: incremental user messages and AI replies,
  including completed/interrupted/failed reply status, with system notices filtered out;
- `GET` or `HEAD /v1/groups/:groupId/attachments/:attachmentId`: on-demand attachment bytes through
  ai-remote-upload. Each attachment includes both its local storage `path` (for same-account local
  tools) and a `contentPath` relative to this socket API; reads check the current group policy and
  lifecycle.

`LANTING_EXPORT_SOCKET` overrides the path; `~` is expanded. Otherwise the path uses `XDG_DATA_HOME`
when nonempty, or `~/.local/share`. Set `LANTING_EXPORT_SOCKET=off` to disable the listener. Multiple
instances under one account need different socket paths, or export disabled on the additional
instances. Restart after changing this environment variable.

If the socket directory does not exist, lanting creates it with mode `0700`. An existing directory's
permissions are left unchanged. It must be a real directory (not a symbolic link), owned by the
current user, with no group or other permissions; otherwise lanting refuses to start. For a custom
socket path, use a private subdirectory rather than a shared directory such as `/tmp` itself.

## 3. Run in the foreground once

The application does not load `.env` itself. Export its values before an interactive test:

```bash
set -a
. ./.env
set +a
npm start
```

Once ready, the health check should return `{"status":"ok"}`:

```bash
curl --fail --silent --show-error http://127.0.0.1:3010/healthz
```

Use the configured port if you changed `PORT`.

## 4. Run as a service

Use systemd on Linux and launchd on macOS. With either service manager, explicitly set:

- the repository root as the working directory;
- `HOME`, the complete `PATH`, and the environment variables above;
- the command to run `src/server/main.ts` directly with Node.js;
- a restart policy for unexpected exits; and
- enough time for a clean shutdown after `SIGTERM` (the examples use 15 seconds).

### Linux / systemd

Start with `deploy/lanting.service.example`. Replace `__RUN_USER__`, `__RUN_GROUP__`, `__APP_DIR__`,
`__RUN_HOME__`, `__RUNTIME_PATH__`, `__ENV_FILE__`, and `__NODE_BIN__` with values for the target
host, then install the file in the systemd unit directory. `__RUNTIME_PATH__` must contain the full
path because a service does not inherit the interactive shell's `PATH`.

### macOS / launchd

Start with `deploy/launchd/lanting.plist.example`. It defines a system LaunchDaemon that runs as an
unprivileged service account through `UserName` and `GroupName`. In addition to the placeholders
above, replace `__LANTING_SERVICE_LABEL__` and `__LOG_DIR__`. Both the Node.js executable and source
entry point in `ProgramArguments` must use absolute paths.

## 5. Update

Node.js runs the `.ts` files directly, so there is no build step. Restart the service after updating
the source, then refresh the page.

When serving the page, the server generates versioned script and stylesheet URLs in
`public/.web-assets/`. The service account must be able to write to this Git-ignored directory.
Register new frontend files in the static-file allowlist in `src/server/http-server.ts`, then restart
the backend.

## 6. Add a CLI

After installing and signing in to a new CLI, add its path to `config.json`, for example:

```json
"codex": { "executable": "/absolute/path/to/codex" }
```

`config.json` is read only at startup. Restart lanting after editing it. The CLI type then becomes
available in Settings, where you can add an AI or assign it to an existing AI.

If you remove a CLI type from `config.json` and restart, AIs that use it appear incomplete in
Settings and cannot join new groups. Calling one in an existing group produces an error explaining
that it is unavailable.

## 7. Sign in to Antigravity ACP Server

ACP Server uses the login state in the service account's home directory. lanting does not initiate
login or read the credentials. Before deployment, sign in on the server as the same system account
that will run lanting.

ACP Server has no separate login command, so an ACP client must initiate the process:

1. On Linux, start `agy_acp_server.par --uid=`; without this flag, it tries to switch user groups and may exit.
   On macOS, start `agy_acp_server.par` without the flag.
   It reads newline-delimited JSON-RPC 2.0 messages from stdin and writes them to stdout.
2. Send `initialize`, then `authenticate` with `methodId` set to `oauth-personal` for a personal
   Google account.
3. The authorization URL is printed to stderr in the form
   `Open the following link to authenticate the ACP server: <URL>`. Keep the process running until
   authorization finishes. The login attempt expires after about five minutes.

After authorization, the browser redirects to `127.0.0.1:<callback-port>` on the server. The port is
random each time; use the port in the authorization URL's `redirect_uri`. Complete the flow in one
of two ways:

- Open the authorization URL in a browser on the server, such as through a remote desktop session.
- If the server has no graphical environment, forward the callback port from another computer to
  the same port on the server with
  `ssh -L <callback-port>:127.0.0.1:<callback-port> user@server`, then open the authorization URL in
  that computer's browser.

If the login expires and ACP Server cannot refresh it, Antigravity's turn in a group fails with a
message asking you to sign in again. Repeat the steps above; lanting does not need to be restarted.

### Per-member proxy selection

Configure `HTTP_PROXY`, `HTTPS_PROXY` and/or `ALL_PROXY` (or their lowercase forms) in the
service environment to make **Use proxy** available in member settings. Without a nonempty
proxy variable, that option is disabled and new groups use direct connections.

The **Direct / Use proxy** radio buttons below Permission apply only to newly created groups.
Each group saves its own copy of the choice. Direct removes the standard uppercase and lowercase
proxy variables, including `NO_PROXY`, from CLI subprocess environments. Use proxy inherits the
deployment environment; it does not override a CLI's own proxy configuration. CLI tools inherit
that same environment. Groups saved before this option existed retain their previous inherited
environment behavior. For members without a saved choice, new groups default to using the
configured deployment proxy, if available.

## 8. Known limitations

### Codex sandboxed permissions on Ubuntu

This limitation comes from Codex's Linux sandbox and the host system, not from lanting. Codex
behaves the same way when run outside lanting. lanting passes the selected permission to Codex and
does not add a sandbox of its own.

On Ubuntu systems where AppArmor restricts unprivileged user namespaces
(`kernel.apparmor_restrict_unprivileged_userns = 1`), Codex's sandbox may fail to start. Under
**Read only** or **Auto (can edit the project)**, every command then fails before it runs, including
read-only ones, with an error such as:

```text
bwrap: loopback: Failed RTM_NEWADDR: Operation not permitted
```

**Full access** does not use the sandbox and is not affected.

Possible fix (not verified by this project): the Linux prerequisites in Codex's
[sandboxing documentation](https://learn.chatgpt.com/codex/sandboxing) describe installing the
distribution's `bubblewrap` package and, on Ubuntu 24.04, loading the `bwrap-userns-restrict`
AppArmor profile. These steps change system-wide security settings and require root. Follow the
current Codex documentation instead of copying commands from here.

Do not write an AppArmor rule that exempts the `bwrap` bundled with Codex. It is stored in a
directory the user account can write to, so such a rule effectively lifts the restriction for
anything running as that account.
