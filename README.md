# Ice Cream Shop Kilifi – POS & Business Management System

> *"Scoops of Happiness, Sweet Memories."*

An offline-first Progressive Web Application (PWA) Point of Sale and Business Management System built with **React, TypeScript, Tailwind CSS, Node.js, Express, PostgreSQL, IndexedDB, and Service Workers**.

## Key Features

- **Brand Identity:** Official Pink/Magenta (`#D81B60`), Cream (`#FFFDF7`), and Dark Chocolate Brown (`#3E2723`) theme with custom SVG logo (`client/public/logo.svg`).
- **Role-Based Access Control (RBAC):** Enforced on both frontend and backend for `ADMIN`, `MANAGER`, and `CASHIER` roles, including granular Manager permissions (`can_manage_products`, `can_manage_inventory`, `can_authorize_discounts`).
- **Official Menu Catalogue:** Daily Happiness Dose, Exotics, Special desserts, Sorbets, and Milkshakes seeded from `server/src/db/seed.ts`.
- **POS & Payments:** Fast checkout with Plain vs With Toppings variants, Milkshake flavour selector, Admin/Manager discount authorization, Cash, Manual Paybill M-Pesa (`PAYBILL_MANUAL`), Manual Send Money (`SEND_MONEY`), In-House (`UNPAID` / `PARTIALLY_PAID` / `PAID`), split payments, and printable receipts. Manual M-Pesa payments remain `PENDING` until an authorized Admin/Manager manually verifies the receipt reference (`PAYBILL_STK` / automated STK Push is disabled).
- **Offline-First PWA:** IndexedDB (`client/src/db/indexedDb.ts`) caches the menu and queues offline Cash sales with unique `clientTxId`s and terminal-scoped receipt numbers, syncing idempotently via `POST /api/sync/transactions`.
- **Analytics & Reporting:** Daily/weekly/monthly sales, revenue per product, flavour performance (best/least selling), plain vs toppings comparison, cashier performance, payment breakdown, CSV export, and printable reports.

## Local Development

### 1. Backend (`server/`)
```bash
cd server
cp .env.example .env   # Configure DATABASE_URL & JWT_SECRET
npm install
npm run migrate
npm run seed
npm run dev
```

### 2. Frontend (`client/`)
```bash
cd client
npm install
npm run dev
```

### 3. Automated Tests
```bash
cd server
npm test
```
