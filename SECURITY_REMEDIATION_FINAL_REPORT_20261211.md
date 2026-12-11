# Ice Cream Shop Kilifi POS — Security Remediation & Final Release Report

**Baseline Commit:** `e36ca91aa0ccf51d36813b49b39ffa78aabab399`  
**Branch:** `master`  
**Date:** 2026-12-11  
**Mode:** Consolidated Local Release Prepared (NOT pushed to GitHub, NOT deployed to Render)

---

## 1. Executive Summary

All Critical, High, and targeted Medium/Low security remediation items from the Phase 0/0B security design and Security Findings Register—together with the Customer Self-Registration Activation-Code feature—have been implemented, regression-tested, packaged into a verified Windows SQLite NSIS release candidate, and prepared in a single consolidated commit.

### Test & Audit Totals (Post-Final-Edit)
- **Server Test Suite (`cd server; npm.cmd test`):**
  - **45 test files passed | 1 skipped (46 total)**
  - **168 tests passed | 1 skipped (169 total)**
  - **Skipped test:** `server/src/tests/real_postgres_hybrid.test.ts` (1 test skipped because `TEST_POSTGRES_URL` is unset and no local PostgreSQL or Docker daemon is installed on this host).
  - **Note on PostgreSQL Coverage:** Integration suites (`45/45`) ran against embedded PGlite (`PostgreSQL` wire/SQL dialect) and SQLite (`node:sqlite`), **not** a live external PostgreSQL server. Full external PostgreSQL acceptance remains pending `TEST_POSTGRES_URL` / Render staging verification.
- **Server TypeScript Build (`cd server; npm.cmd run build`):** Passed (`0` errors).
- **Client TypeScript & Vite Build (`cd client; npm.cmd run build`):** Passed (`0` errors, `1,740` modules).
- **Electron IPC Security Assertions:** `3/3` passed (`mainFrame`, `webContents`, and origin checks).
- **Production Dependency Audits (`npm.cmd audit --omit=dev`):** `0` vulnerabilities across `server/`, `client/`, and `desktop/`.
- **Packaged Electron Smoke Test (`desktop/dist/win-unpacked/Ice Cream Shop Kilifi POS.exe` in isolated temp `userData`):** Verified SQLite DB initialization (`kilifi-pos.sqlite`) and Windows DPAPI encryption (`hybridCfgKeys: ['deviceId', 'jwtSecretEncrypted']`, `hasPlaintextJwtSecret: false`).

---

## 2. Security Findings Closure Register

### Critical Findings
| ID | Summary | Status | Evidence / Implementation |
| :--- | :--- | :--- | :--- |
| **FIND-CRIT-01** | Device-token Admin impersonation (`dev.enrolled_by`) & missing offline expiry | **CLOSED** | `server/src/routes/sync.ts` (`syncRouter.use` removes `dev.enrolled_by` -> `req.user`, sets `req.device`; `resolveSyncActor` enforces `doe.expires_at > NOW()`, `revoked_at IS NULL`, `u.is_active = TRUE`, `token_version`, live role); `server/src/utils/offlineStaffAuth.ts` (`staffOfflineAuthToken`). Verified by `sync_auth_hardening.test.ts` (T1–T4, T11–T14). |
| **FIND-CRIT-02** | Cashier zero-price & discount bypass via `/api/sync/transactions` | **CLOSED** | `server/src/services/salesService.ts` + `sync.ts`: differentiates `!req.device` vs `req.device`, blocks unauthorized `unitPrice: 0` (returns `NEEDS_DISCOUNT_APPROVAL` on `req.device` without deleting/settling, `ERROR` on `!req.device`), binds `discountAuthToken` to `effectiveDiscount`, preserves positive offline price drift as `CONFLICT`. Verified by `sync_auth_hardening.test.ts` (T5–T7, T15). |
| **FIND-CRIT-03** | Unauthenticated local `/api/hybrid/enroll` & `/activate` + SSRF | **CLOSED** | `desktop/main.cjs`, `preload.cjs`, `ipcSecurity.cjs`, `server/src/routes/hybrid.ts`, `server/src/security/remoteUrlPolicy.ts`: per-launch `KILIFI_DESKTOP_SECRET` capability header + narrow IPC proxy + strict 4-check `webRequest` guard + fail-closed `503` in prod; `409 ALREADY_ENROLLED` & `403 DEVICE_REVOKED`; unconditional HTTPS, private/metadata IP, mixed-DNS, IPv4-mapped IPv6, pinned-DNS TLS SNI, and `redirect: 'error'` guards. Verified by `hybrid_enrollment_security.test.ts` (T8–T10, T16–T17). |
| **FIND-CRIT-04** | Activation-code `enrolled_by` Admin inheritance | **CLOSED** | Eliminated by removing `dev.enrolled_by` -> `req.user` escalation in `sync.ts`. |

### High Findings
| ID | Summary | Status | Evidence / Implementation |
| :--- | :--- | :--- | :--- |
| **FIND-HIGH-01** | `syncRouter.use` JWT `tv` mismatch, email gate & Bearer fall-through | **CLOSED** | `sync.ts` (`syncRouter.use` checks `typeof payload.tv === 'number'`, `EMAIL_VERIFICATION_REQUIRED`, `safeTokenEqual` with `timingSafeEqual`, rejects invalid Bearer unless `DEVICE_SYNC_PATHS` with valid `req.device`). |
| **FIND-HIGH-02** | Local logout `token_version` overwritten by 60s snapshot sync | **CLOSED** | `server/src/services/hybridSyncService.ts` (`GREATEST(COALESCE(users.token_version, 1), EXCLUDED.token_version)`). |
| **FIND-HIGH-03** | Unconstrained `POST /api/sync/in-house-settlements` | **CLOSED** | `sync.ts` (requires `ADMIN`/`MANAGER`, `IN_HOUSE` check, non-refunded/non-settled check, balance check, `normalizeAndValidateMpesaRef` + `lockMpesaRef` + `isMpesaRefUsed`). |
| **FIND-HIGH-04** | `/api/sync/shifts` attribution, variance & SQL error leak | **CLOSED** | `sync.ts` (authenticated actor attribution, `amount > 0`, `expected_closing_cash` & `cash_variance` computed on `CLOSE`, SQL errors redacted). |
| **FIND-HIGH-05** | Offline verifier HMAC binding checks | **CLOSED** | `auth.ts` & `hybrid.ts` verify `pghash+hmac-v1` binding with `crypto.timingSafeEqual` on all offline paths; per-user `staffOfflineAuthToken` issued only on online login. |
| **FIND-HIGH-06** | `SqlitePoolAdapter.transaction()` async concurrency race | **CLOSED** | `server/src/db/sqliteAdapter.ts` (`AsyncLocalStorage` + Promise mutex queue). Verified by `sync_auth_hardening.test.ts`. |
| **FIND-HIGH-07** | Missing `FOR UPDATE` in `recordIngredientMovement` | **CLOSED** | `server/src/services/inventoryService.ts` (`FOR UPDATE` added). |
| **FIND-HIGH-08** | Plaintext `jwtSecret` & credentialed backups on disk | **CLOSED** | `desktop/main.cjs` (`safeStorage` DPAPI encryption of `jwtSecret` -> `jwtSecretEncrypted`); `server/src/routes/dataManagement.ts` redacts `password_hash`, `device_token_hash`, `offline_verifier_hash`, and sensitive `sync_state` keys from backups while preserving safe FK restore. |
| **FIND-HIGH-09** | Unsigned Windows installer & `perMachine: false` | **DOCUMENTED / DEFERRED** | No Authenticode certificate is configured in this environment; `perMachine: false` retained for in-place `COUNTER-1` upgrade compatibility. |
| **FIND-HIGH-10** | PostgreSQL `sslmode` checks & `PG_SSL_ALLOW_RENDER_INTERNAL_SELF_SIGNED` | **PARTIAL (SAFE)** | `server/src/db/pool.ts` now blocks `sslmode=no-verify`, `allow`, and `prefer` in production. `PG_SSL_ALLOW_RENDER_INTERNAL_SELF_SIGNED` retained until `PG_SSL_CA` is configured in Render env. |
| **FIND-HIGH-11** | Outbound `remoteServerUrl` SSRF & HTTP downgrade | **CLOSED** | `server/src/security/remoteUrlPolicy.ts` wired into `hybrid.ts`, `auth.ts`, `hybridSyncService.ts`. |
| **FIND-HIGH-12** | Release CI workflow hardening | **CLOSED** | `.github/workflows/release-desktop.yml`: SHA-pinned actions, `timeout-minutes: 30`, `contents: read` default permission, `npm ci --ignore-scripts` for `server`, `client`, `desktop`. |
| **FIND-HIGH-13** | Production startup validation for `CORS_ORIGIN=*` & recovery key | **CLOSED** | `server/src/config/env.ts`. |
| **FIND-HIGH-14** | `docker-compose.yml` localhost binding & explicit `CORS_ORIGIN` | **CLOSED** | `docker-compose.yml`. |

### Medium & Low Findings Addressed
- **`FIND-MED-01` / `02` / `03` / `04`:** Strict `tv` claim check (`middleware/auth.ts`, `sync.ts`), `.max(256)` on password schemas (`auth.ts`, `hybrid.ts`, `dataManagement.ts`), `CASHIER` demotion clears `can_manage_products` & `can_manage_inventory`, all 6 capability flags bump `token_version`, verified email required for `ADMIN` promotion (`users.ts`).
- **`FIND-MED-06` / `07` / `08`:** Exact `0.01` rounding tolerance (`salesService.ts`), `prod.flavour_id` takes precedence (`salesService.ts`), `last_purchase_cost` stripped from non-privileged `/snapshot` & local stock preserved while outbox is dirty (`sync.ts`, `hybridSyncService.ts`).
- **`FIND-MED-11` / `12` / `13` / `14` / `15`:** Production HTTP->HTTPS proxy redirect (`app.ts`), logout cleanup of `kilifi_active_cart_` & `kilifi_prepared_whatsapp_receipts` (`offlineAuth.ts`), Daraja webhook fail-closed outside tests (`payments.ts`), `EMAIL_PROVIDER=disabled` + `AbortSignal.timeout(10_000)` (`emailService.ts`), `.gitignore` updated.
- **`FIND-MED-16` / `17` & `FIND-LOW-03` / `04` / `06` / `07` / `09` / `10`:** Server TTL cap (`<= 30` days), `recovery_token_ciphertext` cleared on first authenticated `/snapshot`, 12-byte IV & 16-byte GCM tag validation (`activationCodes.ts`), CSP `<meta>` tags on Electron HTML files, `mainFrame` IPC check (`ipcSecurity.cjs`), `app.exit(0)` & curated `childEnv` (`main.cjs`), protocol-relative `//` rejection (`windowsInstaller.ts`), duplicate Activation Codes UI block removed (`HybridSettingsPanel.tsx`), per-IP malformed activation rate-limit key (`sync.ts`).

---

## 3. `COUNTER-1` & Production Data Preservation

- **Read-Only `COUNTER-1` Outbox Check (`%LOCALAPPDATA%\KilifiPOS-Production-Verification\kilifi-pos.sqlite`):**
  - `sync_outbox` summary: `[{"entity_type":"SALE","status":"SYNCED","cnt":1}]`
  - Unsynced/failed rows: `[]` (`0` pending items — safe for Central deployment).
- Preserved untouched: `%APPDATA%\kilifi-pos-desktop`, `%LOCALAPPDATA%\KilifiPOS-Production-Verification`, `%LOCALAPPDATA%\KilifiPOS-SQLite-Acceptance`, `review.txt`, and all previous release-candidate folders.

---

## 4. Windows Release Candidate Artifact

- **Installer:** `Ice-Cream-Shop-Kilifi-RC-20261211-Phase0\Ice Cream Shop Kilifi POS Setup 1.0.0.exe`
- **Size:** `133,102,488` bytes
- **SHA-256:** `5A0E7C1EB3FBB821EF9DD7DCE1D5A2A1907081AA33B08EECA3EA5D7C7ED960DB`
- **Blockmap:** `Ice-Cream-Shop-Kilifi-RC-20261211-Phase0\Ice Cream Shop Kilifi POS Setup 1.0.0.exe.blockmap` (`139,744` bytes, SHA-256: `D4564A0D058360560F48B953E2D9D59510DE54234DB8909D1E8135C86DAA8865`)

---

## 5. Deployment Plan (Pending Final Approval)

1. Push `master` commit to GitHub (`git push origin master`).
2. Verify Render environment variables (`ACTIVATION_RECOVERY_KEY` 32-byte hex/base64 if using activation-code recovery; optional `PG_SSL_CA` + non-wildcard `CORS_ORIGIN`).
3. Deploy Central server to Render (`https://ice-cream-shop-kilifi-pos.onrender.com`), verify `/api/health` and run additive migration `022_device_activation_codes.sql`.
4. Upgrade `COUNTER-1` in-place using `Ice-Cream-Shop-Kilifi-RC-20261211-Phase0\Ice Cream Shop Kilifi POS Setup 1.0.0.exe` (preserving `%LOCALAPPDATA%\KilifiPOS-Production-Verification`) and sign in online once so `staffOfflineAuthToken` and DPAPI `jwtSecretEncrypted` are provisioned.
