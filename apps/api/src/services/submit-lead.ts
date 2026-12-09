/**
 * Lead submission use case (Lead Processing and Validation).
 *
 *  1. validate + normalise (rejections are recorded too, so they show up in admin/reports)
 *  2. duplicate protection:
 *       - same Idempotency-Key from the same platform  -> replay original answer
 *       - same (platform, external_lead_id)            -> replay original answer, never re-delivered
 *       - same phone/email from any platform within N days -> accepted, flagged possible_duplicate
 *  3. one transaction: agent upsert, lead insert, submission record, timeline event, delivery job
 *
 * Used by both intake channels: the provider API (POST /v1/leads) and the portal's New lead form
 * (POST /admin/v1/leads). Both go through exactly this code; only `channel` and who sent it differ.
 *
 * storeLead (step 3 without the agent and the delivery job) is shared with partner webhooks
 * (Creditex), which validate their own payload and decide when the lead is delivered.
 */

import { sql, type Kysely, type Transaction } from "kysely";
import type { Env } from "@lim/config";
import {
  encrypt,
  newLeadRef,
  normaliseLeadSubmission,
  problems,
  type FieldError,
  type IntakeLead,
} from "@lim/core";
import {
  emailIndex,
  leadRowFromSubmission,
  phoneIndex,
  type Database,
  type LeadStatus,
} from "@lim/db";
import { enqueueDelivery, type PgBoss } from "@lim/jobs";

export interface SubmitDeps {
  db: Kysely<Database>;
  boss: PgBoss;
  config: Env;
}

/** The lead source the lead is recorded against (from the API key, or the portal user's source). */
export interface SubmitSource {
  id: string;
  code: string;
  organisationId: string;
  /** The API key used; null for portal entries. */
  credentialId: string | null;
}

export type SubmitChannel = "api" | "portal";

export interface SubmitRequest {
  platform: SubmitSource;
  /** Defaults to "api". */
  channel?: SubmitChannel;
  /** Portal entries: the signed-in user who entered the lead. */
  adminUserId?: string | null;
  requestId: string;
  ip: string;
  idempotencyKey: string | null;
  body: unknown;
}

export interface SubmitResponseBody {
  lead_ref: string;
  external_lead_id: string;
  status: string;
  duplicate: boolean;
  possible_duplicate: boolean;
  received_at: string;
}

export interface SubmitResult {
  httpStatus: 200 | 202;
  body: SubmitResponseBody;
}

const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{8,128}$/;

export async function submitLead(deps: SubmitDeps, req: SubmitRequest): Promise<SubmitResult> {
  const { db, config } = deps;
  const channel: SubmitChannel = req.channel ?? "api";
  const adminUserId = req.adminUserId ?? null;

  if (req.idempotencyKey !== null && !IDEMPOTENCY_KEY.test(req.idempotencyKey)) {
    throw problems.badRequest("Idempotency-Key must be 8-128 characters: letters, digits, . _ : -");
  }

  const encryptedPayload = encrypt(JSON.stringify(req.body ?? null), config.APP_ENCRYPTION_KEY);
  const result = normaliseLeadSubmission(req.body, {
    defaultPhoneRegion: config.DEFAULT_PHONE_REGION,
  });

  if (!result.ok) {
    const raw = req.body as { external_lead_id?: unknown } | null;
    await recordRejection(db, {
      ...req,
      externalLeadId: typeof raw?.external_lead_id === "string" ? raw.external_lead_id : null,
      httpStatus: 422,
      errors: result.errors,
      payloadEnc: encryptedPayload,
    });
    throw problems.validation(result.errors);
  }
  const lead = result.lead;

  if (req.idempotencyKey) {
    const replay = await replayByIdempotencyKey(
      db,
      req.platform.id,
      req.idempotencyKey,
      lead.external_lead_id,
    );
    if (replay) return replay;
  }

  try {
    return await db.transaction().execute(async (trx) => {
      const agent = await trx
        .insertInto("agents")
        .values({
          platform_id: req.platform.id,
          external_agent_id: lead.agent.external_id,
          name: lead.agent.name ?? null,
          email: lead.agent.email ?? null,
        })
        .onConflict((oc) =>
          oc.columns(["platform_id", "external_agent_id"]).doUpdateSet({
            name: sql`coalesce(excluded.name, agents.name)`,
            email: sql`coalesce(excluded.email, agents.email)`,
            last_seen_at: sql`now()`,
          }),
        )
        .returning("id")
        .executeTakeFirstOrThrow();

      const stored = await storeLead(trx, config, {
        platform: req.platform,
        channel,
        adminUserId,
        requestId: req.requestId,
        ip: req.ip,
        idempotencyKey: req.idempotencyKey,
        payloadEnc: encryptedPayload,
        lead,
        agentId: agent.id,
        groupKey: null,
        status: "queued",
        acceptedHttpStatus: 202,
      });
      if (stored.created) await enqueueDelivery(deps.boss, trx, { leadId: stored.leadId });
      return { httpStatus: stored.created ? (202 as const) : (200 as const), body: stored.body };
    });
  } catch (err) {
    // A concurrent request with the same Idempotency-Key won the race: answer like a replay.
    if (isUniqueViolation(err, "submissions_idempotency_key") && req.idempotencyKey) {
      const replay = await replayByIdempotencyKey(
        db,
        req.platform.id,
        req.idempotencyKey,
        lead.external_lead_id,
      );
      if (replay) return replay;
    }
    throw err;
  }
}

export interface StoreLeadInput {
  platform: SubmitSource;
  channel: SubmitChannel;
  adminUserId: string | null;
  requestId: string;
  ip: string;
  idempotencyKey: string | null;
  /** The raw request body, encrypted (kept on the submission record). */
  payloadEnc: Buffer;
  lead: IntakeLead;
  agentId: string | null;
  /** Leads from one form submission share it; they are never flagged against each other. */
  groupKey: string | null;
  /** "queued" when a delivery job is booked with it; "received" while it waits for its group. */
  status: Extract<LeadStatus, "queued" | "received">;
  /** The HTTP status the caller answers a newly stored lead with (kept on the submission). */
  acceptedHttpStatus: 200 | 202;
}

export interface StoredLead {
  leadId: string;
  /** False when the source already sent this external_lead_id (a replay: nothing changed). */
  created: boolean;
  body: SubmitResponseBody;
}

/**
 * Stores one validated lead inside the caller's transaction: the lead row, the submission record,
 * the timeline event and the soft-duplicate check. A repeat external_lead_id from the same source
 * stores only a "duplicate" submission and returns the original lead. Books no delivery job.
 */
export async function storeLead(
  trx: Transaction<Database>,
  config: Env,
  input: StoreLeadInput,
): Promise<StoredLead> {
  const { lead, platform } = input;
  const keys = {
    encryptionKey: config.APP_ENCRYPTION_KEY,
    blindIndexKey: config.APP_BLIND_INDEX_KEY,
  };
  const submission = {
    platform_id: platform.id,
    credential_id: platform.credentialId,
    channel: input.channel,
    admin_user_id: input.adminUserId,
    external_lead_id: lead.external_lead_id,
    idempotency_key: input.idempotencyKey,
    request_id: input.requestId,
    source_ip: input.ip,
    payload_enc: input.payloadEnc,
  };

  const retentionUntil = new Date(Date.now() + config.LEAD_RETENTION_DAYS * 86_400_000);
  const inserted = await trx
    .insertInto("leads")
    .values({
      ...leadRowFromSubmission(
        lead,
        {
          leadRef: newLeadRef(),
          organisationId: platform.organisationId,
          platformId: platform.id,
          agentId: input.agentId,
          retentionUntil,
          destinationId: null,
          groupKey: input.groupKey,
        },
        keys,
      ),
      status: input.status,
      origin: input.channel,
    })
    .onConflict((oc) => oc.columns(["platform_id", "external_lead_id"]).doNothing())
    .returning(["id", "lead_ref", "status", "received_at"])
    .executeTakeFirst();

  if (!inserted) {
    // Same platform already sent this external_lead_id: replay, never deliver twice.
    const existing = await trx
      .selectFrom("leads")
      .select(["id", "lead_ref", "status", "received_at", "possible_duplicate_of"])
      .where("platform_id", "=", platform.id)
      .where("external_lead_id", "=", lead.external_lead_id)
      .executeTakeFirstOrThrow();
    await trx
      .insertInto("submissions")
      .values({ ...submission, lead_id: existing.id, outcome: "duplicate", http_status: 200 })
      .execute();
    return {
      leadId: existing.id,
      created: false,
      body: {
        lead_ref: existing.lead_ref,
        external_lead_id: lead.external_lead_id,
        status: existing.status,
        duplicate: true,
        possible_duplicate: existing.possible_duplicate_of !== null,
        received_at: existing.received_at.toISOString(),
      },
    };
  }

  // Soft duplicate: same customer phone/email recently, from any platform. Leads from the same
  // form submission (same source and group key) are siblings, not duplicates.
  const groupKey = input.groupKey;
  const earlier = await trx
    .selectFrom("leads")
    .select(["id", "lead_ref"])
    .where("id", "<>", inserted.id)
    .where(
      "received_at",
      ">",
      sql<Date>`now() - make_interval(days => ${config.DUPLICATE_WINDOW_DAYS})`,
    )
    .where((eb) =>
      eb.or([
        eb("phone_bidx", "=", phoneIndex(lead.customer.phone, keys)),
        ...(lead.customer.email
          ? [eb("email_bidx", "=", emailIndex(lead.customer.email, keys))]
          : []),
      ]),
    )
    .$if(groupKey !== null, (qb) =>
      qb.where((eb) =>
        eb.or([
          eb("platform_id", "<>", platform.id),
          eb("group_key", "is", null),
          eb("group_key", "<>", groupKey!),
        ]),
      ),
    )
    .orderBy("received_at", "asc")
    .limit(1)
    .executeTakeFirst();

  const byAdmin = input.channel === "portal" && input.adminUserId !== null;
  await trx
    .insertInto("lead_events")
    .values({
      lead_id: inserted.id,
      type: "received",
      from_status: null,
      to_status: input.status,
      actor_type: byAdmin ? "admin" : "platform",
      actor_id: byAdmin ? input.adminUserId : platform.id,
      detail: JSON.stringify({
        request_id: input.requestId,
        platform: platform.code,
        channel: input.channel,
        ...(groupKey ? { group_key: groupKey } : {}),
      }),
    })
    .execute();

  if (earlier) {
    await trx
      .updateTable("leads")
      .set({ possible_duplicate_of: earlier.id })
      .where("id", "=", inserted.id)
      .execute();
    await trx
      .insertInto("lead_events")
      .values({
        lead_id: inserted.id,
        type: "possible_duplicate",
        actor_type: "system",
        detail: JSON.stringify({
          of_lead_ref: earlier.lead_ref,
          window_days: config.DUPLICATE_WINDOW_DAYS,
        }),
      })
      .execute();
  }

  await trx
    .insertInto("submissions")
    .values({
      ...submission,
      lead_id: inserted.id,
      outcome: "accepted",
      http_status: input.acceptedHttpStatus,
    })
    .execute();

  return {
    leadId: inserted.id,
    created: true,
    body: {
      lead_ref: inserted.lead_ref,
      external_lead_id: lead.external_lead_id,
      status: inserted.status,
      duplicate: false,
      possible_duplicate: earlier !== undefined,
      received_at: inserted.received_at.toISOString(),
    },
  };
}

async function replayByIdempotencyKey(
  db: Kysely<Database>,
  platformId: string,
  key: string,
  externalLeadId: string,
): Promise<SubmitResult | null> {
  const prior = await db
    .selectFrom("submissions as s")
    .innerJoin("leads as l", "l.id", "s.lead_id")
    .select([
      "l.lead_ref",
      "l.external_lead_id",
      "l.status",
      "l.received_at",
      "l.possible_duplicate_of",
    ])
    .where("s.platform_id", "=", platformId)
    .where("s.idempotency_key", "=", key)
    .where("s.outcome", "=", "accepted")
    .executeTakeFirst();
  if (!prior) return null;
  if (prior.external_lead_id !== externalLeadId) {
    throw problems.conflict("Idempotency-Key was already used for a different lead");
  }
  return {
    httpStatus: 200,
    body: {
      lead_ref: prior.lead_ref,
      external_lead_id: prior.external_lead_id,
      status: prior.status,
      duplicate: true,
      possible_duplicate: prior.possible_duplicate_of !== null,
      received_at: prior.received_at.toISOString(),
    },
  };
}

export interface Rejection {
  platform: SubmitSource;
  channel?: SubmitChannel;
  adminUserId?: string | null;
  requestId: string;
  ip: string;
  idempotencyKey: string | null;
  /** The lead's id as the source sent it, when it could be read. */
  externalLeadId: string | null;
  httpStatus: number;
  errors: FieldError[];
  payloadEnc: Buffer;
}

/** Records a rejected submission, so it shows up in admin and reports. */
export async function recordRejection(db: Kysely<Database>, rejection: Rejection): Promise<void> {
  const ext = rejection.externalLeadId;
  await db
    .insertInto("submissions")
    .values({
      platform_id: rejection.platform.id,
      credential_id: rejection.platform.credentialId,
      channel: rejection.channel ?? "api",
      admin_user_id: rejection.adminUserId ?? null,
      external_lead_id: ext && ext.length <= 100 ? ext : null,
      idempotency_key: rejection.idempotencyKey,
      request_id: rejection.requestId,
      source_ip: rejection.ip,
      outcome: "rejected",
      http_status: rejection.httpStatus,
      error_summary: JSON.stringify(rejection.errors),
      payload_enc: rejection.payloadEnc,
    })
    .execute();
}

function isUniqueViolation(err: unknown, constraint: string): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: string }).code === "23505" &&
    (err as { constraint?: string }).constraint === constraint
  );
}
