# GNWS Ops

The shop-floor app for Good News Wood Salvation (reclaimed redwood, Nevada City, CA):
work orders, sorting and milling logs, inventory, shipping. Its sister app, GNWS Office
(repo `goodnewswood/office`), handles quotes, sales orders and money. Both apps share
one database, so a change in either shows up in both.

## Who you're working for

- Ero runs the business and isn't a developer. Explain every change in plain language:
  what changed, what he'll see, and anything he has to do.
- Never use em dashes in anything you write: replies, UI text, comments, commit messages.
- Several people and Claude sessions push to this repo (Ero, Leo, others). Expect
  `origin/main` to move under you.

## Stack

- React 19, Vite, Tailwind v4. Nearly everything is in `src/App.jsx`. Match the code
  around you, especially its comment style: short plain-language "why" comments.
- Data: Supabase (Postgres), a single table `kv` with columns `key`, `value`,
  `updated_at`. Each collection is one row whose `value` is the whole array as JSON
  text. `src/storage.js` exposes `window.storage` (`get`, `set`, `delete`, `list`).
  Rows: `gnws-shared-{customers,products,workorders,salesorders,quotes,sortlog,team,
  timelog,pos,units,goals,invlog,wohistory}-v1`.
- The app merges edits three-way (`mergeCollections`) before it saves. Scripts save
  only if `updated_at` hasn't changed since they read it (see
  `scripts/order-intake/enter-order.mjs`).
- API routes (Vercel functions in `api/`):
  - `POST /api/parse-invoice`: reads a PDF or pasted order with Claude.
  - `POST /api/shippo`: box templates, rates, buying labels and tracking for the work
    order Shipping panel. Needs `SHIPPO_API_KEY`.
  - Neither asks for an access code: Ero wants everyone able to use them without one.
    Both only accept requests whose Origin/Referer is the app's own site
    (`fromTheApp`). Don't add a code back unless Ero asks.
  - `POST /api/rockin-order`: Rockin' Wood (Tye) order emails to info@ethicawood.com, posted by
    the private Zapier workflow "Rockin' Wood orders to GNWS Ops". Needs `ROCKIN_HOOK_KEY` (sent as
    `?key=`). Claude reads the email; new orders go in via `enterRockinOrder()`, label-only emails via
    `attachRockinLabels()`. `?dry=1` reads without writing.
  - `POST /api/shopify-order`: Shopify `orders/create` webhook, verified by HMAC with
    `SHOPIFY_WEBHOOK_SECRET`, entered through `enterOrder()`. After a paid samples-only
    order it also creates a single-use sample credit code (`scripts/sample-credit.mjs`).
    Missing discount scopes are logged and stored on the work order; they never
    block the order. `GET` is a health check. `GET ?check=1` reports whether the
    sample-credit scopes are granted.
  - `POST /api/shopify-fulfill`: after a Shopify work order gets a tracking number
    or is marked shipped, fulfills the matching Shopify order and emails the
    customer. Gets an Admin API token with the client credentials grant from
    `SHOPIFY_CLIENT_ID` and `SHOPIFY_CLIENT_SECRET`. `SHOPIFY_ADMIN_ACCESS_TOKEN`
    still works as a fallback if it is set. Shop domain: `SHOPIFY_SHOP_DOMAIN`,
    `SHOPIFY_STORE_DOMAIN`, or `SHOPIFY_SHOP` (defaults to `4ae6f2-2.myshopify.com`).
    Missing keys or a Shopify error never block the Ops save; the work order keeps
    a `shopifySync` status the Shipping panel shows. Failed sends can be retried
    with `POST { retryFailed: true }` or the Shipping panel button.
    `GET` is a health check (`tokenConfigured`, `tokenMode`). `GET ?check=1`
    mints a token and reads the shop name, without returning secrets.

## Working on it

- Local: `npm install`, then `npm run dev` (http://localhost:5173). Needs a `.env`
  (never committed) with `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`. Ask Ero.
- Before committing: `git fetch origin && git merge --ff-only origin/main`, and
  `npm run build` must pass. Then commit and push straight to `main` (no pull requests).
- Pushing to `main` deploys to production: https://gnws.vercel.app
  (Vercel project `operations`, team `gnws`).
- Check changes in a browser before calling them done, not just the build.

## Live data rules

- There is no staging. Local dev reads and writes the real production data.
- Don't change live records (customers, orders, inventory, prices) unless the person
  you're working with asked for that change. Read first, change only what was asked,
  keep other people's edits, and put back anything you change while testing.
- Customers, SKUs and order numbers are shared by both apps. Search before adding, so
  nothing gets entered twice.
- New Shopify and Etsy orders come in through `scripts/order-intake` (see its
  `RUNBOOK.md`) and the Shopify webhook, not by hand.

## Conventions

- A quote, its sales order and its work order share one number:
  `Q/SO/WO-YYYY-<day of year><sequence>`, e.g. `WO-2026-2592`.
- Line quantities are stored in square feet in `qtySF` (a plain count for "ea" items);
  `displayUnit` is how they're shown. A sales order's `unitPrice` is per `displayUnit`.
- Products with category `service` (like `INSTALL`) are sold, not stocked: they stay
  off counts, floor pickers and square-foot totals.
- This app never shows money. Prices live in GNWS Office. Exceptions: the Walk-in Prices tab (`WalkInPricesTab`), Shippo label prices when buying a label, sample credit amounts on a Shopify sample work order, and what's owed for driving and dumps, which only managers (Ero, Leo: `gnws_me().is_admin`) see (`showMoney`).
- Who's doing something is always the logged-in person (`deviceUser`, from `gnws_me`). There's no name picker; `whoWorking` is the same name.
- Fonts: body is Nunito (`MONO` const, kept for history), big headings and the app name use Luckiest Guy (`DISPLAY`, `H_DISPLAY`, `public/fonts`).
- Customer update emails were removed Dec 25, 2026. Don't bring them back unless Ero asks.
- Assume $20/hour for labor unless Ero says otherwise.

## Logins (Dec 25, 2026)

- Everyone logs in with their name and a 4-digit PIN they pick the first time (`src/LoginGate.jsx`, same file in Office and Purchasing). Names come from the crew list (`gnws-shared-team-v1`). Each name is a Supabase Auth user `<name>@crew.gnws.app`; the PIN becomes the password `GNWS-<pin>-pin`. Database functions: `gnws_login_names`, `gnws_pick_pin`, `gnws_me`, `gnws_reset_pin` (Ero and Leo only), table `crew_logins`.
- The database only answers logged-in users. Server code and scripts log in as "GNWS Automations" through `scripts/sb-auth.mjs` (`GNWS_BOT_EMAIL`, `GNWS_BOT_PASSWORD` in Vercel and `.env`). Never read or write Supabase with the bare anon key in new server code.
