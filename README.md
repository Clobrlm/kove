# Kove (`v1.0.1`)

**Made by Clobr** (`clobr.org` · `clobrlm.com`)

**Zero-npm-dependency browser client and Cloudflare Worker + D1 runtime for private rooms, persistent channels, synchronized local video playback, local-first social PDF/Markdown reading, and relay-only WebRTC / LiveKit group voice.**

No origin server, shared filesystem, or media upload is required—local video and reading files render via device-local `Blob` URLs and never leave your machine.

## Spaces & Capabilities

- **Lounge, Movie Theater & Reading Room**: Switch across all three spaces while remaining in an active voice session, with independent `#general`, `#watch-chat`, and `#book-club` channels.
- **Zero-Upload Synchronized Cinema**: Pick local video files on participating devices and opt into frame-accurate transport sync using file-size/duration digests—media files never upload to a server.
- **Device-Local Reading Room**: Open local PDFs, Markdown, and plain-text files directly in the browser without uploading documents or filenames.
- **Two Relay-Only Voice Modes**:
  - **Small-Room Relay Voice (up to 4 devices)**: Powered by Cloudflare Realtime TURN (`TURN_KEY_ID`, `TURN_KEY_API_TOKEN`) with strict relay-only ICE (zero peer-IP leakage).
  - **Large-Group Voice (up to 77 participants)**: Powered by LiveKit SFU (`LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `LIVEKIT_ENABLED=true`) using the bundled Apache-2.0 LiveKit browser SDK (`vendor/livekit-client.umd.js`, zero external CDN loads).

## Build, Validate & Test (Zero NPM Dependencies)

Requires Node.js `>= 22`:

```bash
python3 scripts/airgap_audit.py .
node scripts/build.mjs --local
node scripts/validate-artifact.mjs
node --test tests/*.test.mjs
```

## Deployment Notes

1. Copy `wrangler.example.toml` to `wrangler.toml`, create a Cloudflare D1 database bound as `DB`, and apply `drizzle/0000_rooms.sql`.
2. Place Kove behind an authenticated identity gateway (such as Cloudflare Access) that strips untrusted identity headers and injects the verified user identity header before invoking `server/worker.js`.

## License

MIT License · Copyright (c) 2026 **Clobr Contributors** (`clobr.org` · `clobrlm.com`). Bundled `vendor/livekit-client.umd.js` is licensed under Apache 2.0 (`vendor/LICENSE.livekit`).
