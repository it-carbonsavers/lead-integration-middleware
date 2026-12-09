/**
 * Creditex lead webhook (API 1 of 2: Creditex → us). Mounted by the API app at /partners/creditex.
 *   POST /partners/creditex/leads   form-encoded, one field `lead` = the lead as JSON text
 *
 * Every lead is stored against the lead source named by CREDITEX_PLATFORM_CODE. Creditex can't send
 * an auth header, so its URL carries a secret key (?key=CREDITEX_WEBHOOK_KEY); a wrong or missing
 * key answers 401 and stores nothing. The source's allowed IP ranges also apply when it has any.
 *
 * Answers 200 once the lead is stored. Creditex resends failed leads by hand, so a repeated
 * CrediteX_Ref_ID answers 200 again and changes nothing.
 *
 * A lead without a Submission_ID is delivered at once. The first lead of a submission waits
 * CREDITEX_GROUP_WAIT_SECONDS for the others, which are stored as "received" and sent with it as
 * one CRM lead. A lead whose submission is already being or was delivered is sent on its own, and
 * staff are told.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { Kysely, Transaction } from "kysely";
import type { Env } from "@lim/config";
import { encrypt, isIpAllowed, problems, type FieldError, type IntakeLead } from "@lim/core";
import { joinLeadGroup, lockLeadGroup, type Database, type GroupJoin } from "@lim/db";
import { enqueueDelivery, type PgBoss } from "@lim/jobs";
import { notifyInBackground } from "@lim/notify";
import { normaliseCreditexLead } from "./lead-format.js";

/** The lead source a webhook lead is recorded against. */
export interface PartnerSource {
  id: string;
  code: string;
  organisationId: string;
  credentialId: null;
}

interface RequestFacts {
  platform: PartnerSource;
  requestId: string;
  ip: string;
  idempotencyKey: null;
  payloadEnc: Buffer;
}

/**
 * The API's shared intake (apps/api services/submit-lead.ts), passed in so this folder needs
 * nothing from the API app: the same lead storing and rejection records as the API and portal.
 */
export interface PartnerIntake {
  storeLead(
    trx: Transaction<Database>,
    config: Env,
    input: RequestFacts & {
      channel: "api";
      adminUserId: null;
      lead: IntakeLead;
      agentId: null;
      groupKey: string | null;
      status: "queued" | "received";
      acceptedHttpStatus: 200;
    },
  ): Promise<{ leadId: string; created: boolean; body: { lead_ref: string } }>;
  recordRejection(
    db: Kysely<Database>,
    rejection: RequestFacts & {
      externalLeadId: string | null;
      httpStatus: number;
      errors: FieldError[];
    },
  ): Promise<void>;
}

/** Compares two secrets in constant time (hashed first, so their lengths don't leak). */
function sameSecret(given: string, expected: string): boolean {
  const hash = (s: string) => createHash("sha256").update(s).digest();
  return timingSafeEqual(hash(given), hash(expected));
}

export interface CreditexRouteOptions {
  db: Kysely<Database>;
  config: Env;
  boss: PgBoss;
  /** The API's per-IP rate limit. */
  limitByIp: (request: FastifyRequest) => Promise<void>;
  intake: PartnerIntake;
}

export async function creditexRoutes(
  app: FastifyInstance,
  opts: CreditexRouteOptions,
): Promise<void> {
  const { db, config, intake } = opts;

  app.addHook("onRequest", opts.limitByIp);

  // Form bodies are accepted on this route only; everything else in the API is JSON.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    },
  );

  app.post("/leads", async (request, reply) => {
    // The key travels in the query string, which request logs leave out.
    if (!config.CREDITEX_WEBHOOK_KEY) {
      request.log.error("Creditex lead refused: CREDITEX_WEBHOOK_KEY is not set");
      throw problems.unavailable();
    }
    const key = (request.query as { key?: unknown } | undefined)?.key;
    if (typeof key !== "string" || !sameSecret(key, config.CREDITEX_WEBHOOK_KEY)) {
      request.log.warn("Creditex lead refused: wrong or missing key");
      throw problems.unauthorized();
    }

    const platform = await db
      .selectFrom("platforms as p")
      .innerJoin("organisations as o", "o.id", "p.organisation_id")
      .select(["p.id", "p.code", "p.organisation_id", "p.status", "p.allowed_cidrs"])
      .select("o.status as organisation_status")
      .where("p.code", "=", config.CREDITEX_PLATFORM_CODE)
      .executeTakeFirst();
    if (!platform) {
      request.log.error(
        { code: config.CREDITEX_PLATFORM_CODE },
        "Creditex lead refused: no lead source with CREDITEX_PLATFORM_CODE",
      );
      throw problems.unavailable();
    }
    if (platform.status !== "active" || platform.organisation_status !== "active") {
      throw problems.forbidden("Platform is suspended");
    }
    if (platform.allowed_cidrs.length && !isIpAllowed(request.ip, platform.allowed_cidrs)) {
      request.log.warn({ platform: platform.code }, "source IP not allowed");
      throw problems.forbidden("Source IP address is not allowed");
    }

    const source: PartnerSource = {
      id: platform.id,
      code: platform.code,
      organisationId: platform.organisation_id,
      credentialId: null,
    };
    const body = request.body as Record<string, unknown> | undefined;
    const base = {
      platform: source,
      requestId: request.id,
      ip: request.ip,
      idempotencyKey: null,
      payloadEnc: encrypt(JSON.stringify(body ?? null), config.APP_ENCRYPTION_KEY),
    };

    let raw: unknown;
    try {
      if (typeof body?.["lead"] !== "string") throw new Error("lead is not text");
      raw = JSON.parse(body["lead"]);
    } catch {
      await intake.recordRejection(db, {
        ...base,
        externalLeadId: null,
        httpStatus: 400,
        errors: [{ path: "lead", code: "invalid_json" }],
      });
      throw problems.badRequest("Form field `lead` must hold the lead as JSON text");
    }

    const result = normaliseCreditexLead(raw, { defaultPhoneRegion: config.DEFAULT_PHONE_REGION });
    if (!result.ok) {
      const ref = (raw as { CrediteX_Ref_ID?: unknown } | null)?.CrediteX_Ref_ID;
      await intake.recordRejection(db, {
        ...base,
        externalLeadId: typeof ref === "string" ? ref : null,
        httpStatus: 422,
        errors: result.errors,
      });
      throw problems.validation(result.errors);
    }
    const { lead, groupKey, product, knownProduct, warnings } = result.value;
    if (warnings.length) {
      request.log.warn(
        { ref: lead.external_lead_id, warnings },
        "Creditex lead kept with warnings",
      );
    }
    if (!knownProduct) {
      request.log.warn(
        { ref: lead.external_lead_id, product },
        "Creditex lead with an unknown product: stored as sent",
      );
    }

    const { stored, join } = await db.transaction().execute(async (trx) => {
      let join: GroupJoin = { role: "first" };
      if (groupKey) {
        await lockLeadGroup(trx, platform.id, groupKey);
        join = await joinLeadGroup(trx, platform.id, groupKey);
      }
      const stored = await intake.storeLead(trx, config, {
        ...base,
        channel: "api",
        adminUserId: null,
        lead,
        agentId: null,
        groupKey,
        status: join.role === "member" ? "received" : "queued",
        acceptedHttpStatus: 200,
      });
      if (!stored.created) return { stored, join };
      // Kept despite something staff should see: shown in the lead's activity.
      for (const warning of warnings) {
        await trx
          .insertInto("lead_events")
          .values({
            lead_id: stored.leadId,
            type: warning,
            actor_type: "system",
            detail: JSON.stringify({ source: "creditex" }),
          })
          .execute();
      }

      if (join.role === "first") {
        const wait = groupKey ? config.CREDITEX_GROUP_WAIT_SECONDS : undefined;
        await enqueueDelivery(opts.boss, trx, { leadId: stored.leadId }, wait);
      } else {
        await trx
          .insertInto("lead_events")
          .values({
            lead_id: stored.leadId,
            type: join.role === "member" ? "grouped" : "late_in_group",
            actor_type: "system",
            detail: JSON.stringify({
              group_key: groupKey,
              with_lead_ref: join.firstLeadRef,
              ...(join.role === "late" ? { first_status: join.firstStatus } : {}),
            }),
          })
          .execute();
        if (join.role === "late") await enqueueDelivery(opts.boss, trx, { leadId: stored.leadId });
      }
      return { stored, join };
    });

    if (stored.created && join.role === "late") {
      notifyInBackground(
        { db, config },
        {
          event: "lead.late_in_group",
          dedupeKey: `lead.late_in_group:${stored.body.lead_ref}`,
          title: "Creditex lead sent on its own",
          body:
            join.firstStatus === "delivering" || join.firstStatus === "delivered"
              ? `Creditex lead ${lead.external_lead_id} arrived after the rest of its submission ` +
                `(${groupKey}) was sent to HubSpot, so it was sent as a separate lead.`
              : `Creditex lead ${lead.external_lead_id} was sent as a separate lead: the first lead ` +
                `of its submission (${groupKey}), ${join.firstLeadRef}, was not delivered ` +
                `(${join.firstStatus.replace("_", " ")}).`,
          link: `/leads/${stored.body.lead_ref}`,
        },
        (err) =>
          request.log.warn(
            { err: err instanceof Error ? err.message : err },
            "notification failed",
          ),
      );
    }
    return reply.code(200).send(stored.body);
  });
}
