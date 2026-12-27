# ListCub

**ListCub lets a family jot down what to buy at any moment, tick items off one-handed in the shop, and leave only what is still needed when walking out.**

Each family self-hosts a single instance on their own free Cloudflare account with a custom domain, D1 database, and automatic deployments from GitHub via Cloudflare Workers Builds.

## Features

- **Shared Family Access**: One shared family passcode (6 digits with leading zeros preserved, or 6–12 letters & numbers) plus a separate Admin passcode and one-time Recovery Code.
- **Private Lists with Per-List PIN**: Locked private lists appear strictly as `Private list` with zero metadata leakage, require an online PIN check, and immediately lock and clear from memory when leaving, backgrounding, or going offline.
- **Fast Multi-Language Entry**: Single-item or batch paste/dictation (splitting on newlines, `,`, `，`, `、`) with local English quantity/unit extraction (`3 bottles of milk`, `500g beef`, `12 eggs`, `1.5 kg apples`) while preserving non-English text and brand names (`7UP`, `三桶牛奶`).
- **Partial Purchases, Unavailable & Finish Shopping**: Track exact decimal quantities (`0.8 / 1.5 kg`), mark the remainder unavailable without losing bought progress, Undo accidental ticks, and atomically remove bought items while carrying over exact remaining quantities.
- **Reference Photos in D1**: Client-side EXIF-stripped WebP/JPEG compression (≤1280px, ≤512 KiB) stored in D1 BLOBs with no R2 required.
- **Cross-Device Sync & Offline Shopping**: Lightweight 30-second foreground polling, IndexedDB offline cache & outbox queue for ordinary lists, and explicit conflict resolution on reconnect.
- **Retention & JSON Transfer**: Per-list expiry (1, 3, 7, 14, 30, 90 days, custom, or `Never`) enforced by API + 15-minute Cron cleanup, plus Admin JSON v1 export/import.

---

## Deploying to Cloudflare (GitHub Integration)

ListCub deploys directly from GitHub using **Cloudflare Workers Builds**.

### 1. Fork or Push this Repository

Push this repository to your own GitHub account. Never commit real passcodes, family lists, or Worker Secrets to Git.

### 2. Create a D1 Database

In the Cloudflare Dashboard (**Storage & Databases → D1 SQL Database**):

1. Create a new database named `listcub-db`.
2. Copy its **Database ID** (UUID). You do **not** need to commit this ID into GitHub.

### 3. Connect GitHub via Cloudflare Workers Builds

In **Workers & Pages → Create → Workers → Connect to Git**:

1. **Repository**: select your `list-cub` repository (`main` branch).
2. Under **Settings → Build → Variables and secrets** (build-time secrets, not runtime secrets), add:
   - **Type**: `Secret`
   - **Variable name**: `D1_DATABASE_ID`
   - **Value**: paste the `listcub-db` Database ID copied in Step 2.
3. Under **Settings → Build → Build configuration**, configure:
   - **Build command**:
     ```bash
     pnpm install --frozen-lockfile && pnpm run build
     ```
   - **Deploy command** (injects `$D1_DATABASE_ID` only inside the ephemeral build container without modifying GitHub, applies D1 migrations, and deploys):
     ```bash
     sed -i "s/REPLACE_WITH_YOUR_D1_DATABASE_ID/$D1_DATABASE_ID/g" wrangler.jsonc && npx wrangler d1 migrations apply DB --remote && npx wrangler deploy
     ```
   - **Cron Trigger**: `*/15 * * * *` (configured in `wrangler.jsonc`).

### 4. Generate & Configure Runtime Worker Secrets (Required Before First Setup)

Run the helper locally to generate your server pepper and one-time setup token:

```bash
pnpm run setup:secrets
```

In Cloudflare Dashboard (**Workers & Pages → listcub → Settings → Variables and Secrets** — *Runtime* secrets), add these **Secrets**:

- `SERVER_PEPPER` — 32-byte random secret (required for the app to start; keep a secure backup separate from D1, as losing it invalidates stored credential verifiers).
- `SETUP_TOKEN_HASH` — SHA-256 hex digest of the one-time setup token.
- `SETUP_TOKEN_EXPIRES_AT` — UTC epoch seconds (default 30 minutes from generation).

Optionally set `ALLOWED_ORIGINS` (comma-separated, e.g. `https://listcub.example.com`) if you bind a custom domain.

### 5. Bind Custom Domain & Complete First-Time Setup

1. Under **Settings → Domains & Routes**, add your custom domain (e.g. `listcub.example.com`). Production `wrangler.jsonc` disables `workers.dev` and preview URLs so only your custom domain serves the app.
2. Open `https://listcub.example.com` in your browser and complete the 4-step **Set up ListCub** wizard using your one-time `SETUP_TOKEN`.
3. Save the one-time **Recovery Code** in a password manager.
4. Once setup completes, you may delete `SETUP_TOKEN_HASH` and `SETUP_TOKEN_EXPIRES_AT` from Worker Secrets.

---

## Upgrades, Recovery & Privacy Boundaries

- **Upgrades**: Pushing new commits to `main` runs `wrangler d1 migrations apply DB --remote && npx wrangler deploy`. Migrations are additive and never reset your database or passcodes.
- **Lost Family Passcode**: Click **Admin recovery** on the Unlock screen and authenticate with your Admin passcode to set a new family passcode (all devices are signed out).
- **Lost Admin Passcode**: Use your saved one-time **Recovery Code** to set a new Admin passcode and receive a fresh Recovery Code. Private list PINs are untouched.
- **Forgotten Private List PIN**: Administrators cannot read or reset a private list PIN. The only exception is **Settings → Administration → Destroy a locked private list**, which permanently deletes the selected list without revealing its contents.
- **Deletion vs. Platform Backups**: In-app deletions and expiry remove rows immediately from active D1 tables, but Cloudflare D1 Free includes a 7-day Time Travel window, and offline devices or downloaded JSON files retain their local copies until cleared or reconnected. ListCub enforces application/API access control and does not claim end-to-end encryption against the Cloudflare account owner.

---

## Free-Tier Resource Budget

Designed to run comfortably inside Cloudflare's free plan for a typical family (4 devices, 2 hours/day active foreground use, 30s polling):

| Resource | Free Plan Limit | Expected Family Usage |
| --- | --- | --- |
| Workers Requests | 100,000 / day | ~960 poll checks/day + interactive edits (~1–2%) |
| D1 Rows Read | 5,000,000 / day | Indexed version checks (~5 rows/check ≈ 4,800/day) |
| D1 Rows Written | 100,000 / day | Zero writes on read/poll; writes only on user edits |
| D1 Storage | 500 MB / DB | Compressed photos ≤512 KiB (target 100–300 KiB) |

---

## Local Development & Testing

```bash
pnpm install
pnpm run build
pnpm run db:migrate:local
pnpm test
```

For local `wrangler dev`, create a gitignored `.dev.vars` file with `SERVER_PEPPER`, `SETUP_TOKEN_HASH`, and `SETUP_TOKEN_EXPIRES_AT`, then run:

```bash
pnpm run dev
```

Run Playwright E2E tests across Desktop (1360×900), Tablet (768×1024), Mobile (390×844), and Narrow Mobile (320×568):

```bash
pnpm run test:e2e
```

## License

MIT — see [LICENSE](LICENSE). Bundled Nunito fonts are licensed under the SIL Open Font License (`public/fonts/OFL.txt`).
