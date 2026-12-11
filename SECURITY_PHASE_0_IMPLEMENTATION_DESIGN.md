# Ice Cream Shop Kilifi POS — Phase 0 Security Remediation Design Review

**Baseline Commit:** `e36ca91aa0ccf51d36813b49b39ffa78aabab399`  
**Repository:** `kello-dev/ice-cream-shop-kilifi-pos`  
**Mode:** Strictly Read-Only Design Review (No source files, migrations, tests, databases, or installers modified)  
**Scope:** Remediation design for the three Critical production security findings:
1. Device-token Admin impersonation (`dev.enrolled_by`) and missing `device_offline_enrollments.expires_at` enforcement.
2. Cashier zero-price and discount bypass through `POST /api/sync/transactions` (`unitPrice` override & discount authorization gaps).
3. Unauthenticated local device enrollment (`/api/hybrid/enroll`, `/api/hybrid/activate`) and outbound `remoteServerUrl` SSRF.

---

## 1. Current Architecture and Trust Boundaries

### 1.1 Confirmed Code Facts

1. **Web Staff Authentication (`server/src/routes/auth.ts`, `server/src/middleware/auth.ts`):**
   - `POST /api/auth/login` (when `HYBRID_LOCAL_MODE` is false on Central) verifies username/password against `users` (`scrypt`) and calls `signAuthToken(...)` (`middleware/auth.ts:30-45`), signing a HS256 JWT with `env.jwtSecret` containing `{ sub, username, role, tokenVersion }`.
   - `requireAuth` (`middleware/auth.ts:52-95`) verifies `Authorization: Bearer <token>` against `env.jwtSecret`, queries `users` for `is_active = TRUE`, checks `token_version`, and populates `req.user` and `req.terminalId`.

2. **Desktop Hybrid Mode (`HYBRID_LOCAL_MODE=true`, `desktop/main.cjs`, `server/src/routes/auth.ts`, `server/src/services/hybridSyncService.ts`):**
   - Electron spawns the bundled Node/Express local backend on a loopback port (`127.0.0.1`) backed by SQLite (`server/src/db/sqliteSchema.ts`).
   - `hybrid-config.json` in `userData` stores `{ deviceId, deviceName, terminalCode, deviceToken, remoteServerUrl, enrolledAt, lastSyncedAt, lastError, revoked }` (`hybridSyncService.ts:62-95`), plus local `jwtSecret` (used for signing local desktop session JWTs).
   - `POST /api/auth/login` in hybrid mode authenticates online against Central `${cfg.remoteServerUrl}/api/auth/login` (using `assertAcceptanceNetworkAllowed` and `createAcceptanceGuardedFetch`), falling back to local `device_offline_enrollments` only on `CENTRAL_UNREACHABLE` (`auth.ts:60-355`).
   - `POST /api/hybrid/offline-login` (`hybrid.ts:394-549`) checks `cfg && !cfg.revoked`, queries `users JOIN device_offline_enrollments` with `doe.device_id = cfg.deviceId`, verifies `doe.expires_at`, `doe.revoked_at`, `u.is_active`, and `offline_verifier_hash` (`scrypt`), and issues a local JWT signed with local `env.jwtSecret`.

3. **Background Outbox Synchronization (`server/src/services/hybridSyncService.ts:314-395`):**
   - `runHybridSync(fetchFn, bearerToken?)` runs periodically (and on `POST /api/hybrid/sync`).
   - When `bearerToken` is omitted (the 60-second background sync loop), `runHybridSync` queries the local SQLite `users` table (`ORDER BY CASE WHEN role = 'ADMIN' THEN 0 ELSE 1 END`), signs a JWT using the **local** `env.jwtSecret` (`hybridSyncService.ts:318-330`), and sends:
     - `Authorization: Bearer <local-jwt>`
     - `x-device-id: <cfg.deviceId>`
     - `x-device-token: <cfg.deviceToken>`
   - It posts queued `sync_outbox` batches to `/api/sync/transactions`, `/api/sync/purchases`, `/api/sync/expenditures`, `/api/sync/shifts`, `/api/sync/in-house-settlements`, and `/api/sync/stock-adjustments`.

4. **Browser PWA Offline Sync (`client/src/context/SyncContext.tsx:155-345`):**
   - Stores `pending_sales`, `pending_purchases`, `pending_expenditures` in browser IndexedDB.
   - `syncNow()` authenticates using the logged-in user's Central `Authorization: Bearer <central-jwt>` (`apiRequest(...)`) without `x-device-id` / `x-device-token` headers.
   - For sales, `SyncContext.tsx:245-263` sends `creatorAuthToken: q.creatorAuthToken` alongside items (where `PosPage.tsx` captures item prices from catalog at sale time).

5. **Trust Boundaries Today:**
   - **Boundary A (Client -> Local Desktop Express):** Local Express binds to `127.0.0.1` on an ephemeral port, but any local process or local web origin allowed by CORS/loopback can hit `/api/hybrid/enroll` or `/api/hybrid/activate` without authentication or IPC proof.
   - **Boundary B (Desktop -> Central `/api/sync/*`):** Central trusts `x-device-id` + `x-device-token` as equivalent to `req.user = enrUser` (the enrolling `ADMIN` from `pos_devices.enrolled_by`).
   - **Boundary C (Desktop / PWA -> Central `POST /api/sync/transactions`):** Central trusts client-supplied `unitPrice` whenever `createdOffline: true` is passed to `processSale()`.

### 1.2 Assumptions
- **Assumption A1:** The production `COUNTER-1` terminal (`c0b50f35-dfb6-4fac-a744-67adf9210ac1`) is running the `e36ca91` Windows SQLite build (`App Version 1.0.0`) whose `runHybridSync()` signs local Bearer tokens that Central rejects in `jwt.verify`, causing `COUNTER-1` to rely on `x-device-id` + `x-device-token` during background sync.
- **Assumption A2:** Production Render `JWT_SECRET` differs from each desktop terminal's local `hybrid-config.json` `jwtSecret`.

---

## 2. Exact Vulnerable Code Paths

### 2.1 Finding 1 — Device-Token Admin Impersonation & Missing Offline Enrollment Expiry

- **Central Sync Auth Middleware (`server/src/routes/sync.ts:48-117`):**
  - Lines `48-68`: `syncRouter.use` checks `Authorization: Bearer <token>`. If `jwt.verify(token, env.jwtSecret)` throws (including when a desktop sends a local-secret JWT, or if an attacker sends garbage/no Bearer header), it **catches and ignores the error**, falling through to lines `70-117` whenever `DEVICE_SYNC_PATHS.has(req.path)` is true.
  - `DEVICE_SYNC_PATHS` (`sync.ts:24-34`) includes `/snapshot`, `/identities/sync`, `/transactions`, `/purchases`, `/expenditures`, `/shifts`, `/in-house-settlements`, and `/stock-adjustments`.
  - Lines `70-117`: Validates `x-device-id` and `x-device-token` against `pos_devices`, then queries `users WHERE id = $1` for `dev.enrolled_by` and assigns **`req.user = enrUser`** (almost always an `ADMIN`) and `req.terminalId = dev.terminal_code`.
- **Missing Expiry Check in Offline Attribution (`server/src/routes/sync.ts:290-314`):**
  - Inside `POST /api/sync/transactions`, when `tx.creatorAuthToken` is absent and `tx.cashierId && tx.cashierId !== req.user!.id`, it queries:
    ```sql
    SELECT u.id, u.username, u.role, ...
    FROM users u
    JOIN device_offline_enrollments doe ON doe.user_id = u.id
    WHERE u.id = $1 AND doe.device_id = $2
      AND u.is_active = TRUE AND doe.revoked_at IS NULL
    ```
  - **Missing condition:** `AND doe.expires_at > NOW()`. An expired offline enrollment still passes attribution.
  - **Fallback to Admin:** If `tx.cashierId` is omitted (or equals `dev.enrolled_by`), `effectiveActor` remains `req.user!` — i.e., the enrolling `ADMIN`!
- **All Other Sync Endpoints (`server/src/routes/sync.ts:380-644`, `1538-1840`):**
  - `/purchases`, `/expenditures`, `/shifts`, `/in-house-settlements`, and `/stock-adjustments` all pass `req.user!` directly as `actorId` / `submitted_by` / `received_by` and pass `requireRole('ADMIN', 'MANAGER')` **solely because `syncRouter.use` impersonated `dev.enrolled_by`**.

### 2.2 Finding 2 — Cashier Zero-Price and Discount Bypass via `/api/sync/transactions`

- **Schema Accepts Client `unitPrice` (`server/src/routes/sync.ts:135-140`):**
  - `syncItemSchema` defines `unitPrice: z.number().min(0).optional()`.
- **Unconditional `createdOffline: true` (`server/src/routes/sync.ts:316-323`):**
  - Every item in `POST /api/sync/transactions` calls `processSale({ ...tx, createdOffline: true, deviceId: verifiedDeviceId }, effectiveActor)`.
- **Unconditional Price Override (`server/src/services/salesService.ts:564-573`):**
  - `processSale()` loads `catalogUnitPrice = Number(prod.price)` from `products`, then executes:
    ```ts
    let unitPrice = catalogUnitPrice;
    if (input.createdOffline && item.unitPrice !== undefined && Number(item.unitPrice) !== catalogUnitPrice) {
      unitPrice = Number(item.unitPrice);
      syncNotes.push(`Price drift on ${prod.name}: offline KSh ${unitPrice.toFixed(2)} vs server KSh ${catalogUnitPrice.toFixed(2)}`);
    }
    ```
  - Any authenticated `CASHIER` (via Web JWT on `/api/sync/transactions`, or via device token + `cashierId`) can supply `unitPrice: 0` (or `0.01`) and sell any product for free (`discountAmount: 0`), bypassing `discountAuthToken` (`salesService.ts:248-310`) and stock/archived guards (`salesService.ts:552-562`).
- **Discount Bypass via Device Token (`server/src/routes/sync.ts:290-315` + `salesService.ts:248-310`):**
  - If a caller with a stolen/compromised device token omits `cashierId` in `POST /api/sync/transactions`, `effectiveActor` becomes `dev.enrolled_by` (`ADMIN`), so `effectiveActor.role === 'ADMIN'` bypasses `discountAuthToken` verification completely.

### 2.3 Finding 3 — Unauthenticated Local Enrollment & Outbound SSRF

- **Unauthenticated Enrollment Routes (`server/src/routes/hybrid.ts:92-387`):**
  - `POST /api/hybrid/enroll` (`hybrid.ts:92-184`): **No `requireAuth`**, **no desktop IPC secret**, **no check for existing active enrollment (`existingCfg?.deviceToken`) or revocation (`existingCfg?.revoked`)**. Any local process or CSRF/DNS-rebinding request can call `/api/hybrid/enroll` with arbitrary `remoteServerUrl`, `username`, `password`, and overwrite `hybrid-config.json` / `sync_state` (`saveHybridDeviceConfig`), or trick the local backend into sending credentials or receiving a forged snapshot from an attacker server.
  - `POST /api/hybrid/activate` (WIP, `hybrid.ts:193-387`): Also has **no desktop IPC secret** and **no `ALREADY_ENROLLED` / `DEVICE_REVOKED` guard** before overwriting `pending_activation_request` and `hybrid-config.json` (line `357`).
- **SSRF & Redirect Bypass (`server/src/security/acceptanceNetworkPolicy.ts:60-120`, `server/src/routes/hybrid.ts:105-120, 225-295`, `server/src/routes/auth.ts:18, 60-150`, `desktop/ipcSecurity.cjs:11-44`):**
  - `assertAcceptanceNetworkAllowed` and `createAcceptanceGuardedFetch` (`acceptanceNetworkPolicy.ts:60-120`) are **no-ops** whenever `ACCEPTANCE_BLOCK_PRODUCTION_REMOTE !== 'true'`.
  - In production/normal mode, `remoteServerUrl` only passes `z.string().url()` (`hybrid.ts:85`), allowing:
    - Plain `http://` to non-loopback hosts.
    - Private/link-local/cloud metadata IPs (`127.0.0.1` if abused from SSRF, `10.0.0.0/8`, `169.254.169.254`, `172.16.0.0/12`, `192.168.0.0/16`, `::1`, `fc00::/7`, `fe80::/10`).
    - DNS rebinding (hostname resolves to private IP at connect time).
    - HTTP `301`/`302`/`307`/`308` redirects (`fetch` follows redirects by default unless `redirect: 'manual'` or `'error'` is set).
  - `desktop/ipcSecurity.cjs:11-44` (`validateServerUrl`) only runs on IPC `save-server-url` from `setup.html` and only checks protocol/credentials (not private IPs, DNS resolution, or redirects).

---

## 3. Root Cause of Each Critical Finding

1. **Finding 1 Root Cause:** `syncRouter.use` conflates **terminal/device authentication** (`x-device-id` + `x-device-token`) with **human staff authorization** (`req.user`), silently swallowing invalid/local JWT failures and promoting the enrolling `ADMIN` (`pos_devices.enrolled_by`) into `req.user` across all sync endpoints. Meanwhile, `device_offline_enrollments` attribution omits `doe.expires_at > NOW()`.
2. **Finding 2 Root Cause:** `POST /api/sync/transactions` unconditionally sets `createdOffline: true` regardless of whether the request came from a genuine enrolled offline terminal (`req.device`) or an online web/API client, and `processSale()` blindly replaces `catalogUnitPrice` with client-supplied `item.unitPrice` (including `0`) without authorization, bounded drift checks, or separating online vs offline sync paths.
3. **Finding 3 Root Cause:** Local desktop routes `/api/hybrid/enroll` and `/api/hybrid/activate` have no caller authentication (neither staff JWT nor Electron per-launch IPC capability token) and no state-machine lockout (`ALREADY_ENROLLED` / `DEVICE_REVOKED`), while `remoteServerUrl` validation is only enforced when `ACCEPTANCE_BLOCK_PRODUCTION_REMOTE === 'true'`, leaving normal mode open to cleartext HTTP, private-IP/metadata SSRF, DNS rebinding, and redirect-based SSRF.

---

## 4. Proposed Authentication and Authorization Design

### 4.1 Strict Separation of Device Identity (`req.device`) and Staff Identity (`req.user`)

1. **Never fabricate `req.user` from `pos_devices.enrolled_by`.**
   - Introduce `req.device?: { deviceId: string; deviceName: string; terminalCode: string; isActive: boolean }` on Express `Request`.
   - In `syncRouter.use`:
     - If `Authorization: Bearer <token>` is present:
       - If the path is **not** a device-capable path, verify with `env.jwtSecret`; any failure returns `401` immediately.
       - If the path **is** a device-capable path AND `x-device-id` / `x-device-token` headers are present: verify `x-device-id` + `x-device-token` into `req.device`. Also attempt `jwt.verify(token, env.jwtSecret)`:
         - If valid Central staff JWT: set `req.user` (active Central user, `token_version` checked).
         - If invalid/expired/local-secret JWT: **do NOT set `req.user`** (`req.user = undefined`); allow the route handler to proceed **strictly with `req.device` only** (never `dev.enrolled_by`!).
         - If `Authorization` is present *without* `x-device-id`/`x-device-token`, invalid JWT **must return `401`**.
     - `DEVICE_SYNC_PATHS` remains scoped to: `/snapshot`, `/identities/sync`, `/transactions`, `/purchases`, `/expenditures`, `/shifts`, `/in-house-settlements`, `/stock-adjustments`.
     - Admin/Manager-only sync routes (`/discrepancies*`, `/devices*`, `/activation-codes*`) **require `req.user` (`ADMIN` or `MANAGER`)** and never accept `req.device` alone.

2. **Staff Attribution on Sync Routes (Zero `dev.enrolled_by` Fallback):**
   - **Sales (`POST /api/sync/transactions`):**
     - Attribution order per transaction `tx`:
       1. `tx.creatorAuthToken` (signed Central JWT): verify `env.jwtSecret`, active user, `token_version`.
       2. `req.user` (valid Central staff JWT on the HTTP request).
       3. `req.device` + `tx.cashierId`: look up `tx.cashierId` in `users JOIN device_offline_enrollments` with:
          `u.id = $1 AND doe.device_id = $2 AND u.is_active = TRUE AND doe.revoked_at IS NULL AND doe.expires_at > NOW()`.
       4. Otherwise: **reject that transaction item with `status: 'REAUTH_REQUIRED'`** (or `401`/`403`). **Never fall back to `dev.enrolled_by`.**
     - Notice: `salesService.ts:979` already writes `cashierId: actor.id` into every `SALE` outbox payload, so existing `COUNTER-1` (`e36ca91`) offline/local sales already carry `cashierId`.
   - **Non-Sale Outbox Entities (`/purchases`, `/expenditures`, `/shifts`, `/in-house-settlements`, `/stock-adjustments`):**
     - **Updated Desktop Outbox Producers:** Add `actorId: req.user!.id` to `enqueueSyncOutbox` payloads in `purchases.ts:684`, `expenditures.ts:158`, `catalog.ts:255`, `payments.ts:898`, and `shifts.ts:334` (`CLOSE`). Also stop signing fake local-secret Bearer tokens in `runHybridSync()` when `bearerToken` is omitted (send device headers only, or forward a valid Central JWT if provided).
     - **Central Route Attribution:**
       - If `req.user` is present: check route role (`ADMIN`/`MANAGER` for `/purchases` and `/stock-adjustments`; `canManageShifts` if applicable on `/shifts`), and use `req.user.id`.
       - Else if `req.device` is present: require `actorId` (or `cashierId` on shift `OPEN`) in the item payload, verify it in `device_offline_enrollments` (`u.is_active = TRUE AND doe.revoked_at IS NULL AND doe.expires_at > NOW()`), **and enforce the endpoint's role requirement against that enrolled user's role** (e.g., `ADMIN`/`MANAGER` for `/purchases` and `/stock-adjustments`). Reject items missing `actorId` or failing role/expiry check with `status: 'ERROR'` / `'REAUTH_REQUIRED'` (see Section 6 & 11 for `COUNTER-1` drain check).

### 4.2 Dual-Path Zero-Price and Discount Protection

1. **Classify Sync Origin Explicitly (`isTrustedDeviceOfflineSync`):**
   - `isTrustedDeviceOfflineSync = Boolean(req.device)` (authenticated `pos_devices` hardware/desktop terminal with valid non-expired `device_offline_enrollments` attribution).
   - A caller with **only** a user JWT (`!req.device`, e.g., browser PWA `SyncContext.tsx` or a direct API call by a `CASHIER`) is **not** a trusted offline terminal device for arbitrary price overrides:
     - **For `!req.device` callers (`CASHIER` or `MANAGER`):**
       - Do **not** allow `item.unitPrice` to override `catalogUnitPrice` below catalog price (`item.unitPrice < catalogUnitPrice` or `item.unitPrice === 0` when `catalogUnitPrice > 0`) unless the actor has `ADMIN` role (or a valid `discountAuthToken` covers the difference). Reject unauthorized zero/reduced `unitPrice` on `!req.device` with item `status: 'ERROR'` (`403`-equivalent reason: `'Unauthorized unit price override'`), while allowing `unitPrice` matching catalog price.
     - **For `req.device` (Enrolled Desktop Offline/Hybrid Sync):**
       - Legitimate offline sales may experience catalog price updates on Central while the terminal was offline.
       - Reject negative prices (`< 0`, already in schema) and reject `unitPrice === 0` when `catalogUnitPrice > 0` **unless** `effectiveActor.role === 'ADMIN'` or `discountAmount === 0 && input.discountAuthToken` is not required—wait: a rogue `CASHIER` on an enrolled terminal still shouldn't be able to craft `unitPrice: 0`!
       - Therefore, on `req.device`:
         - In normal desktop UI (`PosPage.tsx`), `unitPrice` comes from the synced SQLite `products` table, so genuine price drift only occurs between `lastSyncedAt` and Central's current `products.price`.
         - **Preservation rule:** Never silently discard queued offline sales. If `req.device` submits `unitPrice !== catalogUnitPrice`:
           - If `unitPrice === 0 && catalogUnitPrice > 0` (zero-price anomaly) OR `unitPrice < catalogUnitPrice * 0.5` (>50% downward drift) without `ADMIN` or `discountAuthToken`:
             - **Option A (Strict Block for Online/Tampered):** If `soldAt` is within the last few seconds? No, timestamps can be spoofed. Better: record the sale at `unitPrice` ONLY if `unitPrice > 0`, **OR** if `unitPrice === 0` for `CASHIER`, return `NEEDS_DISCOUNT_APPROVAL` (keeping it safely in `sync_outbox` / `pending_sales` for manager/admin approval rather than discarding it or settling a KSh 0 sale!).
             - For non-zero price drift (`unitPrice > 0 && unitPrice !== catalogUnitPrice`): retain the sale, set `sync_status = 'CONFLICT'`, append `Price drift on ...` to `syncNotes`, and create a manager review notice (`stock_discrepancies` or `audit_logs` `OFFLINE_PRICE_DRIFT_CONFLICT`) so managers see and review it.
2. **Discount Authorization Integrity:**
   - Because `req.user` is no longer `dev.enrolled_by` (`ADMIN`), a `CASHIER` sync transaction always runs `processSale()` with `effectiveActor.role === 'CASHIER'`, which already enforces `consumeDiscountAuthToken` (`salesService.ts:248-310`) whenever `discountAmount > 0`.

### 4.3 Local Enrollment Lockout, IPC Capability Token & Unconditional SSRF Guard

1. **Per-Launch Desktop IPC Capability Secret:**
   - In `desktop/main.cjs`, generate a 256-bit random secret (`DESKTOP_IPC_SECRET = crypto.randomBytes(32).toString('hex')`) at Electron startup.
   - Pass `KILIFI_DESKTOP_SECRET` in the spawned backend `env` (`desktop/main.cjs:305-320`) and expose a narrowly scoped IPC or header mechanism (never exposing raw secret to arbitrary web pages; `preload.cjs` stays minimal, or Electron main/setup IPC proxies enrollment or injects `x-kilifi-desktop-secret` via Electron `session.defaultSession.webRequest.onBeforeSendHeaders` for `127.0.0.1:<port>` ONLY, or `requireDesktopSecret` middleware checks `x-kilifi-desktop-secret` when `KILIFI_DESKTOP_SECRET` is configured).
   - **Better & Simpler:** Have `desktop/main.cjs` pass `KILIFI_DESKTOP_SECRET` to the backend and attach `x-kilifi-desktop-secret` via `webRequest.onBeforeSendHeaders` **only** for requests originating from the app's own `BrowserWindow` / `setup.html` to `http://127.0.0.1:${port}/api/hybrid/*`. Any external local process, curl, or third-party browser tab lacks the header and receives `403 Forbidden`.
   - In automated Node/Vitest tests where Electron isn't running (`KILIFI_DESKTOP_SECRET` unset or explicitly passed in test headers), `requireDesktopOrAdminAuth` allows tests that supply the test secret or an authenticated `ADMIN` JWT.

2. **Enrollment State-Machine Lockout (`POST /api/hybrid/enroll` & `POST /api/hybrid/activate`):**
   - Before contacting Central or mutating `hybrid-config.json` / `sync_state`:
     - Check `existingCfg = await getHybridDeviceConfig()`.
     - If `existingCfg?.revoked`: return `403 { error: 'This device has been revoked.', code: 'DEVICE_REVOKED' }`.
     - If `existingCfg?.deviceId && existingCfg?.deviceToken`: return `409 { error: 'This device is already enrolled.', code: 'ALREADY_ENROLLED' }` (cannot silently re-enroll or overwrite `COUNTER-1`).
   - Require `ADMIN` credentials on Central (`/api/sync/enroll` already enforces `requireRole('ADMIN')`, and `/api/sync/devices/activate` enforces single-use code + `deviceId` binding).

3. **Unconditional Outbound `remoteServerUrl` SSRF & Redirect Guard:**
   - Create a shared server-side validator `server/src/security/remoteUrlPolicy.ts` (and mirror/share rules in `desktop/ipcSecurity.cjs`):
     - **Protocol:** Require `https:` for all non-loopback hosts. Permit `http:` **only** for explicit loopback (`127.0.0.1`, `localhost`) when `ALLOW_LOCAL_HTTP_CENTRAL === 'true'` or `NODE_ENV !== 'production'` / acceptance mode.
     - **Credentials:** Reject embedded `username` or `password` in URL.
     - **Private / Reserved IP & Metadata Block (when not in explicit loopback dev/acceptance):**
       - Resolve hostname via `dns.lookup(hostname, { all: true })` before connecting.
       - Reject IPv4 loopback (`127.0.0.0/8`), RFC1918 (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`), link-local / cloud metadata (`169.254.0.0/16`), CGNAT (`100.64.0.0/10`), `0.0.0.0/8`, and IPv6 loopback (`::1`), link-local (`fe80::/10`), ULA (`fc00::/7`), IPv4-mapped IPv6 (`::ffff:...`).
     - **Acceptance Mode (`ACCEPTANCE_BLOCK_PRODUCTION_REMOTE === 'true'`):** Keep existing `acceptanceNetworkPolicy.ts` strict loopback-only block (`*.onrender.com` and all external hosts blocked).
     - **Redirects:** Pass `redirect: 'manual'` (or `'error'`) in `guardedFetch` for all Central auth/enroll/activate/sync calls so an attacker-controlled URL cannot `302` redirect to `http://169.254.169.254/...` or `http://127.0.0.1:...`.

---

## 5. Exact Proposed File Changes (Design Only — Not Applied)

| File | Planned Change | Purpose |
| :--- | :--- | :--- |
| `server/src/types/express.d.ts` (or `middleware/auth.ts`) | Add `device?: { deviceId: string; deviceName: string; terminalCode: string; isActive: boolean }` to `Express.Request`. | Separate device identity from `req.user`. |
| `server/src/routes/sync.ts` | 1. Remove `req.user = enrUser` (`dev.enrolled_by`) from `syncRouter.use`; set `req.device` instead.<br>2. Only ignore JWT errors on `DEVICE_SYNC_PATHS` when valid `x-device-id`+`x-device-token` authenticate `req.device`.<br>3. Add `AND doe.expires_at > NOW()` to `device_offline_enrollments` query in `/transactions` (line `299`).<br>4. Add helper `resolveSyncActor(req, claimedActorId, allowedRoles?)` for `/transactions`, `/purchases`, `/expenditures`, `/shifts`, `/in-house-settlements`, `/stock-adjustments`.<br>5. Enforce zero-price / unauthorized price-override guard on `/transactions`. | Fix Finding 1 (Admin impersonation + expiry) and Finding 2 (zero-price/discount bypass). |
| `server/src/services/salesService.ts` | Add explicit `allowOfflinePriceDrift?: boolean` / `isTrustedDeviceOfflineSync?: boolean` option (or check in `sync.ts` before `processSale`); block `unitPrice === 0` when `catalogUnitPrice > 0` for non-Admin; emit audit event for price drift `CONFLICT`. | Prevent Cashier zero-price sales while preserving legitimate offline price drift. |
| `server/src/services/hybridSyncService.ts` | In `runHybridSync()`: stop signing fake local-secret Bearer JWTs for Central calls; send `x-device-id` + `x-device-token` (plus optional valid Central `bearerToken` if passed). | Align desktop sync client with strict Central `req.device` auth. |
| `server/src/routes/purchases.ts`, `expenditures.ts`, `catalog.ts`, `payments.ts`, `shifts.ts` | Include `actorId: req.user!.id` in `enqueueSyncOutbox(...)` payloads (and `shifts.ts` `CLOSE`). | Ensure all outbox items carry verifiable staff attribution. |
| `server/src/security/remoteUrlPolicy.ts` *(new)* | Implement `validateRemoteCentralUrl(url)`, `verifyRemoteDnsNotPrivate(url)`, and `createSsrfGuardedFetch(baseFetch)` (`redirect: 'error'`). | Fix Finding 3 SSRF, private-IP/metadata, DNS rebinding, and redirect bypasses. |
| `server/src/routes/hybrid.ts` | 1. Add `requireDesktopOrigin` (`x-kilifi-desktop-secret` when `KILIFI_DESKTOP_SECRET` set) to `/enroll` and `/activate`.<br>2. Add `ALREADY_ENROLLED` (`409`) and `DEVICE_REVOKED` (`403`) checks before `/enroll` and `/activate`.<br>3. Replace raw `z.string().url()` + unguarded `fetch` with `remoteUrlPolicy.ts`. | Fix Finding 3 unauthenticated local enrollment and SSRF. |
| `server/src/routes/auth.ts` | Use `remoteUrlPolicy.ts` when calling `cfg.remoteServerUrl` in online hybrid login. | Prevent SSRF/redirect during Central login. |
| `desktop/main.cjs` & `desktop/ipcSecurity.cjs` | Generate per-launch `KILIFI_DESKTOP_SECRET`, pass to backend env, inject `x-kilifi-desktop-secret` on Electron's own `127.0.0.1:<port>` `/api/hybrid/*` requests; tighten `validateServerUrl` to match `remoteUrlPolicy`. | Protect local enrollment endpoints from other local processes/origins. |

---

## 6. API Compatibility Implications

1. **Browser PWA (`client/src/context/SyncContext.tsx`):**
   - Continues authenticating with Central `Authorization: Bearer <central-jwt>` (`!req.device`).
   - Existing `creatorAuthToken` flow works unchanged.
   - Any PWA attempt by a `CASHIER` to submit `unitPrice < catalogUnitPrice` without `ADMIN` or `discountAuthToken` will now be rejected with item `status: 'ERROR'` instead of silently creating a discounted/free sale.
2. **Existing `COUNTER-1` Windows Installation (`e36ca91`):**
   - `COUNTER-1` (`c0b50f35-dfb6-4fac-a744-67adf9210ac1`) sends an invalid local-secret Bearer token + valid `x-device-id` + `x-device-token`.
   - Under this design, Central ignores the invalid local-secret Bearer token on `DEVICE_SYNC_PATHS` *because* `req.device` is valid, and authenticates `COUNTER-1` as `req.device`.
   - `COUNTER-1` **sales** already include `cashierId` (`salesService.ts:979`), so `COUNTER-1` sales sync seamlessly as long as the cashier's `device_offline_enrollments` record on Central is non-revoked and non-expired (`expires_at > NOW()`).
   - **Important Compatibility Caveat:** `COUNTER-1`'s `e36ca91` build does **not** include `actorId` in `PURCHASE`, `EXPENDITURE`, `STOCK_ADJUSTMENT`, `IN_HOUSE_SETTLEMENT`, or `SHIFT CLOSE` outbox payloads. Once Central removes `req.user = enrUser`, any legacy `COUNTER-1` outbox items of those 5 types lacking `actorId` would be rejected (`REAUTH_REQUIRED` / `ERROR`) until `COUNTER-1` is upgraded or those items are synced prior to deploying the Central change.
3. **Uncommitted Activation-Code WIP (8 modified + 4 untracked files):**
   - The `ALREADY_ENROLLED` / `DEVICE_REVOKED` guard and `requireDesktopOrigin` + `remoteUrlPolicy` apply cleanly on top of `POST /api/hybrid/activate` in `server/src/routes/hybrid.ts` without altering the activation-code database schema (`022_device_activation_codes.sql`) or Central `POST /api/sync/devices/activate` contract.

---

## 7. Database Migration Requirements

- **None required for Phase 0.**
- All required columns already exist in PostgreSQL and SQLite:
  - `pos_devices`: `id`, `device_token_hash`, `is_active`, `enrolled_by`, `terminal_code`.
  - `device_offline_enrollments`: `device_id`, `user_id`, `offline_verifier_hash`, `expires_at`, `revoked_at`.
  - `sales`: `sync_status` (`'SYNCED' | 'CONFLICT'`), `sync_notes`, `created_offline`, `device_id`.
- Uncommitted WIP migration `022_device_activation_codes.sql` remains untouched for its separate feature track.

---

## 8. Offline Transaction Preservation Strategy

1. **Zero Silent Drops:** Queued `sync_outbox` (SQLite) and `pending_sales` (IndexedDB) records are never deleted unless Central returns `SYNCED`, `DEDUPLICATED`, or `CONFLICT`.
2. **Idempotency Preserved:** `clientTxId` + `payload_hash` check in `salesService.ts:140-164` remains untouched, guaranteeing safe retries and deduplication.
3. **Price Drift Preservation:**
   - If an enrolled terminal (`req.device`) submits an offline sale with non-zero price drift (`unitPrice > 0 && unitPrice !== catalogUnitPrice`) while offline:
     - Central accepts and records the sale at the offline `unitPrice`, sets `sync_status = 'CONFLICT'`, appends `Price drift on ...` to `sync_notes`, and records an `OFFLINE_PRICE_DRIFT_CONFLICT` audit entry for manager review.
   - If a `CASHIER` attempts `unitPrice === 0` on an item with `catalogUnitPrice > 0` without `ADMIN` / `discountAuthToken`, Central returns `NEEDS_DISCOUNT_APPROVAL` (on `req.device`) or `ERROR` (on `!req.device`), keeping the outbox item intact for review rather than recording a KSh 0 sale or deleting it.
4. **Stock Discrepancies:** Existing `pendingDiscrepancies` creation (`salesService.ts:611-626`) and negative local stock preservation in `HYBRID_LOCAL_MODE` remain untouched.

---

## 9. Detailed Regression-Test Matrix

| ID | Test Scenario | Expected Result | Target Test File |
| :--- | :--- | :--- | :--- |
| **T1** | Device-token-only request (`x-device-id` + `x-device-token`, no valid Central JWT) to `/api/sync/discrepancies`, `/api/sync/devices`, or `/api/sync/activation-codes` | Rejected `401` (`req.user` is not populated from `dev.enrolled_by`). | `server/src/tests/sync_auth_hardening.test.ts` *(new)* |
| **T2** | Device-token-only `POST /api/sync/transactions` omitting `cashierId` | Item rejected `REAUTH_REQUIRED`; never falls back to `dev.enrolled_by` Admin. | `sync_auth_hardening.test.ts` |
| **T3** | `POST /api/sync/transactions` with `cashierId` whose `device_offline_enrollments.expires_at <= NOW()` | Item rejected `REAUTH_REQUIRED`. | `sync_auth_hardening.test.ts` |
| **T4** | Valid staff-authenticated `POST /api/sync/transactions` & `req.device` + active non-expired `doe` (`cashierId`) | Accepted (`200`, `SYNCED`), attributed to `cashierId` (not `dev.enrolled_by`). | `sync_auth_hardening.test.ts` |
| **T5** | Enrolled `req.device` submits offline sale with non-zero price drift (e.g., catalog KSh 250 -> offline KSh 200) | Sale preserved with `status: 'CONFLICT'` and `Price drift` in `syncNotes`. | `sync_auth_hardening.test.ts` |
| **T6** | Cashier submits `unitPrice: 0` (catalog > 0) via PWA JWT (`!req.device`) or `req.device` without Admin/discount auth | Rejected (`ERROR` / `NEEDS_DISCOUNT_APPROVAL`), zero-price sale NOT created. | `sync_auth_hardening.test.ts` |
| **T7** | Duplicate `clientTxId` replay on `POST /api/sync/transactions` | Returns `DEDUPLICATED` (same payload) or `409`/conflict error (modified payload). | `sync_auth_hardening.test.ts` |
| **T8** | Unauthenticated `POST /api/hybrid/enroll` or `/api/hybrid/activate` missing `x-kilifi-desktop-secret` (when `KILIFI_DESKTOP_SECRET` set) | Rejected `403`. | `hybrid_enrollment_security.test.ts` *(new)* |
| **T9** | `POST /api/hybrid/enroll` or `/activate` when `hybrid-config.json` already has active `deviceToken` or `revoked: true` | Rejected `409 ALREADY_ENROLLED` or `403 DEVICE_REVOKED`. | `hybrid_enrollment_security.test.ts` |
| **T10** | `remoteServerUrl` SSRF: `http://169.254.169.254`, `http://10.0.0.1`, `http://[::1]`, `http://prod.example.com`, DNS rebinding to `127.0.0.1`/`169.254.169.254`, and `302` redirect to private IP | All rejected before outbound socket/request; `https://ice-cream-shop-kilifi-pos.onrender.com` and `ACCEPTANCE_BLOCK_PRODUCTION_REMOTE=true` `127.0.0.1` still work as designed. | `hybrid_enrollment_security.test.ts` |
| **T11** | `COUNTER-1` compatibility simulation: `COUNTER-1` `x-device-id`/`x-device-token` + invalid local Bearer JWT + valid `cashierId` sale | `SYNCED` cleanly without `dev.enrolled_by` impersonation. | `sync_auth_hardening.test.ts` |

---

## 10. Rollback and Deployment Strategy

1. **Pre-Deploy Check:** Before deploying Central changes to Render, verify on `COUNTER-1` (or via Admin/sync logs) that `COUNTER-1` has **0 pending non-sale outbox items** (`PURCHASE`, `EXPENDITURE`, `STOCK_ADJUSTMENT`, `IN_HOUSE_SETTLEMENT`, `SHIFT CLOSE`) queued under `e36ca91`.
2. **Deployment Order:**
   - **Step 1 (Central):** Deploy Central `sync.ts`, `salesService.ts`, and `remoteUrlPolicy.ts` fixes to Render. Existing `COUNTER-1` (`e36ca91`) continues syncing sales via `req.device` + `cashierId` without downtime.
   - **Step 2 (Desktop RC):** Build and verify the updated Windows SQLite installer (with `actorId` on all outbox entities, `KILIFI_DESKTOP_SECRET`, `ALREADY_ENROLLED` guard, and `remoteUrlPolicy`), then upgrade `COUNTER-1` in place preserving `%LOCALAPPDATA%\KilifiPOS-Production-Verification`.
3. **Rollback Plan:**
   - Render rollback: redeploy previous Render commit `e36ca91` from Render dashboard / Git revert commit if an unexpected sync regression occurs.
   - Desktop rollback: previous preserved installer `e36ca91` remains archived; `%LOCALAPPDATA%\KilifiPOS-Production-Verification` SQLite database is untouched by schema changes.

---

## 11. Outstanding Risks and Unresolved Questions

1. **Unresolved Question 1 (`COUNTER-1` Outbox State):** Does `COUNTER-1`'s local SQLite `sync_outbox` currently hold any unsynced `PURCHASE`, `EXPENDITURE`, `STOCK_ADJUSTMENT`, `IN_HOUSE_SETTLEMENT`, or `SHIFT CLOSE` records without `actorId`? Must be confirmed (sync completed) before deploying `sync.ts` changes.
2. **Unresolved Question 2 (Offline Enrollment TTL Duration):** Confirm the current `expires_at` TTL used by `provisionDeviceOfflineEnrollments` (`sync.ts:650+`). If a terminal stays offline longer than the TTL, `doe.expires_at > NOW()` will block both offline login and offline sync attribution until the terminal reconnects and refreshes `/api/sync/snapshot` or `/api/sync/identities/sync`.
3. **Risk — Electron `webRequest` Header Injection Scope:** Ensure `desktop/main.cjs` injects `x-kilifi-desktop-secret` **only** when `details.url.startsWith(\`http://127.0.0.1:\${backendPort}/api/hybrid/\`)` and never attaches it to external URLs or renderer-readable `window` globals.

---

## 12. Exact Implementation Sequence

1. **Create `server/src/security/remoteUrlPolicy.ts`** with HTTPS enforcement, private/metadata IP blocking, DNS lookup check, and `redirect: 'error'` fetch wrapper (preserving `acceptanceNetworkPolicy.ts` for acceptance mode).
2. **Update `server/src/types/express.d.ts` (or `middleware/auth.ts`)** to add `req.device`.
3. **Update `server/src/routes/sync.ts` and `server/src/services/salesService.ts`**:
   - Remove `req.user = enrUser` (`dev.enrolled_by`) from `syncRouter.use`.
   - Enforce `doe.expires_at > NOW()` and `resolveSyncActor(...)` across all 6 sync routes.
   - Enforce dual-path zero-price / unauthorized discount guard while preserving non-zero offline price drift as `CONFLICT`.
4. **Update `server/src/services/hybridSyncService.ts` and outbox producers** (`purchases.ts`, `expenditures.ts`, `catalog.ts`, `payments.ts`, `shifts.ts`) to include `actorId` and stop signing fake local JWTs in `runHybridSync`.
5. **Update `server/src/routes/hybrid.ts`, `server/src/routes/auth.ts`, `desktop/main.cjs`, and `desktop/ipcSecurity.cjs`**:
   - Add `KILIFI_DESKTOP_SECRET` IPC header verification on `/api/hybrid/enroll` and `/api/hybrid/activate`.
   - Add `ALREADY_ENROLLED` / `DEVICE_REVOKED` guards.
   - Wire `remoteUrlPolicy.ts` into `/enroll`, `/activate`, and hybrid `/auth/login`.
6. **Add & Run Regression Tests** (`sync_auth_hardening.test.ts`, `hybrid_enrollment_security.test.ts`, plus full server/client/SQLite test suites).
7. **Review Diff, Verify WIP Preservation**, and stop for explicit deployment authorization before committing/pushing/deploying.

---

## Phase 0B — Design Corrections

This section supersedes conflicting assumptions in Sections 4–12 above where stronger cryptographic guarantees, fail-closed Electron IPC isolation, pinned-DNS SSRF prevention, and deterministic price/discount rules are required.

### 0B.1 Revised Trust Model

1. **Why `actorId` and `cashierId` Alone Cannot Establish Staff Identity:**
   - `cashierId` (on `SALE` outbox payloads) and `actorId` (on non-sale outbox payloads) are **self-asserted JSON fields** inside a request body.
   - If Central trusts a raw UUID in `tx.cashierId` or `item.actorId` solely because `req.device` (`x-device-id` + `x-device-token`) is valid, then **anyone who extracts `hybrid-config.json`** (or compromises the terminal's local SQLite/filesystem) can forge an HTTP request to `/api/sync/purchases`, `/api/sync/stock-adjustments`, or `/api/sync/transactions` claiming `actorId: <any_enrolled_admin_uuid>` and execute `ADMIN`-privileged operations without ever knowing that Admin's password or holding a Central-issued staff credential.
   - Similarly, **local JWTs signed with the desktop's local `jwtSecret` must never be trusted by Central**, because `hybrid-config.json` is readable on the terminal and its `jwtSecret` is self-signed by the client.

2. **Two-Factor Trust Separation (`req.device` × `req.staff`):**
   - **Device Identity (`req.device`):** Proven by `x-device-id` + `x-device-token` (`pos_devices.device_token_hash`, `is_active = TRUE`). Proves *which physical/enrolled terminal* is talking. **Grants zero human staff privileges** and **never** populates `req.user` from `pos_devices.enrolled_by`.
   - **Staff Identity (`req.staff` / `req.user`):** Proven *only* by a **Central-signed cryptographic credential**:
     - **Online Staff JWT:** `Authorization: Bearer <central-jwt>` (or `tx.creatorAuthToken`), signed with Central `env.jwtSecret` (`HS256`), verified against `users.is_active = TRUE` and `users.token_version`.
     - **Offline Staff Authorization Credential (`staffOfflineAuthToken`):** A Central-issued, device-bound, HMAC/JWT-signed credential (see Section 0B.2) issued when a staff member actually authenticates, stored in SQLite/session for that staff member on that specific device, and attached to queued outbox items (`creatorAuthToken` / `staffOfflineAuthToken`).
   - **Why `x-device-id` + `x-device-token` Alone Cannot Impersonate an ADMIN or MANAGER:**
     - Possession of `x-device-id` + `x-device-token` only authenticates `req.device`. It can pull non-secret catalog/identity snapshots (`/api/sync/snapshot`, `/api/sync/identities/sync`), but **cannot** execute `/api/sync/purchases`, `/api/sync/stock-adjustments`, `/api/sync/transactions`, or `/api/sync/discrepancies` as an `ADMIN`/`MANAGER` unless accompanied by a valid Central-signed staff credential (`central-jwt` or `staffOfflineAuthToken`) whose `sub` holds that role.

---

### 0B.2 Staff Authorization Protocol (Central-Issued, Device-Bound Offline Credential)

To allow genuine offline operations (`SALE`, `PURCHASE`, `EXPENDITURE`, `SHIFT`, `IN_HOUSE_SETTLEMENT`, `STOCK_ADJUSTMENT`) to synchronize securely without trusting raw `actorId`/`cashierId` or local `jwtSecret` tokens:

1. **Credential Format (`staffOfflineAuthToken`):**
   - Signed by Central using a dedicated domain-separated key derived from Central `env.jwtSecret` (`HMAC-SHA256(env.jwtSecret, 'offline-staff-auth-v1')`, `HS256` JWT).
   - **Claims:**
     - `purpose: 'offline_staff_auth'`
     - `sub`: Central `users.id` (UUID)
     - `deviceId`: Target `pos_devices.id` (UUID) — **strictly bound to one device**
     - `role`: Snapshot role at issuance (`ADMIN` | `MANAGER` | `CASHIER`) — re-checked against live Central DB on verification!
     - `tokenVersion`: Central `users.token_version` at issuance
     - `jti`: Unique token ID (UUID)
     - `iat`, `exp`: Bounded to `min(now + offlineTtlDays, doe.expires_at)`.

2. **Issuance:**
   - **During Online Hybrid Login (`POST /api/auth/login` on Central):** When an enrolled device (`x-device-id` + `x-device-token` verified, or `deviceId` verified against `device_offline_enrollments`) authenticates a staff user online, Central returns `offlineStaffAuthToken` alongside the online `token`.
   - **During Offline Login (`POST /api/hybrid/offline-login` on Desktop):** Desktop cannot mint Central-signed tokens! Instead, the desktop caches the user's latest `offline_staff_auth_token` in local SQLite (`device_offline_enrollments` or `local_staff_sessions`) when they log in online or enroll, and attaches that cached Central-signed `offlineStaffAuthToken` to `sync_outbox` payloads created during their offline session.
   - *(Note: On-disk local SQLite storage must restrict file permissions to the OS user profile and never expose `offlineStaffAuthToken` in `/api/hybrid/status` or logs.)*

3. **Storage, Expiry, Revocation, and `token_version` Handling:**
   - **Local Storage:** Stored per `(device_id, user_id)` in local SQLite (`device_offline_enrollments.offline_staff_auth_token` or a local-only column) and embedded into `sync_outbox.payload_json.staffOfflineAuthToken` at transaction creation time.
   - **Central Verification (`verifyOfflineStaffAuthToken` on Central `/api/sync/*`):**
     1. Require valid `req.device` (`x-device-id` + `x-device-token`).
     2. Verify JWT signature with Central's `'offline-staff-auth-v1'` key, `purpose === 'offline_staff_auth'`, and `exp > now`.
     3. Verify `claims.deviceId === req.device.deviceId` (cross-device replay rejected `403` / `REAUTH_REQUIRED`).
     4. Query Central DB:
        ```sql
        SELECT u.id, u.role, u.is_active, u.token_version,
               u.can_manage_products, u.can_manage_inventory,
               u.can_authorize_discounts, u.can_manage_recipes,
               u.can_manage_suppliers_purchases, u.can_manage_shifts,
               doe.expires_at, doe.revoked_at
        FROM users u
        JOIN device_offline_enrollments doe ON doe.user_id = u.id
        WHERE u.id = $1 AND doe.device_id = $2
        ```
     5. Reject (`REAUTH_REQUIRED` / `401`) if:
        - User not found or `u.is_active !== true`
        - `u.token_version !== claims.tokenVersion` (password change / forced logout invalidates all prior offline staff tokens!)
        - `doe.revoked_at !== null` or `doe.expires_at <= NOW()`
     6. **Role Enforcement:** Enforce endpoint permissions against **live Central `u.role` and `u.can_*` flags** (e.g., `ADMIN`/`MANAGER` for `/purchases` and `/stock-adjustments`; `canManageShifts` for shifts), never trusting the token's `claims.role` alone if the user was demoted on Central!
     7. **Actor Binding:** Ensure `payload.cashierId` / `payload.actorId` (if present) equals `claims.sub`. Every queued operation is thus cryptographically bound to both its actual staff actor (`claims.sub`) and its terminal (`claims.deviceId`).

---

### 0B.3 Exact Price and Discount Decision Table

To eliminate any contradiction between preserving genuine offline price drift and blocking Cashier zero-price/discount abuse:

1. **Core Principles:**
   - **Zero-price (`unitPrice === 0` when `catalogUnitPrice > 0`) and negative-price (`unitPrice < 0`) are NEVER treated as normal price drift.**
   - **Online / Non-Device Sync (`!req.device`, e.g., browser PWA `SyncContext.tsx` or direct API call):** Must use Central `catalogUnitPrice` unless `effectiveActor.role === 'ADMIN'` or a valid `discountAuthToken` covers the reduction.
   - **Enrolled Device Offline Sync (`req.device` + valid `staffOfflineAuthToken` or `creatorAuthToken`):**
     - Legitimate offline price drift occurs when Central's `products.price` changes after the terminal's `lastSyncedAt`, so the terminal sold at the *previously synced catalog price*.
     - Rather than an arbitrary percentage heuristic that conflicts with "preserve all non-zero drift", **preserve any positive (`unitPrice > 0`) offline price drift as `CONFLICT`**, while **blocking `unitPrice <= 0` (when `catalogUnitPrice > 0`) for non-Admin without `discountAuthToken`**.
     - Furthermore, any price reduction below `catalogUnitPrice` on `!req.device` (or `unitPrice === 0` on `req.device`) requires `discountAuthToken` bound to `clientTxId` and total effective discount (`discountAmount + sum(max(0, catalogUnitPrice - unitPrice) * qty)`).

2. **Exact Decision Table:**

| Origin & Actor | `item.unitPrice` vs `catalogUnitPrice` | `discountAmount` & `discountAuthToken` | Server Action & Status | Outbox / Transaction Preservation |
| :--- | :--- | :--- | :--- | :--- |
| Any | `unitPrice < 0` or non-finite | Any | **Reject `400` / `ERROR`** (Zod schema). | Never settled; stays failed/rejected. |
| `!req.device` (`CASHIER`/`MANAGER`) | `unitPrice !== catalogUnitPrice` (esp. `0` or lower) | Without `discountAuthToken` covering `(catalogUnitPrice - unitPrice) * qty + discountAmount` | **Reject item `ERROR`** (`Unauthorized price override`). | Not settled; original `clientTxId` never written at tampered price. |
| `!req.device` (`ADMIN`) | Any `unitPrice >= 0` | Validated against `subtotal` | **Accept `SYNCED`** (or `CONFLICT` if price differs from catalog, audited). | Preserved with `clientTxId` idempotency. |
| `req.device` (`CASHIER`/`MANAGER`) | `unitPrice === 0` where `catalogUnitPrice > 0` | No valid `discountAuthToken` covering full price | **Return `NEEDS_DISCOUNT_APPROVAL`** (HTTP `200` batch item status). | **Never deleted or settled.** Retained in `sync_outbox` (`FAILED` / `NEEDS_DISCOUNT_APPROVAL`) with original `clientTxId` until Admin approves/supplies `discountAuthToken`. |
| `req.device` (`CASHIER`/`MANAGER`) | `unitPrice > 0` and `unitPrice !== catalogUnitPrice` (genuine offline price drift) | `discountAmount === 0` (or valid `discountAuthToken` for `discountAmount`) | **Accept and record sale at `unitPrice`** with **`sync_status = 'CONFLICT'`**, `syncNotes` detailing drift, and `OFFLINE_PRICE_DRIFT_CONFLICT` audit log. | Original offline sale and `clientTxId` preserved for manager review; stock reconciled. |
| `req.device` (`CASHIER`) | `unitPrice === catalogUnitPrice` | `discountAmount > 0` **without** valid `discountAuthToken` | **Return `NEEDS_DISCOUNT_APPROVAL`**. | **Never deleted or settled.** Retained in `sync_outbox` with original `clientTxId`. |
| `req.device` (`CASHIER`) | `unitPrice === catalogUnitPrice` | `discountAmount > 0` **with** valid `discountAuthToken` (`targetType='SALE'`, `clientTxId` & `cashierId` match, `effectiveDiscount <= maxDiscountAmount`) | **Consume `jti` atomically** (`consumed_discount_authorizations`) and **Accept `SYNCED`**. | Replay with same `clientTxId` hits idempotency check (`DEDUPLICATED`) before `jti` re-consumption. |

3. **Binding Discount Authorization to Transaction & Amount:**
   - `discountAuth.ts` already enforces `targetType: 'SALE'`, `clientTxId`, `cashierId`, and `maxDiscountAmount`.
   - Update `salesService.ts` so `effectiveDiscount = discountAmount + sum(max(0, catalogUnitPrice - unitPrice) * item.quantity)` must be `<= claims.maxDiscountAmount` whenever `discountAuthToken` is used to authorize a price override or discount.

---

### 0B.4 Electron Capability Security Design

1. **Preferred Architecture — Narrow Main-Process IPC Proxy (Zero Secret in Renderer/WebRequest):**
   - Instead of calling `POST http://127.0.0.1:<port>/api/hybrid/enroll` or `/api/hybrid/activate` directly from renderer `fetch()`, route enrollment/activation exclusively through a dedicated Electron `ipcMain.handle('kilifi:hybrid-enroll', ...)` / `ipcMain.handle('kilifi:hybrid-activate', ...)` handler in `desktop/main.cjs` exposed via `desktop/preload.cjs` (`contextIsolation: true`, `nodeIntegration: false`).
   - `desktop/main.cjs` generates `KILIFI_DESKTOP_SECRET = crypto.randomBytes(32).toString('hex')` at startup, passes it to the backend child process via `env.KILIFI_DESKTOP_SECRET`, and **never** sends it to any renderer process, `preload.cjs` API, console log, or external URL.
   - `main.cjs` validates the IPC sender (`event.senderFrame` / `event.sender === mainWindow.webContents` and exact expected origin `http://127.0.0.1:${port}` or `file://.../setup.html`), and calls `http://127.0.0.1:${port}/api/hybrid/enroll` (or `/activate`) directly from the **Node main process** with `x-kilifi-desktop-secret`.

2. **Defense-in-Depth If Renderer `fetch` Remains During Transition:**
   - If any renderer path still posts to `/api/hybrid/enroll` or `/api/hybrid/activate` during migration, `webRequest.onBeforeSendHeaders` in `main.cjs` must **only** attach `x-kilifi-desktop-secret` when ALL four checks pass:
     1. `details.webContentsId === mainWindow.webContents.id`
     2. `details.frame` is the main frame (`frame.parent === null` and `frame.url` is exact `http://127.0.0.1:${port}/...` or `file://.../setup.html`)
     3. `details.initiator` / `Origin` matches `http://127.0.0.1:${port}` (or `null` for local `setup.html`)
     4. Exact destination URL is `http://127.0.0.1:${port}/api/hybrid/enroll` or `http://127.0.0.1:${port}/api/hybrid/activate` (never wildcard `/api/*` or external hosts).

3. **Fail-Closed Production Behaviour:**
   - In `server/src/routes/hybrid.ts`, when `isHybridLocalEnabled()` is true:
     - If `process.env.KILIFI_DESKTOP_SECRET` is **absent/empty** in production (`NODE_ENV === 'production'` and `ALLOW_UNAUTHENTICATED_LOCAL_ENROLL !== 'true'`), `/api/hybrid/enroll` and `/api/hybrid/activate` **fail closed with `503 Service Unavailable`** (`DESKTOP_CAPABILITY_UNCONFIGURED`).
     - When `KILIFI_DESKTOP_SECRET` is set, compare `req.headers['x-kilifi-desktop-secret']` using `crypto.timingSafeEqual`; any mismatch or missing header returns **`403 Forbidden`**.

---

### 0B.5 SSRF and DNS Rebinding Connection Strategy

1. **Unified Policy (`server/src/security/remoteUrlPolicy.ts`):**
   - Applied identically to:
     - `POST /api/hybrid/enroll`
     - `POST /api/hybrid/activate`
     - `POST /api/auth/login` (hybrid Central call)
     - `runHybridSync()` / `POST /api/hybrid/sync`
   - Keep `acceptanceNetworkPolicy.ts` (`ACCEPTANCE_BLOCK_PRODUCTION_REMOTE === 'true'`) active as an additional strict loopback-only override for acceptance tests.

2. **Validation & Mixed-DNS Rejection:**
   - Parse URL; reject non-HTTP(S), embedded credentials, and non-HTTPS hosts (except explicit `127.0.0.1` / `localhost` when `ALLOW_LOCAL_HTTP_CENTRAL === 'true'` or `NODE_ENV !== 'production'`).
   - Resolve `dns.lookup(hostname, { all: true, verbatim: true })` (or `net.isIP` if literal IP).
   - **Reject if DNS returns zero records OR if ANY returned IP in the answer set is private/special-use** (rejecting mixed public+private DNS answers!).
   - **Blocked IP Ranges (IPv4, IPv6, and IPv4-mapped IPv6 `::ffff:a.b.c.d` normalized to IPv4 before checking):**
     - IPv4: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT), `127.0.0.0/8` (loopback, unless explicit local dev/acceptance mode), `169.254.0.0/16` (link-local / cloud metadata), `172.16.0.0/12`, `192.0.0.0/24`, `192.0.2.0/24`, `192.168.0.0/16`, `198.18.0.0/15`, `198.51.100.0/24`, `203.0.113.0/24`, `224.0.0.0/4` (multicast), `240.0.0.0/4` (reserved/broadcast).
     - IPv6: `::/128`, `::1/128` (unless explicit local dev/acceptance), `::ffff:0:0/96` (unwrapped and checked against IPv4 rules!), `64:ff9b::/96` (NAT64), `100::/64`, `2001:db8::/32`, `fc00::/7` (ULA), `fe80::/10` (link-local), `ff00::/8` (multicast).

3. **Pinning Validated DNS Addresses & Preserving TLS SNI/Hostname Verification:**
   - **Do NOT** rewrite the URL string to `https://<ip>/...` (which breaks TLS SNI and certificate hostname verification).
   - Instead, use Node's `https.request` / `undici` `Agent` with a custom `lookup(hostname, options, callback)` function:
     - Validate all DNS records once via `validateAndResolveRemoteHost(hostname)`.
     - Return **only the validated pinned IP(s)** from that resolution directly to Node's TLS socket connector (`tls.connect` / `https.Agent`), so **the TCP socket connects to the exact validated IP while TLS `servername` (SNI) and certificate SAN verification still validate the original `hostname`**!
     - Set `redirect: 'error'` on all `fetch` / `undici` requests so `301`/`302`/`303`/`307`/`308` redirects cannot bypass DNS pinning.

---

### 0B.6 Offline TTL Renewal & Legacy Outbox Compatibility

1. **Renewing Expired Offline Enrollment Without Losing Pending Sales:**
   - Currently `doe.expires_at` defaults to 30 days (`sync.ts:700`), and `runHybridSync()` updates local `users` + `device_offline_enrollments` whenever `/api/sync/snapshot` or `/api/sync/identities/sync` succeeds.
   - If a terminal's offline enrollment expires while `sync_outbox` still holds pending sales:
     - **Queued `sync_outbox` items are NEVER deleted** (`FAILED` + `REAUTH_REQUIRED` keeps them in SQLite).
     - Any **online** login (`POST /api/auth/login` with Central connectivity) by that staff user (or an `ADMIN`) **automatically refreshes `doe.expires_at` on Central** for that active `deviceId` (extending TTL by `offlineTtlDays`) and issues a fresh `offlineStaffAuthToken` + `snapshot` refresh.
     - Upon the next `runHybridSync()`, items that failed with `REAUTH_REQUIRED` because `doe.expires_at` had expired (or whose `offlineStaffAuthToken` expired) can either be retried with the active Central `bearerToken` (`POST /api/hybrid/sync` with user JWT) or re-stamped with the freshly issued `offlineStaffAuthToken` for that **same `user_id`**, preserving the original `clientTxId` and preventing duplicates via Central idempotency.

2. **Safe Treatment of Legacy Outbox Records Missing `actorId`:**
   - **Existing `SALE` outbox rows (`e36ca91`):** Already contain `cashierId` (`salesService.ts:979`). They do **not** contain `staffOfflineAuthToken`.
   - **Existing non-sale outbox rows (`PURCHASE`, `EXPENDITURE`, `STOCK_ADJUSTMENT`, `IN_HOUSE_SETTLEMENT`, `SHIFT CLOSE`):** Under `e36ca91`, these lack both `actorId` and `staffOfflineAuthToken`.
   - **Read-Only `COUNTER-1` Pre-Deployment Inspection (Required Before Deploying Central Changes):**
     - Before deploying `sync.ts` changes to Render, run a **strictly read-only** SQLite query on `COUNTER-1`'s profile (`%LOCALAPPDATA%\KilifiPOS-Production-Verification`) and any other active terminal:
       ```sql
       SELECT entity_type, status, COUNT(*) AS cnt
       FROM sync_outbox
       WHERE status != 'SYNCED'
       GROUP BY entity_type, status;
       ```
     - If any non-`SYNCED` rows exist on `COUNTER-1`, complete a normal online sync on `COUNTER-1` **before** deploying the stricter Central `sync.ts` build, verifying `COUNT(*) = 0` for `PENDING`/`FAILED`/`SYNCING`.
   - **Strict Central Policy After Pre-Deploy Drain:** Once `COUNTER-1` is confirmed drained (0 legacy unsigned outbox rows) and upgraded, Central requires `central-jwt` OR (`req.device` + valid `staffOfflineAuthToken`) on all sync endpoints—no `actorId`-only fallback.
   - *(If an emergency transitional window were ever needed for an un-upgraded terminal with queued legacy `SALE`s, it would have to be explicitly time-bounded and restricted solely to `cashierId` with `doe.expires_at > NOW()` and `CASHIER` role—never `ADMIN`/`MANAGER`—and disabled immediately after upgrade.)*

---

### 0B.7 Updated Regression Tests

Add to the Section 9 matrix:
- **T12 (`sync_auth_hardening.test.ts`):** `req.device` + raw `actorId`/`cashierId` (without valid Central `staffOfflineAuthToken` or Central JWT) is rejected `REAUTH_REQUIRED` on `/transactions`, `/purchases`, `/expenditures`, `/shifts`, `/in-house-settlements`, `/stock-adjustments`.
- **T13 (`sync_auth_hardening.test.ts`):** Local-secret-signed JWT + valid `req.device` is rejected from `ADMIN`/`MANAGER` routes and cannot spoof `req.user`.
- **T14 (`sync_auth_hardening.test.ts`):** `staffOfflineAuthToken` minted for `device-A` replayed with `device-B` credentials is rejected; `staffOfflineAuthToken` invalidated immediately when Central `users.token_version` increments (password change) or `users.role` is demoted (`MANAGER` -> `CASHIER` blocked from `/purchases`).
- **T15 (`sync_auth_hardening.test.ts`):** `NEEDS_DISCOUNT_APPROVAL` on `unitPrice: 0` or unapproved discount leaves `sync_outbox` row intact (not deleted, not settled), and subsequent retry with valid `discountAuthToken` bound to `clientTxId` & `effectiveDiscount <= maxDiscountAmount` succeeds cleanly once (`jti` consumed, replay returns `DEDUPLICATED`).
- **T16 (`hybrid_enrollment_security.test.ts`):** Missing `KILIFI_DESKTOP_SECRET` in `NODE_ENV=production` fails closed (`503`) on `/api/hybrid/enroll` and `/api/hybrid/activate`; IPC proxy rejects non-main-frame / foreign-origin callers.
- **T17 (`hybrid_enrollment_security.test.ts`):** Mixed DNS response (`['93.184.216.34', '169.254.169.254']`), IPv4-mapped IPv6 (`::ffff:127.0.0.1`, `::ffff:169.254.169.254`), DNS rebinding between validation and socket connect (custom pinned `lookup` test), and `302` redirect to `127.0.0.1` are all rejected; valid `https://` hostname preserves TLS SNI verification against pinned IP.

---

### 0B.8 Updated Deployment Prerequisites and Rollback Plan

1. **Prerequisites (Strict Order):**
   - **Pre-1:** Read-only check of `COUNTER-1` `sync_outbox` confirms `0` non-`SYNCED` items (or drain via normal sync while `e36ca91` is still live on Render).
   - **Pre-2:** Confirm all Phase 0 regression tests (T1–T17) and existing server/client/SQLite suites pass locally in isolated test environments.
   - **Pre-3:** Deploy updated Windows Desktop RC to `COUNTER-1` (in-place upgrade preserving `%LOCALAPPDATA%\KilifiPOS-Production-Verification`) **or** coordinate simultaneous Central + `COUNTER-1` rollout so `COUNTER-1` immediately issues/caches `staffOfflineAuthToken` on next login.
   - **Pre-4:** Deploy Central security update to Render.
2. **Rollback Plan:**
   - If `COUNTER-1` experiences sync rejections after Central deploy, revert Render to `e36ca91` immediately; `COUNTER-1`'s `sync_outbox` preserves all queued items (`FAILED` with backoff, zero data loss) and will sync automatically once rolled back or once `COUNTER-1` is upgraded and re-authenticated online.

---

### 0B.9 Remaining Unresolved Risks

1. **Offline First-Use Before Online Login on Upgraded Terminal:** If a cashier logs in **offline** on an upgraded terminal *before* ever logging in online after the upgrade, they will not yet have a cached `staffOfflineAuthToken`. Mitigation: Require one online login (or provision `staffOfflineAuthToken` per user during `/api/sync/identities/sync`? **No**—never distribute bearer-like staff auth tokens for all staff to a shared device snapshot, as that would let anyone with device credentials impersonate any staff member! Each staff member's `staffOfflineAuthToken` must be issued **only** when that staff member authenticates online with their password, OR offline-queued items created after offline-password-login wait for that staff member's next online authentication / manager sync approval).
2. **Render Outbound Egress & DNS Caching:** Pinned DNS `lookup` must resolve fresh per request (no stale IP caching across requests) so legitimate CDN/Render IP rotations still succeed while TOCTOU rebinding within a single request is prevented.

---

## Phase 0C — Final Design Corrections

This section specifies the final, authoritative design corrections across snapshot confidentiality, three-stage rollout, credential renewal, mixed-actor batch isolation, discount atomicity, pinned SSRF transport, outbox retry state transitions, mandatory Electron main-process IPC proxy, `COUNTER-1` compatibility, and regression tests **T18–T23**.

---

### 0C.1 Snapshot Confidentiality (`/api/sync/snapshot` and `/api/sync/identities/sync`)

- **Security Requirement:** Define explicit field-level response allowlists for `/api/sync/snapshot` and `/api/sync/identities/sync`. Prohibit Central `users.password_hash` and reusable staff authorization credentials (`staffOfflineAuthToken`, JWTs, or other users' tokens) from being distributed to terminals via shared snapshots.
- **Threat Prevented:** Compromise of a single counter PC's SQLite file (`kilifi-pos.sqlite`) or device credentials (`x-device-id` + `x-device-token`) cannot harvest offline-crackable Central `scrypt` password hashes for every shop Admin/Manager or mint/replay reusable staff authorization credentials for other employees.
- **Intended Implementation Behaviour:**
  - **`GET /api/sync/snapshot` Allowlist:**
    - `categories`: `id, name, sort_order, is_active`
    - `flavours`: `id, name, stock_units, is_active`
    - `products`: `id, category_id, flavour_id, name, base_price, toppings_price, stock_units, low_stock_threshold, is_active, purchase_unit, consumption_unit, scoops_per_packet, requires_flavour` (strictly omit `last_purchase_cost` for device/Cashier snapshots)
    - `suppliers`: `id, name, contact_name, phone, email, is_active`
    - `ingredients`: `id, name, unit_of_measure, current_stock, low_stock_threshold, purchase_cost, conversion_factor` (only when needed for recipes/POS, never `password_hash`)
    - `settings`: non-secret shop configuration keys only (explicit allowlist: `tax_config`, `receipt_footer`, `shop_profile`)
    - `enrolledUsers`: `id, username, full_name, email, email_verified, role, is_active, token_version, can_manage_*` (metadata + authorization state only — **never** Central `users.password_hash` and **never** `staffOfflineAuthToken` for other staff).
    - `deactivatedUserIds`: `id[]`
  - **`POST /api/sync/identities/sync` Allowlist:** Same explicit user metadata allowlist (`id, username, full_name, role, is_active, token_version, can_manage_*`, `expires_at`, `revoked_at`); **never** returns `password_hash` or `staffOfflineAuthToken`.
- **Offline Verifier Contract — Option (a) Selected (Terminal-Local Scrypt Verifier):**
  1. Never distribute Central `users.password_hash` through `/api/sync/snapshot` or `/api/sync/identities/sync`.
  2. Never copy the Central password hash directly into the local SQLite database.
  3. Generate a separate terminal-specific scrypt verifier (`hashPassword(password)` using a fresh random 16-byte salt and `N=16384, r=8, p=1` scrypt parameters, bound with `HMAC-SHA256(deviceTokenHash, "${deviceId}:${userId}:${localHash}")`) only following successful online staff authentication (`POST /api/auth/login`).
  4. Protect the verifier and local device secrets at rest using desktop-protected storage (Electron `safeStorage` / Windows DPAPI where available, plus restricted OS user-profile permissions).
  5. Never persist plaintext passwords anywhere on disk or in logs.
  6. Associate each verifier strictly with `(device_id, user_id)` in `device_offline_enrollments` so it is bound to the exact staff identity and terminal.
  7. Offline authentication (`/api/hybrid/offline-login` and local fallback) cannot change the original staff identity or impersonate another user.
  8. Refresh the terminal-local verifier, `staffOfflineAuthToken`, and cached authorization state (`role`, `can_manage_*`, `token_version`, `expires_at`) on each subsequent successful online authentication.
  9. When Central becomes reachable, `/api/sync/snapshot`, `/api/sync/identities/sync`, and online `/api/auth/login` immediately propagate `is_active = FALSE` deactivation, `token_version` increments, and `role`/`can_manage_*` changes into SQLite (`GREATEST` for local logout `token_version` preservation), invalidating deactivated/revoked accounts and stale `staffOfflineAuthToken`s.
  10. If the protected verifier is missing, corrupted, malformed JSON, fails `timingSafeEqual` HMAC binding, or cannot be decrypted, **fail closed (`401`)** — never fall back to Central password hashes or device identity.
- **Regression Test:** **T18 (`sync_auth_hardening.test.ts`)** — Verify `/api/sync/snapshot` and `/api/sync/identities/sync` responses contain no `password_hash`, no `staffOfflineAuthToken`, and no `last_purchase_cost` on device-only or Cashier requests, and verify local-only verifier behavior on offline login.
- **Unresolved Assumptions:** Staff who have never logged in online on a terminal must authenticate online once before using offline login on that terminal.

---

### 0C.2 Three-Stage Deployment Model

- **Security Requirement:** Separate rollout into three non-breaking stages: (1) Central Compatibility Release, (2) Upgraded Desktop Release, (3) Strict Central Enforcement Release.
- **Threat Prevented:** Avoids locking out live terminals (`COUNTER-1`) before they have cached `staffOfflineAuthToken` credentials, while preventing indefinite retention of weak fallback paths.
- **Intended Implementation Behaviour:**
  1. **Stage 1 — Central Compatibility Release:**
     - Central `POST /api/auth/login` issues `staffOfflineAuthToken` whenever valid `x-device-id` + `x-device-token` accompany an online login, and `POST /api/sync/devices/enroll` issues `staffOfflineAuthToken` for the enrolling Admin.
     - Central removes `dev.enrolled_by` Admin impersonation (`syncRouter.use` sets `req.device` only) and enforces `doe.expires_at > NOW()`, while verifying `staffOfflineAuthToken` whenever present.
  2. **Stage 2 — Upgraded Desktop Release:**
     - Deploy updated Windows Desktop RC to `COUNTER-1` (and new terminals) with mandatory main-process IPC proxy, DPAPI `safeStorage`, `staffOfflineAuthToken` caching/attachment, and `actorId` on all outbox producers.
     - Staff authenticate online once on the upgraded terminal to receive and cache their personal `staffOfflineAuthToken`.
  3. **Stage 3 — Strict Central Enforcement Release:**
     - Once `COUNTER-1` and all active terminals are confirmed upgraded and drained (`0` unsigned outbox rows), Central rejects any sync mutation item lacking a valid Central JWT (`req.user` / `creatorAuthToken`) or a valid device-bound `staffOfflineAuthToken`.
- **Regression Test:** **T11 & T12 (`sync_auth_hardening.test.ts`)** — Verify Stage 1 token issuance on online login + Stage 3 rejection of raw `actorId`/`cashierId` without `staffOfflineAuthToken`.
- **Unresolved Assumptions:** All active terminals must complete at least one online login after Stage 2 upgrade before Stage 3 strict enforcement is enabled.

---

### 0C.3 Credential Renewal Without Actor/Transaction Mutation

- **Security Requirement:** Credential renewal (`REAUTH_REQUIRED` recovery) must preserve the original `actor` (`cashierId`/`actorId`), `deviceId`, `clientTxId`, `items`, `quantities`, `unitPrice`, `discounts`, and audit history. An Admin must never silently reauthorize another staff member's queued operation as if the Admin were the original actor.
- **Threat Prevented:** Prevents silent actor-substitution (`CASHIER` sale re-attributed to `ADMIN`), receipt tampering, or duplicate transaction IDs during credential refresh.
- **Intended Implementation Behaviour:**
  - When a `sync_outbox` item fails with `REAUTH_REQUIRED`, it remains in `sync_outbox` with `status = 'FAILED'` and its original `payload_json` (`clientTxId`, `cashierId`/`actorId`, `items`, `payments`, `soldAt`) immutable.
  - Only an online login by the **same `user_id` (`payload.cashierId || payload.actorId`) on the same `deviceId`** refreshes `staff_offline_tokens_v1[userId]`, and `runHybridSync()` attaches the renewed `staffOfflineAuthToken` in-flight without mutating `clientTxId`, quantities, prices, discounts, or `cashierId`/`actorId`.
  - If an Admin logs in on that terminal, the Admin's token **must not** overwrite or authorize the Cashier's pending `REAUTH_REQUIRED` item.
- **Regression Test:** **T19 (`sync_auth_hardening.test.ts`)** — Queue a Cashier sale, expire/invalidate the Cashier's token (`REAUTH_REQUIRED`), log in as `ADMIN` (must NOT clear/steal the Cashier's item), then re-authenticate as the **same Cashier** online and verify the item syncs with the original `clientTxId`, `cashierId`, prices, and audit trail.
- **Unresolved Assumptions:** If a staff member leaves the shop permanently with unsynced `REAUTH_REQUIRED` items, an explicit Manager/Admin override workflow (audited as `ADMIN_OVERRIDE_SYNC`, preserving `originalCashierId`) would be required separately rather than silent actor replacement.

---

### 0C.4 Mixed-Actor Batch Isolation

- **Security Requirement:** Every item inside a batch sync request (`/transactions`, `/purchases`, `/expenditures`, `/shifts`, `/in-house-settlements`, `/stock-adjustments`) must be authenticated and authorized independently. Neither a request-level credential nor one item's credential may authorize another item in the same batch.
- **Threat Prevented:** Privilege smuggling where a `CASHIER` piggybacks an `ADMIN`/`MANAGER` item (or another cashier's sale) onto a batch containing one valid item or request header.
- **Intended Implementation Behaviour:**
  - In `runHybridSync()` and Central batch endpoints, **never** share `item[0]`'s `staffOfflineAuthToken` or `creatorAuthToken` across `item[1..n]`.
  - For each item `i` in `batch`:
    - Resolve `actorOutcome_i = resolveSyncActor(req, item_i)` independently.
    - Verify `item_i.cashierId` / `item_i.actorId` matches `actorOutcome_i.user.id`.
    - Enforce endpoint role/permission checks (`ADMIN`/`MANAGER`/capabilities) against `actorOutcome_i.user` for `item_i` alone.
    - Return per-item status (`SYNCED`, `REAUTH_REQUIRED`, `ERROR`, etc.) without aborting valid sibling items.
- **Regression Test:** **T20 (`sync_auth_hardening.test.ts`)** — Submit a single `POST /api/sync/transactions` batch containing: Item 1 with valid Cashier-A `staffOfflineAuthToken`, Item 2 with valid Admin `staffOfflineAuthToken`, and Item 3 claiming Cashier-B with **no** token (or Cashier-A's token). Verify Item 1 & Item 2 return `SYNCED` with their respective actors, and Item 3 returns `REAUTH_REQUIRED`. Repeat for `/purchases` mixed Admin + Cashier items (Cashier item rejected `ERROR`).
- **Unresolved Assumptions:** None.

---

### 0C.5 Discount Atomicity & Server-Side Effective-Discount Calculation

- **Security Requirement:** Calculate `effectiveDiscount` server-side (`discountAmount + sum(max(0, catalogUnitPrice - unitPrice) * quantity)`), validate against `subtotal`, bind `discountAuthToken` to `clientTxId`, `cashierId`, and `maxDiscountAmount`, and execute `discount_authorizations` `jti` consumption atomically inside the same DB transaction as `sales` insertion.
- **Threat Prevented:** TOCTOU double-spend of a single `discountAuthToken` across concurrent sales, split-discount bypass (`unitPrice` reduction + `discountAmount`), or orphan `jti` consumption when a sale rolls back.
- **Intended Implementation Behaviour:**
  - Inside `db.transaction` (`salesService.ts`):
    1. Lock `products` (`FOR UPDATE`), compute `catalogSubtotal` and `effectiveReduction = discountAmount + sum(max(0, catalogUnitPrice - unitPrice) * qty)`.
    2. Validate `discountAmount <= subtotal` and `effectiveReduction <= subtotal`.
    3. Verify `discountAuthToken` (`targetType === 'SALE'`, `clientTxId === input.clientTxId`, `cashierId === actor.id`, `effectiveReduction <= claims.maxDiscountAmount`) and execute `UPDATE discount_authorizations SET consumed_at = NOW() WHERE jti = $1 ... AND consumed_at IS NULL AND revoked_at IS NULL AND expires_at > NOW() RETURNING jti` **inside the same transaction**.
    4. If `sales` insert or payment leg validation fails, the transaction rolls back so `consumed_at` remains `NULL` (safe retry with same `clientTxId` and `discountAuthToken`).
    5. On duplicate `clientTxId` retry after success, idempotency check (`sales` lookup) returns `DEDUPLICATED` before attempting `jti` re-consumption.
- **Regression Test:** **T21 (`sync_auth_hardening.test.ts`)** — Verify: (a) combined `discountAmount` + `unitPrice` reduction exceeding `maxDiscountAmount` is rejected; (b) failed sale transaction leaves `discount_authorizations.consumed_at IS NULL` so retry succeeds; (c) concurrent replay of same `jti` with a *different* `clientTxId` fails while retry with the *same* `clientTxId` returns `DEDUPLICATED`.
- **Unresolved Assumptions:** None.

---

### 0C.6 Concrete SSRF Transport (Node `https`/`http` Pinned-DNS + TLS SNI)

- **Security Requirement:** Use a concrete Node-compatible transport (`node:https` / `node:http` with custom `lookup` option, or `undici` `Agent` `connect.lookup`) that pins validated DNS IP addresses directly to the TCP socket while preserving original `hostname` for TLS SNI and certificate SAN verification, explicitly rejects all `3xx` HTTP redirect responses without following redirects, ignores proxy environment variables (`HTTP_PROXY`/`HTTPS_PROXY`), rejects mixed public+private DNS responses, and re-resolves fresh per request (no cross-request stale DNS cache).
- **Threat Prevented:** DNS rebinding TOCTOU between validation and TCP connect, `302` redirect to `169.254.169.254` / `127.0.0.1`, proxy-variable hijacking (`HTTPS_PROXY`), and mixed-record DNS bypasses.
- **Intended Implementation Behaviour:**
  - `validateAndResolveRemoteHost(rawUrl)` resolves `dns.promises.lookup(hostname, { all: true, verbatim: true })`, checks **every** returned IPv4/IPv6/IPv4-mapped-IPv6 (`::ffff:0:0/96`) address against all private/reserved/metadata ranges, and fails if any record is disallowed or empty.
  - `requestWithPinnedAddress` (`node:https` / `node:http`) passes `hostname: expectedHostname`, `servername: expectedHostname` (for TLS SNI & cert verification), and `lookup: (_h, opts, cb) => cb(null, opts.all ? pinned : pinned[0].address, pinned[0].family)` directly to `https.request` (which bypasses `HTTP_PROXY`/`HTTPS_PROXY` env vars by default in Node!).
  - Any `3xx` response immediately aborts and throws `REMOTE_URL_BLOCKED`.
- **Regression Test:** **T22 (`hybrid_enrollment_security.test.ts`)** — Verify: (a) `lookup` pins validated IP to the socket options while preserving `servername` / `hostname`; (b) setting `HTTPS_PROXY=http://127.0.0.1:9999` does not divert the request; (c) mixed DNS (`[public, private]`) and DNS rebinding on second call are rejected; (d) `302` redirect is rejected.
- **Unresolved Assumptions:** Standard Node `https.request` does not honor `HTTP_PROXY`/`HTTPS_PROXY` automatically; no third-party proxy agent (`https-proxy-agent`) may be introduced into `remoteUrlPolicy.ts`.

---

### 0C.7 Outbox Retry State Transitions & Identity Preservation

- **Security Requirement:** Explicitly define deterministic `sync_outbox` state transitions for every Central outcome without ever mutating `client_tx_id`, `payload_json` business fields (`cashierId`/`actorId`, `items`, `quantities`, `unitPrice`, `discounts`), or silently deleting unsynced rows.
- **Threat Prevented:** Silent data loss on transient errors, unauthorized settlement on `NEEDS_DISCOUNT_APPROVAL`, or infinite tight retry loops.
- **Intended Implementation Behaviour:**

| Central Item Outcome | `sync_outbox.status` | `synced_at` | `next_retry_at` | Preserved / Next Action |
| :--- | :--- | :--- | :--- | :--- |
| **`SYNCED`** | `'SYNCED'` | `NOW()` | `NULL` | Terminal success. |
| **`DEDUPLICATED`** | `'SYNCED'` | `NOW()` | `NULL` | Terminal success (idempotent match). |
| **`CONFLICT`** | `'CONFLICT'` | `NOW()` | `NULL` | Preserved & visible in UI/reports for manager review (stock/price drift). |
| **`NEEDS_DISCOUNT_APPROVAL`** | `'FAILED'` | `NULL` | Exponential backoff | **Never deleted or settled.** Awaits Admin/Manager `discountAuthToken` attachment without changing `clientTxId`/items. |
| **`REAUTH_REQUIRED`** | `'FAILED'` | `NULL` | Exponential backoff | **Never deleted or settled.** Awaits online login by the **same original actor** on the **same device**. |
| **`ERROR` / Network Failure** | `'FAILED'` | `NULL` | Exponential backoff (`min(300s, 5s * 2^attempts)`) | **Never deleted.** Retried on subsequent `runHybridSync()` ticks. |

- **Regression Test:** **T19 & T23 (`sync_auth_hardening.test.ts`)** — Verify each of the 6 status transitions leaves `client_tx_id` and `payload_json` business fields untouched, marks `CONFLICT` distinctly from `SYNCED`, keeps `NEEDS_DISCOUNT_APPROVAL`/`REAUTH_REQUIRED`/`ERROR` in `FAILED` with `next_retry_at`, and succeeds on subsequent retry.
- **Unresolved Assumptions:** None.

---

### 0C.8 Mandatory Electron Main-Process IPC Proxy in Production

- **Security Requirement:** Make the narrow Electron main-process IPC proxy (`ipcMain.handle('hybrid-enroll')` and `ipcMain.handle('hybrid-activate')`) **mandatory in production**, removing broad renderer `webRequest` header injection in production builds.
- **Threat Prevented:** Even if an attacker achieves renderer XSS or subframe/iframe navigation inside Electron, `KILIFI_DESKTOP_SECRET` cannot be attached to arbitrary `fetch()` calls because the secret lives strictly in Electron's Node main process and never touches renderer JS, `preload.cjs`, logs, or `webRequest`.
- **Intended Implementation Behaviour:**
  - `desktop/main.cjs` generates `DESKTOP_CAPABILITY_SECRET` at startup, passes `KILIFI_DESKTOP_SECRET` in curated `childEnv`, and exposes `hybridEnroll` / `hybridActivate` via `contextBridge` (`preload.cjs`).
  - `ipcMain.handle('hybrid-enroll' | 'hybrid-activate')` validates:
    1. `event.sender === mainWindow.webContents`
    2. `event.senderFrame === mainWindow.webContents.mainFrame` (rejects subframes/iframes)
    3. Frame URL origin matches exact `localOrigin` (`http://127.0.0.1:${port}`) or trusted local file (`setup.html`)
    4. Exact destination URL is `${localOrigin}/api/hybrid/enroll` or `${localOrigin}/api/hybrid/activate`
  - **Fail-Closed Backend:** In `NODE_ENV === 'production'` (`isHybridLocalEnabled()`), if `KILIFI_DESKTOP_SECRET` is absent/empty, `/api/hybrid/enroll` and `/api/hybrid/activate` fail closed with `503 DESKTOP_CAPABILITY_UNCONFIGURED`.
  - Update frontend `TerminalActivationPage.tsx` and `HybridSettingsPanel.tsx` to invoke `window.kilifiDesktop.hybridActivate` / `hybridEnroll` when running in Electron, and remove the transitional `webRequest.onBeforeSendHeaders` secret injector once renderer callers are migrated.
- **Regression Test:** **T16 (`hybrid_enrollment_security.test.ts`) + Electron IPC tests** — Verify `503` fail-closed when `KILIFI_DESKTOP_SECRET` absent, `403` on missing/wrong header, and `assertTrustedIpcSender` rejection of non-mainFrame and foreign `webContents`.
- **Unresolved Assumptions:** Renderer pages (`TerminalActivationPage.tsx`, `HybridSettingsPanel.tsx`) must call `window.kilifiDesktop.hybridActivate` / `hybridEnroll` when `window.kilifiDesktop` is present before `webRequest.onBeforeSendHeaders` fallback is removed.

---

### 0C.9 `COUNTER-1` Compatibility (Zero Legacy `actorId`-Only Exceptions)

- **Security Requirement:** Preserve the mandatory read-only `COUNTER-1` `sync_outbox` pre-deployment inspection. Do **not** introduce legacy `actorId`-only or device-token-only authorization exceptions on Central.
- **Threat Prevented:** Any permanent or temporary `actorId`-only bypass would re-open `FIND-CRIT-01` impersonation for any attacker holding `x-device-id` + `x-device-token`.
- **Intended Implementation Behaviour:**
  - Run read-only SQLite inspection on `COUNTER-1` (`%LOCALAPPDATA%\KilifiPOS-Production-Verification\kilifi-pos.sqlite`) confirming `SELECT entity_type, status, COUNT(*) FROM sync_outbox WHERE status != 'SYNCED'` returns `0` rows before Stage 3 strict Central enforcement.
  - Upgrade `COUNTER-1` via Stage 2 in-place installer and complete one online login per staff user.
- **Regression Test:** **T2, T11, T12 (`sync_auth_hardening.test.ts`)** — Confirm raw `actorId`/`cashierId` without `staffOfflineAuthToken` or Central JWT is always rejected `REAUTH_REQUIRED`.
- **Unresolved Assumptions:** None (already verified `0` non-`SYNCED` rows on `COUNTER-1` in read-only inspection).

---

### 0C.10 Consolidated Regression-Test Matrix (T1–T23)

| ID | Test Scenario | Expected Result | Target Test File |
| :--- | :--- | :--- | :--- |
| **T1–T17** | Baseline Phase 0/0B security tests (device-only `401`, raw `actorId` `REAUTH_REQUIRED`, expiry/cross-device/`token_version`/demotion, `COUNTER-1` `staffOfflineAuthToken`, positive drift `CONFLICT`, zero-price `ERROR`/`NEEDS_DISCOUNT_APPROVAL`, idempotency, `KILIFI_DESKTOP_SECRET` `403`/`503`, `ALREADY_ENROLLED`/`DEVICE_REVOKED`, SSRF/DNS-pinning/redirects) | All pass as specified in Sections 9 & 0B.7. | `sync_auth_hardening.test.ts`, `hybrid_enrollment_security.test.ts` |
| **T18** | Snapshot & identity sync confidentiality (`GET /api/sync/snapshot`, `POST /api/sync/identities/sync`) | Response omits `password_hash`, `staffOfflineAuthToken`, and `last_purchase_cost` for device/Cashier callers. | `sync_auth_hardening.test.ts` |
| **T19** | Credential renewal without mutation (`REAUTH_REQUIRED` recovery) | `ADMIN` login does NOT hijack Cashier's pending item; same Cashier re-login refreshes token and syncs original `clientTxId`, `cashierId`, prices, and audit log. | `sync_auth_hardening.test.ts` |
| **T20** | Mixed-actor batch isolation (`/transactions`, `/purchases`) | Item 1 (valid Cashier-A token) & Item 2 (valid Admin token) succeed independently; Item 3 (missing/mismatched token or unauthorized Cashier on `/purchases`) returns `REAUTH_REQUIRED`/`ERROR` without borrowing sibling credentials. | `sync_auth_hardening.test.ts` |
| **T21** | Discount atomicity & effective-discount binding | `discountAmount + priceReduction > maxDiscountAmount` rejected; failed sale leaves `consumed_at IS NULL` for retry; replay with same `clientTxId` returns `DEDUPLICATED`; concurrent replay with different `clientTxId` fails. | `sync_auth_hardening.test.ts` |
| **T22** | Concrete SSRF transport (pinned DNS, TLS SNI, proxy-env immunity) | `lookup` pins validated IP while preserving `servername` (`hostname`); `HTTPS_PROXY` ignored; mixed DNS & `302` redirect rejected. | `hybrid_enrollment_security.test.ts` |
| **T23** | Outbox retry state transitions (`SYNCED`, `DEDUPLICATED`, `CONFLICT`, `NEEDS_DISCOUNT_APPROVAL`, `REAUTH_REQUIRED`, `ERROR`) | Only `SYNCED`/`DEDUPLICATED` mark `'SYNCED'`; `CONFLICT` marks `'CONFLICT'`; all failure/reauth states stay `'FAILED'` with backoff and immutable `client_tx_id`/payload. | `sync_auth_hardening.test.ts` |

---

### 0C.11 Updated Implementation Sequence

1. **Snapshot Confidentiality & Option (a) Offline Verifier (`sync.ts`, `auth.ts`, `hybridSyncService.ts`, `hybrid.ts`):**
   - Update `/api/sync/snapshot` and `/api/sync/identities/sync` with explicit field allowlists (remove `users.password_hash`, `offline_verifier_hash` password hashes, and `last_purchase_cost` exposure, **T18**).
   - Update `auth.ts` online-login flow to generate and store the terminal-local scrypt verifier (fresh random salt, `HMAC-SHA256` device binding) alongside `staffOfflineAuthToken`.
   - Update `hybridSyncService.ts` (`applySnapshotToLocalDb`) so metadata/role/activation/`token_version` updates apply cleanly without expecting or overwriting with Central `password_hash`.
   - Update `hybrid.ts` (`/offline-login`) and local protected verifier storage/migration handling to verify the terminal-local protected verifier and fail closed (`401`) if missing, corrupted, or undecryptable.
2. **Mandatory Electron Main-Process IPC Proxy (`TerminalActivationPage.tsx`, `HybridSettingsPanel.tsx`, `desktop/main.cjs`):**
   - Update `TerminalActivationPage.tsx` and `HybridSettingsPanel.tsx` to invoke mandatory `window.kilifiDesktop.hybridEnroll` / `hybridActivate` IPC proxy when in Electron, then remove transitional `webRequest.onBeforeSendHeaders` secret injection in `desktop/main.cjs`.
3. **Regression Tests & Full Verification:**
   - Add explicit regression tests **T18–T23** to `sync_auth_hardening.test.ts` and `hybrid_enrollment_security.test.ts`, including tests for successful offline login, incorrect passwords, corrupted/undecryptable verifier, cross-device replay, and account/`token_version` invalidation.
   - Verify full `server`, `client`, `desktop` IPC, and packaged Electron suites.

### 0C.12 Updated Three-Stage Deployment Sequence

1. **Stage 1 (Central Compatibility):** Deploy Central with `staffOfflineAuthToken` issuance on `/api/auth/login` & `/api/sync/devices/enroll`, `req.device` separation, and snapshot allowlists; run migration `022_device_activation_codes.sql` with `ACTIVATION_RECOVERY_KEY` configured in Render.
2. **Stage 2 (Desktop Upgrade):** Run read-only `COUNTER-1` `sync_outbox` check (`0` non-`SYNCED` rows), upgrade `COUNTER-1` in-place with the new Windows RC installer, and sign in online with each staff account to cache `staffOfflineAuthToken`.
3. **Stage 3 (Strict Central Enforcement):** Confirm all active terminals are upgraded and synced, then enforce strict `central-jwt` or `req.device + staffOfflineAuthToken` on all Central sync mutations.

### 0C.13 Remaining Unresolved Risks

1. **External PostgreSQL Live Test Coverage:** Local host lacks PostgreSQL/Docker (`real_postgres_hybrid.test.ts` skipped); external PG16 verification must be confirmed on Render staging/production health checks.
2. **Authenticode Installer Signing (`FIND-HIGH-09`):** Windows installer remains unsigned until a code-signing certificate is provisioned in GitHub Secrets.
3. **Render `PG_SSL_CA` Pinning (`FIND-HIGH-10`):** `PG_SSL_ALLOW_RENDER_INTERNAL_SELF_SIGNED` remains active until Render Managed Postgres root CA is pinned in `PG_SSL_CA`.
4. **Offline First-Use Before Online Login:** Staff who have never logged in online on an upgraded terminal cannot sync offline-created items until they authenticate online once to obtain their `staffOfflineAuthToken`.

### 0C.14 Read-Only Compliance Confirmation

- **Only `SECURITY_PHASE_0_IMPLEMENTATION_DESIGN.md` was modified** in this Phase 0C task.
- **Zero source files, tests, migrations, databases, installers, Render settings, or Git history were modified, committed, pushed, or deployed.**
