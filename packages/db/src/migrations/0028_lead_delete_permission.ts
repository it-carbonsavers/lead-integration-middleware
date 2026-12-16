/**
 * New permission leads.delete (delete a test lead for good), for super admins only. A database made
 * from 0001 after this permission was added already has it.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    INSERT INTO role_permissions (role_code, permission)
    SELECT 'super_admin', 'leads.delete' WHERE EXISTS (SELECT 1 FROM roles WHERE code = 'super_admin')
    ON CONFLICT DO NOTHING
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM role_permissions WHERE permission = 'leads.delete'`.execute(db);
}
