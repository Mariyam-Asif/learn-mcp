# Sales review template

Use this structure for the review itself. Keep it under about 200 words and let the chart or table carry the detail.

## Headline

One sentence: the period, the total, and the change from a complete comparable period, if there is one.

> March 2026 sales were 128,400 USD, up about 15% from February.

Only give a comparison when both periods are complete and come from the same grouped query. If there is no usable prior period, stop after the total.

## What drove it

Two or three bullets, each a number and what it means. Take them from the `product`, `customer` or `month` rows you actually queried.

- Oak bookcase: 41,200 USD, the largest product line and up from third place in February.
- Two customers placed 38% of the month's orders, so the month was concentrated rather than broad.

## Risks

One or two bullets: what would make next month worse, and the evidence for it.

- The top product is also the one with the longest lead time, so a repeat month may not be reproducible.

## Recommendations

Two actions. Each names an action, an owner role and the expected effect. Keep them specific to this company's rows.

1. Sales lead: reorder the two fastest-moving products before the next peak, to avoid stockouts in the top 38% of revenue.
2. Owner: agree payment terms with the two largest customers, to reduce concentration risk.

## Data note

One short line: the period, the tools used, and any caveat the reader needs.

> Source: get_sales_summary (month, product, customer) and list_orders for March 2026; totals include orders in every status.

---

## Illustrative example

> **March 2026:** sales were 128,400 USD, up about 15% from February's 112,000 USD.
>
> **What drove it:** Oak bookcase led with 41,200 USD, and two customers placed 38% of the month's orders. Order count rose from 54 to 61.
>
> **Risks:** revenue is concentrated in two accounts, and the leading product has the longest lead time.
>
> **Recommendations:** the sales lead should reorder the two fastest-moving products before the next peak; the owner should agree payment terms with the two largest customers.
>
> **Data note:** get_sales_summary (month, product, customer) and list_orders, March 2026; totals include all order statuses.

The example's numbers are invented. Never reuse them; every figure in a real review comes from a tool result in the same conversation.

## Checks

- No number without a source.
- No percentage without two complete periods.
- No customer name unless the user asked about customers.
- No recommendation that could have been written without opening this company's data.
