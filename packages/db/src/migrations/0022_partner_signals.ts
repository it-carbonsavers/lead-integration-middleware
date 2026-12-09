/**
 * Status signals sent to a lead partner (Creditex): an outbox and its audit trail. One row per
 * signal per lead, sent in order by the send-partner-signals job. A retry sends the same payload
 * (and so the same signal_time). The payload holds no personal data: the partner's reference, the
 * signal code and time, the stage name, an amount, a date, a reason or a remark.
 */

import { sql, type Kysely } from "kysely";

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE partner_signals (
      id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      lead_id      uuid NOT NULL REFERENCES leads(id) ON DELETE CASCADE,
      ref_id       text NOT NULL,
      signal       text NOT NULL CHECK (signal IN ('LEAD_ACCEPTED','CONTACTED','PROPOSAL_SENT',
                     'CLOSED_WON','INSTALLATION_COMPLETED','CLOSED_LOST')),
      signal_time  timestamptz NOT NULL,
      payload      jsonb NOT NULL,
      status       text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','failed')),
      attempts     integer NOT NULL DEFAULT 0,
      http_status  integer,
      last_error   text,
      sent_at      timestamptz,
      created_at   timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX partner_signals_lead_idx ON partner_signals (lead_id, created_at);
    CREATE INDEX partner_signals_open_idx ON partner_signals (created_at) WHERE status = 'pending';
  `.execute(db);
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS partner_signals`.execute(db);
}
