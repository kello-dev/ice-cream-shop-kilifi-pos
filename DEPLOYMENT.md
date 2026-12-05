# Deployment Guide – Ice Cream Shop Kilifi POS

This guide covers deploying the **Ice Cream Shop Kilifi POS & Business Management System** using a temporary hosting URL (no custom domain required), while keeping the configuration production-ready.

---

## Option 1: Single-Service Cloud Deployment (Render / Railway)

Because the Express backend (`server/src/app.ts`) automatically serves the built PWA (`client/dist`) when present, you can deploy the entire stack as a single Web Service connected to a managed PostgreSQL database (e.g., Render PostgreSQL, Railway PostgreSQL, or Neon).

### 1. Provision PostgreSQL
Create a managed PostgreSQL 15+ database and copy its `DATABASE_URL` connection string.

### 2. Deploy the Web Service (using `Dockerfile`)
- **Repository:** Push this project to GitHub/GitLab.
- **Service Type:** Web Service (Docker).
- **Port:** `4000`.
- **Environment Variables:**
  - `NODE_ENV=production`
  - `PORT=4000`
  - `DATABASE_URL=<your-managed-postgres-url>`
  - `JWT_SECRET=<generate-a-64-char-random-hex-string>`
  - `CORS_ORIGIN=*` (or your temporary hosting URL, e.g., `https://kilifi-pos.onrender.com`)
  - `SEED_ADMIN_USERNAME=admin`
  - `SEED_ADMIN_PASSWORD=<strong-initial-admin-password>`
  - `SEED_ADMIN_NAME=Kilifi Administrator`

On startup, `server/dist/index.js` automatically runs SQL migrations (`001_initial_schema.sql`) and seeds the official Ice Cream Shop Kilifi menu idempotently.

### 3. Manual-Only M-Pesa Payment Policy
The POS enforces a **manual-only M-Pesa policy**:
- Supported payment methods: `CASH`, `PAYBILL_MANUAL` (Manual Paybill M-Pesa), `SEND_MONEY` (Manual Send Money), `IN_HOUSE` (`UNPAID`, `PARTIALLY_PAID`, `PAID`), and split payments.
- Automated STK Push (`PAYBILL_STK`, Daraja STK Push, Paystack STK Push) and automated webhook settlement are disabled.
- M-Pesa payments remain `PENDING` until an authorized Admin/Manager manually verifies the transaction reference in **Transactions** (or allocates a queued C2B confirmation from `unmatched_mpesa_payments`).
- Optional display/C2B queue variables:
  - `DARAJA_PAYBILL_NUMBER=<paybill-number>`
  - `DARAJA_SEND_MONEY_PHONE=<send-money-phone>`
  - `DARAJA_SEND_MONEY_NAME=<recipient-name>`
  - `DARAJA_WEBHOOK_TOKEN=<secret-token-for-c2b-queue-endpoint>`

---

## Option 2: Self-Hosted / Local Docker Compose

```bash
docker compose up --build -d
```

The POS will be available at `http://localhost:4000`.

---

## Android & Windows Application Support (Single Codebase PWA)

Because the POS is built as an offline-first **Progressive Web Application (PWA)** with `manifest.webmanifest`, `sw.js`, and IndexedDB local storage:

1. **Android (Tablets & Phones):**
   - Open your HTTPS Render URL in **Google Chrome for Android** → tap **Menu (⋮) → Install app** (or **Add to Home screen**). It installs as a standalone app with its own icon, full-screen POS view, and offline Cash support.
   - *Optional Play Store / APK packaging:* Wrap the live HTTPS URL using **Bubblewrap (Trusted Web Activity / TWA)** without duplicating any application code.
2. **Windows (POS Terminals & Laptops):**
   - Open your HTTPS Render URL in **Microsoft Edge** or **Google Chrome** → click the **Install app** icon in the address bar. It installs as a native-feeling Windows desktop window with Start Menu / Desktop shortcuts and offline Cash support.
   - *Optional `.exe` installer:* Wrap the URL in a lightweight Electron shell only if direct USB/serial thermal printer drivers are later needed.
