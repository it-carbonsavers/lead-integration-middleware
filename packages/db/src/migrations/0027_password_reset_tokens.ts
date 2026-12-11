/**
 * One-time links for "Forgot password". Only a hash of each link's token is kept, so a copy of
 * the database cannot be used to reset anyone's password.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE password_reset_tokens (
      id_hash bytea PRIMARY KEY,
      user_id uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
      created_at timestamptz NOT NULL DEFAULT now(),
      expires_at timestamptz NOT NULL,
      used_at timestamptz,
      ip text
    );
    CREATE INDEX password_reset_tokens_user_idx ON password_reset_tokens (user_id);
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS password_reset_tokens;`.execute(db);
}
