/**
 * Versioned migrations using Kysely's Migrator with a static provider: every migration is
 * imported explicitly, so the same list works from TypeScript sources and compiled dist/.
 * Add new migrations to the map below in order; never edit one that has been applied anywhere.
 */

import type { Kysely } from "kysely";
import { Migrator, type Migration, type MigrationResult } from "kysely/migration";
import * as m0001 from "./migrations/0001_foundation.js";
import * as m0002 from "./migrations/0002_leads.js";
import * as m0003 from "./migrations/0003_admin_auth.js";
import * as m0004 from "./migrations/0004_provider_users.js";
import * as m0005 from "./migrations/0005_consent_recordings.js";
import * as m0006 from "./migrations/0006_retention_and_status.js";
import * as m0007 from "./migrations/0007_sftp_management.js";
import * as m0008 from "./migrations/0008_hosted_sftp_only.js";
import * as m0009 from "./migrations/0009_portal_upload.js";
import * as m0010 from "./migrations/0010_upload_lead_choice.js";
import * as m0011 from "./migrations/0011_lead_outcomes.js";
import * as m0012 from "./migrations/0012_hubspot_lead_import.js";
import * as m0013 from "./migrations/0013_quote_value.js";
import * as m0014 from "./migrations/0014_deal_credit.js";
import * as m0015 from "./migrations/0015_lead_deals.js";
import * as m0016 from "./migrations/0016_lead_contact_fields.js";
import * as m0017 from "./migrations/0017_notifications.js";
import * as m0018 from "./migrations/0018_notification_settings.js";
import * as m0019 from "./migrations/0019_sale_install_dates.js";
import * as m0020 from "./migrations/0020_portal_lead_entry.js";
import * as m0021 from "./migrations/0021_lead_group_key.js";
import * as m0022 from "./migrations/0022_partner_signals.js";
import * as m0023 from "./migrations/0023_outcome_signal_dates.js";
import * as m0024 from "./migrations/0024_deal_products.js";
import * as m0025 from "./migrations/0025_recreated_hubspot_leads.js";
import * as m0026 from "./migrations/0026_lead_source_sub_method.js";
import * as m0027 from "./migrations/0027_password_reset_tokens.js";
import * as m0028 from "./migrations/0028_lead_delete_permission.js";
import * as m0029 from "./migrations/0029_platform_features.js";

export const MIGRATIONS: Record<string, Migration> = {
  "0001_foundation": m0001,
  "0002_leads": m0002,
  "0003_admin_auth": m0003,
  "0004_provider_users": m0004,
  "0005_consent_recordings": m0005,
  "0006_retention_and_status": m0006,
  "0007_sftp_management": m0007,
  "0008_hosted_sftp_only": m0008,
  "0009_portal_upload": m0009,
  "0010_upload_lead_choice": m0010,
  "0011_lead_outcomes": m0011,
  "0012_hubspot_lead_import": m0012,
  "0013_quote_value": m0013,
  "0014_deal_credit": m0014,
  "0015_lead_deals": m0015,
  "0016_lead_contact_fields": m0016,
  "0017_notifications": m0017,
  "0018_notification_settings": m0018,
  "0019_sale_install_dates": m0019,
  "0020_portal_lead_entry": m0020,
  "0021_lead_group_key": m0021,
  "0022_partner_signals": m0022,
  "0023_outcome_signal_dates": m0023,
  "0024_deal_products": m0024,
  "0025_recreated_hubspot_leads": m0025,
  "0026_lead_source_sub_method": m0026,
  "0027_password_reset_tokens": m0027,
  "0028_lead_delete_permission": m0028,
  "0029_platform_features": m0029,
};

const TABLE = "schema_migrations";
const LOCK_TABLE = "schema_migrations_lock";

function migrator(db: Kysely<any>): Migrator {
  return new Migrator({
    db,
    provider: { getMigrations: async () => MIGRATIONS },
    migrationTableName: TABLE,
    migrationLockTableName: LOCK_TABLE,
    // Releases can reach production in a different order from development (a fix shipped
    // before an earlier feature), so a migration older than ones already run is still applied.
    allowUnorderedMigrations: true,
  });
}

export interface MigrationRun {
  results: MigrationResult[];
  error?: unknown;
}

export async function migrateToLatest(db: Kysely<any>): Promise<MigrationRun> {
  const { results = [], error } = await migrator(db).migrateToLatest();
  return error === undefined ? { results } : { results, error };
}

export async function migrateDown(db: Kysely<any>): Promise<MigrationRun> {
  const { results = [], error } = await migrator(db).migrateDown();
  return error === undefined ? { results } : { results, error };
}

export async function migrationStatus(
  db: Kysely<any>,
): Promise<{ name: string; executedAt: Date | null }[]> {
  const list = await migrator(db).getMigrations();
  return list.map((m) => ({ name: m.name, executedAt: m.executedAt ?? null }));
}

/** True when every known migration has been applied (used by /health/ready). */
export async function isSchemaCurrent(db: Kysely<any>): Promise<boolean> {
  try {
    const status = await migrationStatus(db);
    return status.every((m) => m.executedAt !== null);
  } catch {
    return false;
  }
}
