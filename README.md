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
