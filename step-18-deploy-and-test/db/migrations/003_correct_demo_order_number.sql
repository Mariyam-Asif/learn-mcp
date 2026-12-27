UPDATE staging.flat_sales
SET order_number = 'SO-2025-0021'
WHERE org_id = 'demo-stockroom'
  AND customer_email = 'owner@harborviewdeli.example'
  AND order_number = 'SO-2025-0020';
