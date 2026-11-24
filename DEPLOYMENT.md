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

### 3. Configuring Live Payments (When Ready)
Electronic payments remain `PENDING` until verified. To enable live Safaricom Daraja M-Pesa STK Push:
- `DARAJA_ENV=production` (or `sandbox` for testing)
- `DARAJA_CONSUMER_KEY=<key>`
- `DARAJA_CONSUMER_SECRET=<secret>`
- `DARAJA_SHORTCODE=<till-or-paybill>`
- `DARAJA_PASSKEY=<passkey>`
- `DARAJA_CALLBACK_URL=https://<your-temp-url>/api/payments/webhooks/daraja`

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
