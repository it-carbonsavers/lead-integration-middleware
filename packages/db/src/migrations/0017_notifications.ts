/**
 * Notifications: organisation-wide rules per event (on/off, channels, which roles receive it),
 * each user's in-app notifications, a send log that makes every event notify only once, and a
 * personal "email me" switch on admin users.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE notification_rules (
      event       text PRIMARY KEY,
      enabled     boolean NOT NULL DEFAULT true,
      in_app      boolean NOT NULL DEFAULT true,
      email       boolean NOT NULL DEFAULT true,
      roles       text[] NOT NULL DEFAULT '{super_admin,admin}',
      updated_by  uuid REFERENCES admin_users(id) ON DELETE SET NULL,
      updated_at  timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE notifications (
      id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id     uuid NOT NULL REFERENCES admin_users(id) ON DELETE CASCADE,
      event       text NOT NULL,
      title       text NOT NULL,
      body        text NOT NULL,
      link        text,
      created_at  timestamptz NOT NULL DEFAULT now(),
      read_at     timestamptz
    );
    CREATE INDEX notifications_user_idx ON notifications (user_id, created_at DESC);
    CREATE TABLE notification_log (
      dedupe_key  text PRIMARY KEY,
      event       text NOT NULL,
      recipients  integer NOT NULL DEFAULT 0,
      emailed     integer NOT NULL DEFAULT 0,
      email_error text,
      created_at  timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE admin_users ADD COLUMN notify_email boolean NOT NULL DEFAULT true;
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE admin_users DROP COLUMN IF EXISTS notify_email;
    DROP TABLE IF EXISTS notification_log;
    DROP TABLE IF EXISTS notifications;
    DROP TABLE IF EXISTS notification_rules;
  `.execute(db);
}
