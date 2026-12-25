reports: sales summary subtracts a returned and refunded item once

- `reports.sales_summary` (and `reports.compare_businesses`) revenue now includes goods later returned; their refund stays in `refunded`, so `net_revenue` no longer subtracts them twice. No field changes.
