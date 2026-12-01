# Changelog

## v1.3.0 — 2026-12-01

### Reliability & Testing Release

**PDF → MCQ generation (packaged .exe)**
- New `services/pdfExtract`: tries `pdf-parse` opportunistically, then falls back to a
  dependency-free extractor (object-stream scan + FlateDecode inflate + Tj/TJ text
  decoding). The `pdf-parse` fixture-file crash inside `dist/bundle.cjs` can no longer
  break uploads.
- New `services/mcqRules`: deterministic, fully offline rule-based MCQ extraction
  (definitions → EASY, cloze → MEDIUM, numeric → HARD) used when no AI API key is set.
- New `services/mcqService`: AI when a key is configured (UI or env), local Ollama when
  reachable, offline rules otherwise — every failure degrades instead of returning empty.
- New endpoints `POST /api/mcq/:examId/extract-pdf` (clear 422 for scanned/image-only
  PDFs) and `POST /api/mcq/:examId/generate-from-pdf` (extract → generate → save to the
  exam bank in one request). Added the missing `mcq:generate` socket handler.

**Built-in Student Web Client**
- `GET /test` serves a self-contained student client from the server bundle (Socket.IO
  client included): join lobby, live seat assignments (`seating:updated`), answer
  questions, **Simulate Violation**, submit, and view published scores/certificates.
- New unauthenticated helpers: `/api/public/open-exam`, `/api/test/config`,
  `/api/test/info` (LAN URL), `/api/test/seating`, `/api/test/result`.
- Teacher app: **Open Web Test Page** button + one-click **Copy LAN URL** badge.
- Student kiosk: `PROCTIFY_HOME_TEST=1` windowed mode and a `Ctrl+Shift+Q` PIN exit
  shortcut (`KIOSK_UNLOCK_CODE`) so single-PC testing never traps the user.

**Updater, diagnostics & navigation**
- `updater:install` now shuts down every background resource and stops the embedded
  server before `autoUpdater.quitAndInstall(false, true)` — no locked SQLite file on
  relaunch.
- Live version badge from `app.getVersion()` (no hardcoded `1.0.0`); diagnostics export
  renamed to `proctify-diagnostics-YYYY-MM-DD.zip` and now reports the real
  `proctify.db`.
- Late-joining kiosks discover an already-open lobby (`/api/public/open-exam`), removing
  the dead-end "No exam found" login state.

**Data integrity**
- SQLite `journal_mode=WAL`, `busy_timeout=5000`, `synchronous=NORMAL`, `foreign_keys=ON`.
- Automated pre-exam `VACUUM INTO` backups (lobby open + exam start, last 10 kept).
- Marking an exam `COMPLETED` runs deferred reconciliation and issues signed PDF **and**
  JSON certificates.

**Verification**
- Packaged smoke test now asserts `GET /test`, PDF extraction, offline MCQ generation,
  deferred grading and WAL mode (`/api/test/selftest`).

## v1.0.0 — 2024

### Initial Production Release

**Core Platform**
- Monorepo: `apps/teacher-desktop`, `apps/student-kiosk`, `apps/server`, `services/cctv-vision`, `packages/shared`
- Prisma SQLite embedded database with zero-config local deployment
- mDNS lab server discovery (`secureassess-lab.local`)

**Security**
- Zero-leak question delivery — `correctIndex` never sent to student client
- HMAC-signed answer packets with monotonic seq anti-replay
- SHA-256 hash-chained violation audit log (tamper-evident)
- `@electron/fuses`: `runAsNode: off`, `nodeCliInspect: off`, `onlyLoadAppFromAsar: on`
- `sandbox: true` + strict CSP on all `BrowserWindow` instances
- `safeStorage` encrypted API keys at rest
- VM / RDP / multi-monitor detection guard
- Lab Host bootstrap + Faculty Registration PIN gate (prevents student self-registration)

**Teacher Desktop**
- NOC-aesthetic dark dashboard with live system grid
- Dual-pane projector mode (leaderboard + integrity ticker)
- 4-corner CCTV calibration wizard
- PDF-to-MCQ generation (online: OpenAI/Groq/Gemini; offline: Ollama)
- Anti-adjacency seating shuffle engine
- Portable `.saexam` USB bundle export/import
- 1-click certificate generation with HMAC-signed QR codes
- Forensic PDF with hash-chain integrity verification

**Student Kiosk**
- OS-level KIOSK lockdown (`kiosk: true`, `alwaysOnTop`, blocked shortcuts)
- WINDOWED mode with Electron `blur` event violation reporting
- Browser-level anti-cheat: tab-switch, DevTools detection, fullscreen enforcement
- Per-session HMAC secret + SubtleCrypto packet signing
- LAN-drop resilient with pending-answer buffer and reconnect sync

**CCTV Vision Service**
- MediaPipe FaceLandmarker head-pose estimation (yaw/pitch)
- 4-second violation debounce with JPEG forensic snapshots
- PyInstaller single-folder bundle for lab deployment without Python

**E2E Test Suite**
- 21/21 assertions passing (`node:test` + `socket.io-client`)
- Covers: firewall, seating, zero-leak delivery, HMAC replay, CCTV bridge, grading, PDF exports
