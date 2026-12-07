/**
 * Creditex lead webhook.
 *   POST /partners/creditex/leads   form-encoded, one field `lead` = the lead as JSON text
 *
 * Every lead is stored against the lead source named by CREDITEX_PLATFORM_CODE. Creditex sends no
 * auth header yet; the source's allowed IP ranges apply when it has any.
 *
 * Answers 200 once the lead is stored. Creditex resends failed leads by hand, so a repeated
 * CrediteX_Ref_ID answers 200 again and changes nothing. Leads are stored as "received": they are
 * delivered later, together with the other leads of their form submission.
 */

import type { FastifyInstance } from "fastify";
import type { Kysely } from "kysely";
import type { Env } from "@lim/config";
import { encrypt, isIpAllowed, normaliseCreditexLead, problems } from "@lim/core";
import type { Database } from "@lim/db";
import type { RateLimiters } from "../../plugins/rate-limits.js";
import { recordRejection, storeLead, type SubmitSource } from "../../services/submit-lead.js";

export interface CreditexRouteOptions {
  db: Kysely<Database>;
  config: Env;
  limiters: RateLimiters;
}

export async function creditexRoutes(
  app: FastifyInstance,
  opts: CreditexRouteOptions,
): Promise<void> {
  const { db, config } = opts;

  app.addHook("onRequest", opts.limiters.limitByIp);

  // Form bodies are accepted on this route only; everything else in the API is JSON.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string" },
    (_request, body, done) => {
      done(null, Object.fromEntries(new URLSearchParams(body as string)));
    },
  );

  app.post("/leads", async (request, reply) => {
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

    const source: SubmitSource = {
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
      await recordRejection(db, {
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
      await recordRejection(db, {
        ...base,
        externalLeadId: typeof ref === "string" ? ref : null,
        httpStatus: 422,
        errors: result.errors,
      });
      throw problems.validation(result.errors);
    }
    const { lead, groupKey, product, knownProduct } = result.value;
    if (!knownProduct) {
      request.log.warn(
        { ref: lead.external_lead_id, product },
        "Creditex lead with an unknown product: stored as sent",
      );
    }

    const stored = await db.transaction().execute((trx) =>
      storeLead(trx, config, {
        ...base,
        channel: "api",
        adminUserId: null,
        lead,
        agentId: null,
        groupKey,
        status: "received",
        acceptedHttpStatus: 200,
      }),
    );
    return reply.code(200).send(stored.body);
  });
}
