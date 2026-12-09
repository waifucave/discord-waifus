# Remote Access

How Remote Access behaves for the owner: opening the host's dashboard from another device over an
authenticated direct peer connection. Code: `src/remote/`, `src/backend/remoteAccess/`,
`src/api/remoteAccess.ts`, `src/frontend/remote-shell/`. Setup steps for people are below and in
`docs/assistant-kb/remote-access.md` (the dashboard assistant's copy).

## Setting it up

The **host** is the computer running your waifus; the **remote** is the one you manage it from.
Install the current package on both (`npm install -g @waifucave/discord-waifus@latest`).

1. On the host, `waifus start` (or `waifus restart` after an update) and open
   `http://127.0.0.1:3888` (or its configured port).
2. **Settings → Remote Access → Start activation**, then **Open activation page**; complete the
   browser verification and come back. Activation registers this installation with the
   coordinator; it doesn't trust any device yet.
3. **Enable remote access**, wait for the helper to be ready, then **Create invitation**. Keep the
   invitation private; copy its full token or the manual short code.
4. On the remote, run `waifus remote`. If that installation isn't active yet, choose **Prepare
   activation → Continue activation in a new tab**, verify, and come back.
5. Paste the host's invitation in **Full token**, or choose **Short code** and type it, then
   **Begin pairing**.
6. Compare the safety phrase and host identity on both dashboards, and approve the request on the
   host only if they match. This gives the remote device full management of that host.
7. On the remote, choose the remembered host and **Connect**: its dashboard shows the host's waifus
   and rooms, not the remote computer's own data.

Later, `waifus remote` connects to the last selected (or only) host and opens its dashboard
directly (see the connection timeline below); running it again reopens a browser window without
stopping the gateway. `waifus remote --setup` is for activation, pairing or choosing another host.
The host must stay running and awake; **Trusted devices** on the host revokes a device.
`waifus start` and `waifus remote` are separate processes and can run side by side;
`waifus remote stop` stops only the gateway. Pairings belong to their data root, so an isolated test
installation grants nothing on your normal one. Remote management can't stop or restart the host
process: use the host for `waifus stop` and `waifus restart`.

**A host you can't sit at**: with SSH access, forward its loopback dashboard to the same free port
on the remote (`ssh -N -L 127.0.0.1:3888:127.0.0.1:3888 user@host`), keep that terminal open and use
`http://127.0.0.1:3888` on the remote for the host-side steps (that page is the forwarded host, not a
local install; port 3888 must be free locally, and don't stop an unrelated server for it). SSH is
only a setup aid, never the management transport; close it with Ctrl-C after pairing. On macOS a
locked login keychain can stop the helper from starting: unlock it locally, or run
`ssh -t user@host 'security unlock-keychain'` and type the keychain password interactively (never in
a command, chat or file), then refresh Remote Access. On macOS, ordinary detached `waifus start`
and `waifus restart` invoked over SSH with Remote Access enabled hand off startup to the existing
same-user desktop session when available, so the native helper uses its unlocked login keychain.
The handoff is transient and does not copy SSH credentials or change Keychain permissions. If no
desktop session is available, the host still starts normally with a warning; Remote Access may need
the keychain unlocked. An explicit `--foreground` run remains in its invoking session.

The remote downloads and verifies the host's exact dashboard build, so different app versions work
together when their signed protocols are compatible. The waiting page polls verified-build readiness,
not just transport connectivity, and retries failed downloads in the background at a bounded cadence.
It reloads only after the complete build verifies; if the host reports a changed pinned bundle after
an update, the page tells the owner to restart the host rather than flickering. Without a usable direct path (for example both
networks block UDP) the connection stays offline instead of falling back to a relay.

**Validation so far**: native installation, signature, credential storage, IPC and cold-restart
checks on all five targets, and live-network acceptance on two Macs. Windows and Linux networking,
network switching and suspend/resume are not live-validated yet, and there has been no 24-hour soak;
passing native CI doesn't establish those.

## The helper

- A signed native child process, `ts-connect`. The host supervises one when Remote Access is enabled;
  `waifus remote` (the remote gateway, no Discord runtime) supervises its own.
- Pinned exactly to **0.1.18** for the five targets (macOS ARM64, Windows x64/ARM64, Linux x64/ARM64)
  in `package.json` `optionalDependencies`. The trust window in `src/remote/helperReleaseTrust.ts`
  covers release sequences 13–19 (0.1.12–0.1.18). Intel macOS and Linux ARMv7 are not supported and
  never fall back.
- **NAT address pool (0.1.17):** remembers the NAT's public address pool (an address counts only when at
  least 2 STUN destinations confirm it), uses short-lived learning sockets, asks 7 STUN services from 6
  operators (Cloudflare, Google, Twilio, Nextcloud, sipgate, BlackBerry), and ranks the candidates it
  currently observes first. Still direct only.
- **Direct UDP port (0.1.18):** one port per pairing and role in 41642–44999 (below the OS ephemeral
  ranges and next to Tailscale's 41641), because some networks drop outbound UDP to high destination
  ports (one measured cut-off: above 45395). A busy port walks the next 15 ports of the range, then falls
  back to a random port. The first start after an upgrade announces the new port once.
- Before launch it is verified fail-closed (`src/remote/helperBinary.ts`): package inventory (no
  links), Ed25519-signed manifest, binary and notices hashes, target metadata, embedded build info
  (5 s probe), and `remote-compatibility.json` (the app's version; helper ≥ 0.1.18, < 0.2.0, release
  sequence ≥ 19; protocol majors; six required capabilities). Errors: `helper_missing`,
  `helper_signature_invalid`, `helper_incompatible`, `unsupported_platform`.
- A missing or invalid helper never stops the host from booting; Remote Access is then unavailable.
- **Supervision** (`src/remote/helperSupervisor.ts`, constants in `helperTypes.ts`): restarts after
  1, 2, 5, 10, 30 s (then 30 s), ±10% jitter. After **10 failures in 5 minutes** the circuit opens:
  no fast restarts, one slow recovery attempt pending (10 min, then every 15 min, ±10%) until a launch
  authenticates or reconnect/stop/reset/close clears it.
- **Status**: the helper reports runtime status only when asked. While following an enabled helper,
  the host asks every **5 s** until control is connected and the path is direct, then every **60 s**
  (`RUNTIME_STATUS_REFRESH_MS`).

## Direct only

The coordinator `pair.waifucave.com` handles only bounded activation, pairing, presence, endpoint,
capability and revocation metadata. Dashboard, API, assistant, uploads, downloads and event streams go
only over the authenticated direct peer path. There is no DERP, TURN, peer relay, proxy or
coordinator fallback; the helper build must carry the `waifus_direct_only` tag. When no direct path
exists: page loads get the waiting page, other requests 503 `DirectUnavailable`, opening a host 409
`DirectUnavailable`. Fastify is never a network listener.

## Pairing

1. **Activate** each installation (host: Settings → Remote Access, local browser only; challenge
   valid 600 s).
2. **Enable** on the host (needs activation, a loopback `http.host`, and the bundled dashboard).
3. **Invite**: the host's secure card shows a `WF1.` token, a `XXXX-XXXX` short code and a QR code;
   its expiry comes from the helper (the contract value is 5 minutes). The CLI never takes a token as
   an argument.
4. On the other device run `waifus remote` (or `--setup`) and paste the token or short code.
5. **Compare** the 5-word safety phrase and 12-hex fingerprint on both devices; on the host tick "I
   compared both…" and **Approve device**. Approval is bound to the exact transcript, channel binding
   and safety values.

- Saved pairing is per data root and reused on later connections. Limits: 256 trusted devices, 16
  pending requests, 256 remembered hosts.
- Approve/reject are full-admin routes, so an already paired device can approve another.
- **Revocation** writes a host-local deny cutoff first: the old device can't open new requests, use
  pending assistant actions or resume conversations, even during helper failure; then its streams are
  closed and the helper converges (resumed after reconnect or restart). Re-pairing needs a new pair.
- **Remote-side forget** tries a signed self-revocation; if the host is unreachable it offers "Forget
  locally anyway… Revoke it on the host later."
- **Identity reset** is local-only (host browser, typed `RESET REMOTE ACCESS`), refused while a remote
  gateway runs on the same data root; it removes every pairing and requires activation again.

## Connection timeline (`waifus remote`)

1. **CLI**: if a gateway is already running, it reopens the browser through an owner-private launcher
   (no restart); otherwise it starts a detached gateway and waits up to 30 s. Flags `--setup`,
   `--host <id|name>`, `--port`, `--foreground`, `--no-open`; `remote status` / `remote stop` touch
   only the gateway.
2. **Host selection**: an explicit choice, else the only remembered host, else the setup screen.
3. **Readiness**: every 2 s the gateway refreshes helper status and, while not direct, re-registers the
   same launch and sends a bounded `GET /api/health` through the helper (25 s, 64 KiB). Only the
   helper's status decides "direct".
4. **Waiting page** (`src/remote/gateway/browserRecovery.ts` `waitingDashboard`, "Waiting for your
   host", light/dark): shown for a page load before a direct path or a verified build exists. It polls
   every 2 s and reloads once the path is direct (or the launch changed after a host or gateway
   restart). A 403 shows "Remote access was disconnected. Reopen with waifus remote."
5. **Dashboard**: the gateway downloads the host's exact bundled build from its live manifest
   (`GET /api/remote-access/dashboard-manifest`, then each asset), checks every hash, type and length,
   and serves it. The disk cache (64 MiB per build, 256 MiB total, 2 builds per host) only saves
   re-downloading a build the host's **live** manifest still names; an older cached build is never
   served.
6. Normal launches open the remembered host's dashboard directly, without a connection screen.

**Browser sessions**: no idle timeout or 8-hour cutoff; at most 1,024 per gateway launch, least
recently used evicted. The trusted frame keeps a non-exportable P-256 key in IndexedDB and answers
single-use 30 s challenges to get fresh cookies/CSRF after a restart; the gateway stores only public
keys. Bootstrap links are single-use and expire after 5 minutes. Cookies are HttpOnly,
SameSite=Strict, without expiry.

## What is different over Remote Access

| Thing | Over Remote Access |
|---|---|
| DM content (`includePrivate`) | 403 `PrivateContentLocalOnly`; the Life reveal toggle is disabled |
| Activation, identity reset, the host's root page | Local only (403 `RemoteRouteForbidden`) |
| `http.host`, `frontend.staticDir`, `updates.*`, `remoteAccess.*` changes | 403 `RemoteConfigFieldForbidden`; `http.host`/`frontend.staticDir` hidden in config reads |
| Host OS stop/restart | Not possible (no such route) |
| Status/runtime | `httpUrl`, `dataRoot`, `pid`, `port` removed |
| Mutations | Need an `Idempotency-Key` (else 428) |
| Allowed | Everything else full-admin, including pause/resume/reload, disabling Remote Access, inviting and approving devices |

The remote dashboard's CSP allows scripts and styles from itself, images from itself and `blob:`
(file previews), and nothing else; no frames, workers or objects.

## Diagnostics

- `GET /api/remote-access/diagnostics`: app version, dashboard build id, helper state/version/
  release sequence/target/protocol/capabilities/secret storage, control state, direct state, last
  direct time, last error code. `stun`, `udp`, `portMapping` are always `unknown` and the relay
  counters always `0` (not measured).
- `POST /api/remote-access/reconnect`: reconnects the direct runtime, or relaunches a failed helper (clears the circuit and restores the enabled host runtime), and resumes pending
  revocations.
- States: helper `disabled | starting | ready | degraded | failed`; control `inactive | connecting |
  connected | reconnecting | unavailable`; direct `inactive | direct | reconnecting |
  direct_unavailable`; activation `activation_required | active | renewal_due`.
- Local logs: `app/logs/remote-diagnostics/{host,remote}.jsonl`, closed enum fields and timestamps
  only, 64 KiB plus one rotated copy, repeats within 30 s suppressed; uploads nothing; a write failure
  disables it until the next start (`src/remote/diagnosticLog.ts`).
- **Helper debug log** (`remoteAccess.helperDebugLog` in config.toml, default off;
  `src/remote/helperDebugLog.ts`): when on, each helper launch gets `TS_CONNECT_DEBUG_LOG=1` added to
  its otherwise minimal environment (on Linux only the session bus address), and its stderr is
  appended to `app/logs/remote-diagnostics/helper-host.log` (the host's helper) or
  `helper-remote.log` (`waifus remote`'s helper) on that data root, after a `discord-waifus: <role>
  helper launch` line. The helper itself writes the lines: timestamped, redacted (private keys, auth
  keys, tokens, secrets, long hex/base64 runs, home directory account names), at most 1024 bytes each
  and rate limited; public key short forms, addresses and ports stay readable. The file is
  owner-private (private metadata writer, Windows DACL included; an existing file is reused only if
  already private and never through a link), 1 MiB plus one rotated `.1` copy, rotated at a line
  boundary. It is never uploaded, never read back by the app, and never part of
  `/api/remote-access/diagnostics`, the diagnostics bundle or any other API response. A write failure
  disables it until the process restarts. Read at every helper launch, so a change applies the next
  time each helper starts (a restart of the host or `waifus remote`, turning Remote Access off and on,
  or a helper restart). Helpers before 0.1.18 do not redact their stderr, so with them the variable is
  not set and nothing is stored. Off: the environment is unchanged and stderr is drained and
  discarded, as before. Changing it is local-only: a paired remote device gets 403
  `RemoteConfigFieldForbidden`, and the dashboard assistant can only propose it on a confirmation
  card.

## Docs differ

- The app declares a 300 s invitation lifetime constant but does not enforce it; the helper sets
  `expiresAt`.
