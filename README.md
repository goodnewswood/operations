# GNWS Ops

Shop-floor app for Good News Wood Salvation. Work orders, sorting, inventory, shipping.

Production: https://gnws.vercel.app

## Local

```
npm install
npm run dev
```

Needs a `.env` (never committed) with `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY`.

```
npm test
npm run build
```

## Shopify fulfillment sync

When a Shopify work order gets a tracking number, or is marked shipped with tracking already on it, Ops fulfills the matching Shopify order and asks Shopify to email the customer. Saving in Ops never waits on Shopify. The Shipping panel shows whether the tracking landed.

Shopify retired static custom-app tokens. The sync now asks Shopify for a token with the client credentials grant, using the Dev Dashboard app **GNWS Ops Fulfillment Sync** installed on `4ae6f2-2.myshopify.com`.

### Vercel environment variables

Set these on the Ops Vercel project (`operations`, team `gnws`):

| Variable | Required | Notes |
| --- | --- | --- |
| `SHOPIFY_CLIENT_ID` | yes, unless a fallback token is set | Client ID from the Dev Dashboard app Settings |
| `SHOPIFY_CLIENT_SECRET` | yes, unless a fallback token is set | Client secret from the same place. Never commit it. |
| `SHOPIFY_SHOP_DOMAIN` | no | Defaults to `4ae6f2-2.myshopify.com`. `SHOPIFY_STORE_DOMAIN` or `SHOPIFY_SHOP` also work. `SHOPIFY_SHOP` may be the subdomain alone (`4ae6f2-2`). |
| `SHOPIFY_ADMIN_ACCESS_TOKEN` | no | Fallback static Admin API token if one still exists. `SHOPIFY_ACCESS_TOKEN` and `SHOPIFY_ADMIN_TOKEN` are accepted too. |
| `SHOPIFY_WEBHOOK_SECRET` | for incoming orders | Already used by `/api/shopify-order`. Not enough on its own to fulfill. |

The token from the grant lasts about 24 hours. The server caches it and asks for a new one before it expires.

### Check it

`GET /api/shopify-fulfill` should return `tokenConfigured: true` and `tokenMode` of `client_credentials` or `static_token`. `GET /api/shopify-fulfill?check=1` also mints a token and reads the shop name. Neither response returns the token or secret.

After that, add a tracking number on a Shopify work order. The Shipping panel should say Shopify has the tracking. If a send failed, tap **Try Shopify again**. Opening Ops does not retry old failed sends on its own.

`POST /api/shopify-fulfill` with `{ "retryFailed": true }` retries every Shopify order whose last send failed. Calls have to come from the Ops app, same as the other shipping routes.

## Sample credit

Customers who buy [Reclaimed Wood Interior Samples](https://admin.shopify.com/store/4ae6f2-2/products/10238328832301) ($5 each) get that amount taken off their next wood order. Ops creates the code when the sample order comes in. Nobody has to make codes by hand.

This store is on Shopify Basic. A custom app with a Shopify Function only runs on Plus, and a store can have only 25 automatic discounts active at once. Unique single-use codes avoid both limits.

Each code:

- is worth what the customer paid for samples on that order
- works only for that Shopify customer (guest checkout still creates a customer)
- cannot be used on another samples-only order (the Samples product is excluded)
- can be used once
- stacks with WELCOME15 when WELCOME15 is set to combine with order discounts
- expires after 6 months
- is stored on the Ops work order, the Shopify customer metafield `gnws.sample_credit`, and the customer tag `sample-credit`
- is also written, at order-create time, to these metafields on the samples order and on the customer, so the shipping confirmation email can show the credit before the samples ship:
  - `custom.sample_credit_code` (`single_line_text_field`)
  - `custom.sample_credit_amount` (`number_decimal`)
  - `custom.sample_credit_url` (`url`, the auto-apply link)

The auto-apply link looks like `https://ethicawood.com/discount/SAMPLE-71065?redirect=/collections/all`. Ops shows the code and link on the sample work order so it can go in an email. This change does not send email.

If the same customer buys samples again before using the credit, Ops adds the new amount to the unused code.

### Required Shopify scopes

The Dev Dashboard app **GNWS Ops Fulfillment Sync** currently has orders, fulfillments, fulfillment orders, and read locations. Release a new app version with these added, then approve it in Shopify admin:

| Scope | Why |
| --- | --- |
| `write_discounts` | Create, update, turn off, and turn back on the sample credit codes |
| `read_customers` | Read the buyer so the code can be limited to them |
| `write_customers` | Save the code on the customer metafields and tag |
| `write_orders` | Save the code on the samples order metafields. The current `orders` grant may already include this. |
| `read_all_orders` | Needed for the 90-day backfill, because `read_orders` only covers 60 days |

Until those scopes are approved, sample orders still come into Ops. The work order shows that the credit is waiting on scopes, and the webhook does not crash.

Keep WELCOME15 set to combine with order discounts, or the sample credit and WELCOME15 will not stack.

### Check it

`GET /api/shopify-order` lists the required scopes. `GET /api/shopify-order?check=1` mints a token and reports whether those scopes are granted. Neither response returns a token or secret.

After the scopes are approved, a new paid samples-only order should get a `SAMPLE-` code on its work order. A later wood order that uses that code should mark the credit used.

### Backfill

Dry run (default, writes nothing):

```
node scripts/sample-credit-backfill.mjs
```

After scopes are approved, and only when you mean to create real codes:

```
node scripts/sample-credit-backfill.mjs --apply
```

The backfill looks at the last 90 days, skips test orders, Shopify #71046, cancelled orders, unpaid orders, and orders that look fake.
