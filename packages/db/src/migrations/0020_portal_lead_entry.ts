/**
 * Leads can also be entered in the web portal (as well as sent over the API):
 *  - leads.origin allows 'portal'
 *  - submissions.channel ('api' | 'portal') and submissions.admin_user_id (who entered it)
 *  - new permission leads.create for lead source users and administrators
 */

import { sql, type Kysely } from "kysely";

const ROLES_WITH_CREATE = ["super_admin", "admin", "provider_viewer"];

export async function up(db: Kysely<unknown>): Promise<void> {
  // The original CHECK was declared inline (auto-named), so drop it by definition, not by name.
  await sql`
    DO $$
    DECLARE c text;
    BEGIN
      FOR c IN SELECT conname FROM pg_constraint
               WHERE conrelid = 'leads'::regclass AND contype = 'c'
                 AND pg_get_constraintdef(oid) LIKE '%origin%'
      LOOP
        EXECUTE format('ALTER TABLE leads DROP CONSTRAINT %I', c);
      END LOOP;
    END $$;
  `.execute(db);
  await sql`
    ALTER TABLE leads ADD CONSTRAINT leads_origin_check
      CHECK (origin IN ('api', 'hubspot_import', 'portal'));
    ALTER TABLE submissions
      ADD COLUMN channel text NOT NULL DEFAULT 'api' CHECK (channel IN ('api', 'portal')),
      ADD COLUMN admin_user_id uuid REFERENCES admin_users(id) ON DELETE SET NULL;
  `.execute(db);
  for (const role of ROLES_WITH_CREATE) {
    await sql`
      INSERT INTO role_permissions (role_code, permission)
      SELECT ${role}, 'leads.create' WHERE EXISTS (SELECT 1 FROM roles WHERE code = ${role})
      ON CONFLICT DO NOTHING
    `.execute(db);
  }
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DELETE FROM role_permissions WHERE permission = 'leads.create';
    ALTER TABLE submissions DROP COLUMN IF EXISTS admin_user_id, DROP COLUMN IF EXISTS channel;
    UPDATE leads SET origin = 'api' WHERE origin = 'portal';
    ALTER TABLE leads DROP CONSTRAINT IF EXISTS leads_origin_check;
    ALTER TABLE leads ADD CONSTRAINT leads_origin_check
      CHECK (origin IN ('api', 'hubspot_import'));
  `.execute(db);
}
