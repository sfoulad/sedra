- Money writes: `orders.refund` `amount`, `promotions.create` `value` and `catalog.prices.bulk_update` `changes[].amount`
  now also accept an exact decimal string (for example `"12.345"`), as expenses, purchasing and quotations already do.
  Strings are parsed without rounding: more digits than the currency allows is refused with 400 `invalid_input` /
  `too_many_decimals` (`details.decimals`, `currency_code`, `field`); a value that is not a plain decimal (`"1e3"`,
  `"-1"`) or is zero where zero is not allowed is `invalid_amount`. JSON numbers behave exactly as before (additive).
