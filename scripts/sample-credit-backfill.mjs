/* One-time backfill: sample orders from the last 90 days that never got
   a credit code. Dry run by default. Pass --apply only after the new
   Shopify scopes are approved, and never during development.

     node scripts/sample-credit-backfill.mjs
     node scripts/sample-credit-backfill.mjs --days 90
     node scripts/sample-credit-backfill.mjs --apply
*/

import { backfillSampleCredits } from "./sample-credit.mjs";

const args = process.argv.slice(2);
const apply = args.includes("--apply");
const daysArg = args.find((a) => a.startsWith("--days="));
const daysFlag = args.indexOf("--days");
const days = Number(daysArg ? daysArg.slice(7) : daysFlag >= 0 ? args[daysFlag + 1] : 90) || 90;

if (apply) {
  console.log("APPLYING sample credits on Shopify. This creates real discount codes.");
} else {
  console.log("DRY RUN. Nothing will be created on Shopify or saved in Ops. Pass --apply to write.");
}

try {
  const result = await backfillSampleCredits({ days, apply });
  for (const row of result.results) {
    const credit = row.issued?.credit || row.credit;
    const reason = row.issued?.reason || row.reason || row.message || "";
    const code = credit?.code ? ` ${credit.code} $${credit.amount}` : "";
    console.log(`#${row.order} ${row.status}${code}${reason ? ` (${reason})` : ""}`);
  }
  console.log(`RESULT ${JSON.stringify({ days: result.days, apply: result.apply, count: result.count })}`);
} catch (e) {
  console.error(e.message);
  process.exit(1);
}
