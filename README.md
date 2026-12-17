# mac-remote (Harbor + Orbit)

Control your Mac and use its terminal from a phone through one unified Passkey-authenticated website (`https://term.dkz12345.com/`).

## Architecture

- **Mac menu bar app** (`launcher/MacRemote.swift` + `launcher/OrbitCore.swift`): pure-AppKit single native Swift binary running Orbit controls directly via macOS frameworks (CoreAudio, CoreWLAN, SystemConfiguration, IOKit/IOAVService DDC, CoreBrightness, DisplayServices, IOBluetooth, AppKit) and connecting to `/agent/orbit` via `URLSessionWebSocketTask`.
- **Isolated terminal helper** (`remote-term/`): spawns `RemoteTerm.app` outside `MacRemote.app` with TCC responsibility disclaimed (`responsibility_spawnattrs_setdisclaim`) so Full Disk Access never leaks to Orbit. Connects to `/agent` with end-to-end encrypted ECDH P-256 + AES-256-GCM frames.
- **Unified relay** (`relay/` + `shared/relay-core.js`): single zero-Express Node.js server (`ws` only) behind Passkey-only authentication, unified 12-hour idle lock, neutral `Harbor` login page, SSE state push (`/api/orbit/events`), and opaque E2E WebSocket bridge (`/ws`).
- **Unified mobile SPA** (`web/`): single-page PWA with top-bar view switcher (`终端 | 控制`), keeping the terminal WebSocket & xterm buffer alive while switching to the control center.

## Quick Start

```bash
npm run setup
npm test                     # runs Orbit + unified relay + remote-term tests
bash launcher/build.sh       # build, sign and install MacRemote.app + RemoteTerm.app
```

Configure the two Mac agents against the unified relay:

```bash
# Terminal agent -> /agent (prints AGENT_TOKEN_SHA256)
node remote-term/agent/setup.js wss://<domain>/agent

# Orbit agent -> /agent/orbit (prints ORBIT_TOKEN_SHA256)
~/Applications/MacRemote.app/Contents/MacOS/MacRemote --setup wss://<domain>/agent/orbit
```

## Security Invariants

- **No power commands**: Orbit has no sleep, shutdown, reboot, or logout actions (`test/power.test.js`).
- **Neutral public surface**: unauthenticated pages show only `Harbor` with `X-Robots-Tag: noindex, nofollow, noarchive`.
- **Two-token & TCC isolation**: Orbit (`/agent/orbit`, `ORBIT_TOKEN_SHA256`) and Terminal (`/agent`, `AGENT_TOKEN_SHA256`) use separate tokens and separate macOS permission identities.
- **Unified 12-hour idle lock**: locking or >12h inactivity gates both Orbit APIs and Terminal until Face ID / Touch ID re-verification.
