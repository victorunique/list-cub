# ListCub

**ListCub lets a family jot down what to buy at any moment, tick items off one-handed in the shop, and leave only what is still needed when walking out.**

Each family self-hosts a single instance on their own free Cloudflare account with a custom domain, D1 database, and automatic deployments from GitHub via Cloudflare Workers Builds.

## Features

- **Simple Shared Family Access**: One shared family passcode configured directly as a Cloudflare Worker Secret (`ACCESS_PASSCODE`, 6–128 characters, preserving leading zeros and case). Single user role — no separate admin accounts, setup wizards, or recovery codes.
- **Fast Multi-Language Entry**: Single-item or batch paste (splitting on newlines, `,`, `，`, `、`) with local English quantity/unit extraction (`3 bottles of milk`, `500g beef`, `12 eggs`, `1.5 kg apples`) while preserving non-English text and brand names (`7UP`, `三桶牛奶`).
- **Partial Purchases, Unavailable, Swipe-to-Delete & Finish Shopping**: Track exact decimal quantities (`0.8 / 1.5 kg`), swipe right-to-left on mobile/tablet to reveal a red `Delete` confirmation button, mark items unavailable without losing bought progress, Undo accidental ticks, and Finish Shopping at any time to clear all unfinished non-unavailable items as bought (with an optional toggle to clear unavailable items too).
- **Reference Photos & Voice Notes in D1**: Attach compressed photos (≤1280px, ≤512 KiB) or direct voice-note recordings (click to start/stop, 1-minute max with auto-truncation & notice, inline Play/Pause right in the list, default timestamp title like `14:35:08 (Dec 22)`) stored as D1 BLOBs with no R2 required.
- **Local-First Editing, Manual Sync & Zero-Loss Conflict Merge**: All item edits, photos, and voice notes are saved locally in IndexedDB v3 first with zero background polling; tap the header **Sync** button to push/pull against Cloudflare D1 via 3-way auto-merge that keeps both versions and highlights conflicts by color whenever two devices diverge.
- **Retention & JSON Transfer**: Per-list expiry (1, 3, 7, 14, 30, 90 days, custom, or `Never`) enforced by API + 15-minute Cron cleanup, plus JSON v1 export/import right from Settings.

---

## Deploying to Cloudflare (GitHub Integration)

ListCub deploys directly from GitHub using **Cloudflare Workers Builds**.

### 1. Fork or Push this Repository

Push this repository to your own GitHub account. Never commit your real `ACCESS_PASSCODE` or D1 Database ID to Git.

### 2. Create a D1 Database

In the Cloudflare Dashboard (**Storage & Databases → D1 SQL Database**):

1. Create a new database named `listcub-db`.
2. Copy its **Database ID** (UUID). You do **not** need to commit this ID into GitHub.

### 3. Connect GitHub via Cloudflare Workers Builds

In **Workers & Pages → Create → Workers → Connect to Git**:

1. **Repository**: select your `list-cub` repository (`main` branch).
2. Under **Settings → Build → Variables and secrets** (*Build-time* secrets), add:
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

### 4. Configure `ACCESS_PASSCODE` (Only 1 Runtime Secret!)

In Cloudflare Dashboard (**Workers & Pages → listcub → Settings → Variables and Secrets** — *Runtime* secrets), add **1 Secret**:

- **Variable name**: `ACCESS_PASSCODE`
- **Value**: your chosen family passcode (6–128 characters; supports digits, letters, and symbols; preserves leading zeros and case).

Optionally set `ALLOWED_ORIGINS` (comma-separated, e.g. `https://listcub.example.com`) if you bind a custom domain.

### 5. Bind Custom Domain & Open ListCub

1. Under **Settings → Domains & Routes**, add your custom domain (e.g. `listcub.example.com`). Production `wrangler.jsonc` disables `workers.dev` and preview URLs so only your custom domain serves the app.
2. Open your domain in a browser and unlock immediately with your `ACCESS_PASSCODE` — no setup wizard needed!

---

## Changing Passcode, Upgrades & Privacy Boundaries

- **Changing Passcode**: Update `ACCESS_PASSCODE` directly in Cloudflare Dashboard (**Settings → Variables and Secrets**) and save. ListCub automatically detects the change on the next request, immediately signs out all active sessions across all devices, and clears any active login lockouts.
- **Brute-Force Protection (5-Attempt Lockout)**: By default (`MAX_LOGIN_ATTEMPTS=5`), 5 consecutive failed logins from the same IP trigger a progressive lockout (**15 min → 1 hour → 24 hours** over a 24-hour window), and 15 failures across all IPs within 15 minutes trigger a 15-minute global cooldown. For extra edge protection against high-volume bots without consuming Worker requests, you can also add a free **Cloudflare WAF Rate Limiting Rule** in your zone dashboard matching `POST /api/v1/auth/session` (e.g. 5 requests per 10 seconds → Block).
- **Upgrades**: Pushing new commits to `main` runs `wrangler d1 migrations apply DB --remote && npx wrangler deploy`. Migrations are additive and never reset your database.
- **Deletion vs. Platform Backups**: In-app deletions and expiry remove rows immediately from active D1 tables, but Cloudflare D1 Free includes a 7-day Time Travel window, and offline devices or downloaded JSON files retain their local copies until cleared or reconnected.

---

## Free-Tier Resource Budget

Designed to run comfortably inside Cloudflare's free plan for a typical family (4 devices, local-first editing with on-demand manual Sync):

| Resource | Free Plan Limit | Expected Family Usage |
| --- | --- | --- |
| Workers Requests | 100,000 / day | Zero background polling; requests only on unlock and manual Sync (<0.5%) |
| D1 Rows Read | 5,000,000 / day | On-demand list snapshots during manual Sync |
| D1 Rows Written | 100,000 / day | Batched atomic writes only when user taps Sync |
| D1 Storage | 500 MB / DB | Compressed photos ≤512 KiB (target 100–300 KiB) |

---

## Local Development & Testing

```bash
pnpm install
pnpm run build
pnpm run db:migrate:local
pnpm test
```

For local `wrangler dev`, create a gitignored `.dev.vars` file containing:

```dotenv
ACCESS_PASSCODE=001234
```

Then run:

```bash
pnpm run dev
```

Run Playwright E2E tests across Desktop (1360×900), Tablet (768×1024), Mobile (390×844), and Narrow Mobile (320×568):

```bash
pnpm run test:e2e
```

## License

MIT — see [LICENSE](LICENSE). Bundled Nunito fonts are licensed under the SIL Open Font License (`public/fonts/OFL.txt`).
