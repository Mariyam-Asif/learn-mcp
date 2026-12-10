import type { Client } from "pg";
import { z } from "zod";
import { tenantKey, type TenantScope } from "./tenant";

/**
 * Per-company settings, read and written in Neon and cached in Workers KV.
 *
 * The database is the source of truth. KV holds the same small object under
 * `org:<orgId>:settings` for at most a minute, so most reads do not open a
 * Postgres transaction. The cache key is built only by `tenantKey`, and an
 * update deletes it, so one company's settings cannot answer another's call.
 */

/** The settings a company can change, in the shape tools return. */
export const companySettingsSchema = z.object({
  currency: z.string().regex(/^[A-Z]{3}$/),
  fiscalYearStartMonth: z.number().int().min(1).max(12),
  salesThreshold: z.string().regex(/^\d+\.\d{2}$/),
  updatedAt: z.iso.datetime().nullable(),
});
export type CompanySettings = z.infer<typeof companySettingsSchema>;

/** A partial change; an omitted field keeps its stored value. */
export type CompanySettingsPatch = {
  currency?: string;
  fiscalYearStartMonth?: number;
  salesThreshold?: number;
};

/** What a company gets before it saves its own settings. */
export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStartMonth: 1,
  salesThreshold: "0.00",
  updatedAt: null,
};

/** KV's minimum expiry is 60 seconds. Settings tolerate that much staleness. */
const CACHE_TTL_SECONDS = 60;

type SettingsRow = {
  currency: string;
  fiscal_year_start_month: number;
  sales_threshold: string;
  updated_at: Date | string;
};

function toSettings(row: SettingsRow): CompanySettings {
  return {
    currency: row.currency,
    fiscalYearStartMonth: row.fiscal_year_start_month,
    salesThreshold: row.sales_threshold,
    updatedAt: row.updated_at instanceof Date
      ? row.updated_at.toISOString()
      : new Date(row.updated_at).toISOString(),
  };
}

/**
 * Read one company's settings inside the transaction that already has the
 * company set. A company with no saved row gets the documented defaults; it
 * does not get another company's values.
 */
export async function readCompanySettings(
  client: Client,
  orgId: string,
): Promise<CompanySettings> {
  const { rows } = await client.query<SettingsRow>(
    `SELECT currency, fiscal_year_start_month, sales_threshold, updated_at
     FROM public.company_settings
     WHERE org_id = $1`,
    [orgId],
  );
  const row = rows[0];
  return row ? toSettings(row) : { ...DEFAULT_COMPANY_SETTINGS };
}

/**
 * Create or partially update one company's settings and return the row as
 * stored. `COALESCE` keeps an omitted field's current value, in both the first
 * insert and the conflict update, so one tool call never resets the others.
 */
export async function writeCompanySettings(
  client: Client,
  orgId: string,
  patch: CompanySettingsPatch,
): Promise<CompanySettings> {
  const { rows } = await client.query<SettingsRow>(
    `INSERT INTO public.company_settings (
       org_id, currency, fiscal_year_start_month, sales_threshold
     )
     VALUES ($1, COALESCE($2::text, 'USD'), COALESCE($3::smallint, 1), COALESCE($4::numeric, 0))
     ON CONFLICT (org_id) DO UPDATE
       SET currency = COALESCE($2::text, public.company_settings.currency),
           fiscal_year_start_month = COALESCE($3::smallint, public.company_settings.fiscal_year_start_month),
           sales_threshold = COALESCE($4::numeric, public.company_settings.sales_threshold),
           updated_at = now()
     RETURNING currency, fiscal_year_start_month, sales_threshold, updated_at`,
    [
      orgId,
      patch.currency ?? null,
      patch.fiscalYearStartMonth ?? null,
      patch.salesThreshold ?? null,
    ],
  );
  const row = rows[0];
  if (!row) throw new Error("The settings write returned no row.");
  return toSettings(row);
}

/**
 * Read the cached copy. A missing, malformed or unreadable entry is a cache
 * miss, never an error: the database still has the answer.
 */
export async function readCachedCompanySettings(
  env: Env,
  ctx: TenantScope,
): Promise<CompanySettings | null> {
  try {
    const raw = await env.learn_mcp_step_08_settings.get(
      tenantKey(ctx, "settings"),
      "json",
    );
    const parsed = companySettingsSchema.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch (error) {
    console.error("Could not read the company settings cache", {
      message: error instanceof Error ? error.message : "Unknown error",
    });
    return null;
  }
}

/** Cache a settings object; a failed write only costs the next read a query. */
export async function writeCachedCompanySettings(
  env: Env,
  ctx: TenantScope,
  settings: CompanySettings,
): Promise<void> {
  try {
    await env.learn_mcp_step_08_settings.put(
      tenantKey(ctx, "settings"),
      JSON.stringify(settings),
      { expirationTtl: CACHE_TTL_SECONDS },
    );
  } catch (error) {
    console.error("Could not write the company settings cache", {
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
}

/**
 * Clear the cached copy after an update. This is best effort: if KV refuses
 * the delete, the entry expires within a minute, and the tool still reports the
 * value it saved rather than pretending the write failed.
 */
export async function clearCompanySettingsCache(
  env: Env,
  ctx: TenantScope,
): Promise<void> {
  try {
    await env.learn_mcp_step_08_settings.delete(tenantKey(ctx, "settings"));
  } catch (error) {
    console.error("Could not clear the company settings cache", {
      message: error instanceof Error ? error.message : "Unknown error",
    });
  }
}
