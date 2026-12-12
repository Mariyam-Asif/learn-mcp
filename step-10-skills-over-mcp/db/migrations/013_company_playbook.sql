-- Company-authored playbook material is stored as plain business data.
ALTER TABLE public.company_settings
  ADD COLUMN IF NOT EXISTS sales_targets text,
  ADD COLUMN IF NOT EXISTS product_terms text,
  ADD COLUMN IF NOT EXISTS sign_off_steps text;

ALTER TABLE public.company_settings
  ADD CONSTRAINT company_settings_sales_targets_length CHECK (sales_targets IS NULL OR length(sales_targets) <= 2000),
  ADD CONSTRAINT company_settings_product_terms_length CHECK (product_terms IS NULL OR length(product_terms) <= 2000),
  ADD CONSTRAINT company_settings_sign_off_steps_length CHECK (sign_off_steps IS NULL OR length(sign_off_steps) <= 2000);
