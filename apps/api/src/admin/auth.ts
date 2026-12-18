/**
 * Admin authentication: local accounts (argon2id passwords), opaque server-side sessions,
 * account lockout, permission checks and organisation scoping.
 *
 * SSO (Microsoft Entra / Google) is the intended production option but needs an external identity
 * provider, so it is deferred while development is local-only.
 */

import { createHash, randomBytes } from "node:crypto";
import { hash, verify } from "@node-rs/argon2";
import type { FastifyReply, FastifyRequest } from "fastify";
import { sql, type Kysely } from "kysely";
import type { Env } from "@lim/config";
import {
  ALL_FEATURES,
  problems,
  resolveFeatures,
  type FeatureKey,
  type Features,
  type Permission,
} from "@lim/core";
import { notifyInBackground, renderEmail, type Mailer } from "@lim/notify";
import { writeAudit, type Database } from "@lim/db";

export const SESSION_COOKIE = "lim_admin_session";
export const CSRF_HEADER = "x-lim-admin";

export interface AdminContext {
  id: string;
  email: string;
  name: string | null;
  /** null = internal staff (all organisations) */
  organisationId: string | null;
  /** Set for lead-provider portal users: every query is restricted to this platform. */
  platformId: string | null;
  platformCode: string | null;
  /** What this user may see: the source's feature settings for portal users, everything for staff. */
  features: Features;
  roles: string[];
  permissions: Set<Permission>;
  sessionHash: Buffer;
}

declare module "fastify" {
  interface FastifyRequest {
    admin?: AdminContext;
  }
}

type AuthConfig = Pick<
  Env,
  | "ADMIN_SESSION_HOURS"
  | "ADMIN_SESSION_IDLE_MINUTES"
  | "ADMIN_LOCKOUT_THRESHOLD"
  | "ADMIN_LOCKOUT_MINUTES"
  | "ADMIN_COOKIE_SECURE"
>;

export const PASSWORD_RULE = { min: 12, max: 128 };

export function validatePassword(pw: string): string | null {
  if (pw.length < PASSWORD_RULE.min) return `must be at least ${PASSWORD_RULE.min} characters`;
  if (pw.length > PASSWORD_RULE.max) return `must be at most ${PASSWORD_RULE.max} characters`;
  return null;
}

export const hashPassword = (pw: string) => hash(pw); // argon2id, library defaults (OWASP minimums)

/** Random temporary password: 20 chars from an unambiguous alphabet (~115 bits). */
export function generatePassword(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz23456789";
  const bytes = randomBytes(20);
  return Array.from(bytes, (b) => alphabet[b % alphabet.length]).join("");
}

const sessionHash = (token: string) => createHash("sha256").update(token).digest();

// A real argon2id hash of a random value, verified against when the email is unknown,
// so response time does not reveal whether an account exists.
let dummyHash: Promise<string> | null = null;
const getDummyHash = () => (dummyHash ??= hash(randomBytes(16).toString("hex")));

export interface LoginResult {
  token: string;
  expiresAt: Date;
}

/** Returns a session token, or null for any failure (unknown, wrong password, locked, disabled). */
export async function login(
  db: Kysely<Database>,
  config: Env,
  input: {
    email: string;
    password: string;
    ip: string;
    userAgent: string | null;
    requestId: string;
  },
): Promise<LoginResult | null> {
  const email = input.email.trim().toLowerCase();
  const user = await db
    .selectFrom("admin_users")
    .selectAll()
    .where(sql`lower(email)`, "=", email)
    .executeTakeFirst();

  const fail = async (reason: string) => {
    await writeAudit(db, {
      actorType: "admin",
      actorId: user?.id ?? null,
      actorLabel: user ? user.email : "unknown-account",
      organisationId: user?.organisation_id ?? null,
      action: "admin.login_failed",
      targetType: "admin_user",
      targetId: user?.id ?? null,
      requestId: input.requestId,
      ip: input.ip,
      detail: { reason },
    });
    return null;
  };

  if (!user || !user.password_hash || user.auth_provider !== "local") {
    await verify(await getDummyHash(), input.password).catch(() => false);
    return fail("unknown_account");
  }
  if (user.status !== "active") {
    await verify(user.password_hash, input.password).catch(() => false);
    return fail("account_not_active");
  }
  if (user.locked_until && user.locked_until.getTime() > Date.now()) {
    return fail("locked");
  }

  const ok = await verify(user.password_hash, input.password).catch(() => false);
  if (!ok) {
    const failures = user.failed_login_count + 1;
    const lock = failures >= config.ADMIN_LOCKOUT_THRESHOLD;
    await db
      .updateTable("admin_users")
      .set({
        failed_login_count: lock ? 0 : failures,
        locked_until: lock ? new Date(Date.now() + config.ADMIN_LOCKOUT_MINUTES * 60_000) : null,
      })
      .where("id", "=", user.id)
      .execute();
    if (lock) {
      const until = Date.now() + config.ADMIN_LOCKOUT_MINUTES * 60_000;
      notifyInBackground(
        { db, config },
        {
          event: "account.locked",
          dedupeKey: `account.locked:${user.id}:${Math.floor(until / 60_000)}`,
          title: `Account locked: ${user.email}`,
          body: `${user.email} was locked after ${config.ADMIN_LOCKOUT_THRESHOLD} failed sign-ins. It unlocks automatically after ${config.ADMIN_LOCKOUT_MINUTES} minutes, or can be unlocked in Settings → Users & access. If this wasn't them, someone may be guessing the password.`,
          link: "/settings/users",
        },
        () => {},
      );
    }
    return fail(lock ? "wrong_password_locked" : "wrong_password");
  }

  const token = randomBytes(32).toString("base64url");
  const expiresAt = new Date(Date.now() + config.ADMIN_SESSION_HOURS * 3_600_000);
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("admin_users")
      .set({ failed_login_count: 0, locked_until: null, last_login_at: sql`now()` })
      .where("id", "=", user.id)
      .execute();
    await trx
      .insertInto("admin_sessions")
      .values({
        id_hash: sessionHash(token),
        user_id: user.id,
        expires_at: expiresAt,
        ip: input.ip,
        user_agent: input.userAgent?.slice(0, 300) ?? null,
      })
      .execute();
    // Opportunistic clean-up of expired sessions.
    await trx
      .deleteFrom("admin_sessions")
      .where("expires_at", "<", sql<Date>`now()`)
      .execute();
    await writeAudit(trx, {
      actorType: "admin",
      actorId: user.id,
      actorLabel: user.email,
      organisationId: user.organisation_id,
      action: "admin.login",
      targetType: "admin_user",
      targetId: user.id,
      requestId: input.requestId,
      ip: input.ip,
    });
  });
  return { token, expiresAt };
}

export async function logout(db: Kysely<Database>, admin: AdminContext, req: FastifyRequest) {
  await db.deleteFrom("admin_sessions").where("id_hash", "=", admin.sessionHash).execute();
  await writeAudit(db, {
    actorType: "admin",
    actorId: admin.id,
    actorLabel: admin.email,
    organisationId: admin.organisationId,
    action: "admin.logout",
    requestId: req.id,
    ip: req.ip,
  });
}

/** Changes the signed-in user's password; ends their other sessions. Returns false if `current` is wrong. */
export async function changePassword(
  db: Kysely<Database>,
  admin: AdminContext,
  current: string,
  next: string,
  req: FastifyRequest,
): Promise<boolean> {
  const user = await db
    .selectFrom("admin_users")
    .select(["password_hash"])
    .where("id", "=", admin.id)
    .executeTakeFirst();
  if (!user?.password_hash || !(await verify(user.password_hash, current).catch(() => false)))
    return false;
  const newHash = await hashPassword(next);
  await db.transaction().execute(async (trx) => {
    await trx
      .updateTable("admin_users")
      .set({ password_hash: newHash, password_changed_at: sql`now()` })
      .where("id", "=", admin.id)
      .execute();
    await trx
      .deleteFrom("admin_sessions")
      .where("user_id", "=", admin.id)
      .where("id_hash", "!=", admin.sessionHash)
      .execute();
    await writeAudit(trx, {
      actorType: "admin",
      actorId: admin.id,
      actorLabel: admin.email,
      action: "user.password_changed",
      targetType: "admin_user",
      targetId: admin.id,
      requestId: req.id,
      ip: req.ip,
    });
  });
  return true;
}

/** How long a "Forgot password" link works. */
export const RESET_LINK_MINUTES = 60;

/**
 * "Forgot password": emails a one-time link to an active local account. Gives no sign of whether
 * the account exists; the email is sent in the background so timing does not tell either.
 */
export async function requestPasswordReset(
  db: Kysely<Database>,
  config: Env,
  mailer: Mailer | null,
  input: { email: string; ip: string; requestId: string },
  log: { error: (obj: object, msg: string) => void },
): Promise<void> {
  const email = input.email.trim().toLowerCase();
  const user = await db
    .selectFrom("admin_users")
    .select(["id", "email", "name", "organisation_id", "status", "auth_provider", "password_hash"])
    .where(sql`lower(email)`, "=", email)
    .executeTakeFirst();
  if (!user || user.status !== "active" || user.auth_provider !== "local" || !user.password_hash)
    return;
  if (!mailer || !config.ADMIN_PUBLIC_URL) {
    log.error(
      { missing: !mailer ? "email" : "ADMIN_PUBLIC_URL" },
      "Password reset requested but email or ADMIN_PUBLIC_URL is not set up",
    );
    return;
  }

  const token = randomBytes(32).toString("base64url");
  await db.transaction().execute(async (trx) => {
    // Only the newest link works.
    await trx.deleteFrom("password_reset_tokens").where("user_id", "=", user.id).execute();
    await trx
      .insertInto("password_reset_tokens")
      .values({
        id_hash: sessionHash(token),
        user_id: user.id,
        expires_at: new Date(Date.now() + RESET_LINK_MINUTES * 60_000),
        ip: input.ip,
      })
      .execute();
    await writeAudit(trx, {
      actorType: "admin",
      actorId: user.id,
      actorLabel: user.email,
      organisationId: user.organisation_id,
      action: "user.password_reset_requested",
      targetType: "admin_user",
      targetId: user.id,
      requestId: input.requestId,
      ip: input.ip,
    });
  });

  const message = renderEmail(
    {
      title: "Reset your password",
      body: `${user.name ? `Hi ${user.name},\n\n` : ""}We received a request to reset the password for your Lead Integration account (${user.email}). Use the button below to choose a new password. The link works once and expires in ${RESET_LINK_MINUTES} minutes.\n\nIf you didn't ask for this, you can ignore this email. Your password stays the same.`,
      url: `${config.ADMIN_PUBLIC_URL}/reset-password?token=${token}`,
      buttonLabel: "Choose a new password",
      account: true,
    },
    config,
  );
  void mailer
    .send({ to: user.email, ...message })
    .catch((err: unknown) =>
      log.error(
        { err: err instanceof Error ? err.message : String(err) },
        "Password reset email failed",
      ),
    );
}

/**
 * Sets a new password from a "Forgot password" link. Unlocks the account, ends every session and
 * uses up the link. Returns false when the link is unknown, used or expired.
 */
export async function resetPasswordWithToken(
  db: Kysely<Database>,
  input: { token: string; newPassword: string; ip: string; requestId: string },
): Promise<boolean> {
  const idHash = sessionHash(input.token);
  const row = await db
    .selectFrom("password_reset_tokens as t")
    .innerJoin("admin_users as u", "u.id", "t.user_id")
    .select(["u.id", "u.email", "u.organisation_id", "u.status", "u.auth_provider"])
    .where("t.id_hash", "=", idHash)
    .where("t.used_at", "is", null)
    .where("t.expires_at", ">", sql<Date>`now()`)
    .executeTakeFirst();
  if (!row || row.status !== "active" || row.auth_provider !== "local") return false;

  const newHash = await hashPassword(input.newPassword);
  return db.transaction().execute(async (trx) => {
    // Mark used first, so two requests with the same link cannot both succeed.
    const used = await trx
      .updateTable("password_reset_tokens")
      .set({ used_at: sql`now()` })
      .where("id_hash", "=", idHash)
      .where("used_at", "is", null)
      .executeTakeFirst();
    if (Number(used.numUpdatedRows) !== 1) return false;
    await trx
      .updateTable("admin_users")
      .set({
        password_hash: newHash,
        password_changed_at: sql`now()`,
        locked_until: null,
        failed_login_count: 0,
      })
      .where("id", "=", row.id)
      .execute();
    await trx.deleteFrom("admin_sessions").where("user_id", "=", row.id).execute();
    await trx
      .deleteFrom("password_reset_tokens")
      .where("user_id", "=", row.id)
      .where("id_hash", "!=", idHash)
      .execute();
    await writeAudit(trx, {
      actorType: "admin",
      actorId: row.id,
      actorLabel: row.email,
      organisationId: row.organisation_id,
      action: "user.password_reset_by_link",
      targetType: "admin_user",
      targetId: row.id,
      requestId: input.requestId,
      ip: input.ip,
    });
    return true;
  });
}

export function setSessionCookie(
  reply: FastifyReply,
  config: AuthConfig,
  token: string,
  expiresAt: Date,
) {
  reply.setCookie(SESSION_COOKIE, token, {
    httpOnly: true,
    secure: config.ADMIN_COOKIE_SECURE,
    sameSite: "strict",
    path: "/",
    expires: expiresAt,
  });
}

export function clearSessionCookie(reply: FastifyReply, config: AuthConfig) {
  reply.clearCookie(SESSION_COOKIE, {
    httpOnly: true,
    secure: config.ADMIN_COOKIE_SECURE,
    sameSite: "strict",
    path: "/",
  });
}

/** onRequest hook: loads the admin from the session cookie or rejects with 401. */
export function createSessionAuthenticator(db: Kysely<Database>, config: AuthConfig) {
  return async function authenticateAdmin(request: FastifyRequest): Promise<void> {
    const token = request.cookies[SESSION_COOKIE];
    if (!token || token.length > 100) throw problems.unauthorized();
    const idHash = sessionHash(token);

    const row = await db
      .selectFrom("admin_sessions as s")
      .innerJoin("admin_users as u", "u.id", "s.user_id")
      .select([
        "u.id",
        "u.email",
        "u.name",
        "u.organisation_id",
        "u.platform_id",
        "u.status",
        "s.expires_at",
        "s.last_seen_at",
      ])
      .where("s.id_hash", "=", idHash)
      .executeTakeFirst();

    const idleCutoff = Date.now() - config.ADMIN_SESSION_IDLE_MINUTES * 60_000;
    if (
      !row ||
      row.status !== "active" ||
      row.expires_at.getTime() <= Date.now() ||
      row.last_seen_at.getTime() < idleCutoff
    ) {
      if (row) await db.deleteFrom("admin_sessions").where("id_hash", "=", idHash).execute();
      throw problems.unauthorized();
    }

    if (Date.now() - row.last_seen_at.getTime() > 60_000) {
      await db
        .updateTable("admin_sessions")
        .set({ last_seen_at: sql`now()` })
        .where("id_hash", "=", idHash)
        .execute();
    }

    const perms = await db
      .selectFrom("admin_user_roles as ur")
      .innerJoin("role_permissions as rp", "rp.role_code", "ur.role_code")
      .select(["ur.role_code", "rp.permission"])
      .where("ur.user_id", "=", row.id)
      .execute();

    const platform = row.platform_id
      ? await db
          .selectFrom("platforms")
          .select(["code", "features"])
          .where("id", "=", row.platform_id)
          .executeTakeFirst()
      : undefined;

    request.admin = {
      id: row.id,
      email: row.email,
      name: row.name,
      organisationId: row.organisation_id,
      platformId: row.platform_id,
      platformCode: platform?.code ?? null,
      features: row.platform_id ? resolveFeatures(platform?.features) : ALL_FEATURES,
      roles: [...new Set(perms.map((p) => p.role_code))],
      permissions: new Set(perms.map((p) => p.permission as Permission)),
      sessionHash: idHash,
    };
  };
}

/** preHandler factory: requires a permission (and optionally internal staff). */
export function requirePermission(permission: Permission, opts: { internalOnly?: boolean } = {}) {
  return async (request: FastifyRequest) => {
    const admin = request.admin;
    if (!admin) throw problems.unauthorized();
    if (!admin.permissions.has(permission)) throw problems.forbidden("Missing permission");
    if (opts.internalOnly && admin.organisationId !== null)
      throw problems.forbidden("Internal staff only");
  };
}

/** Whether this user may see a feature (switched off for their lead source = no). */
export const hasFeature = (admin: AdminContext, key: FeatureKey) => admin.features[key];

/** preHandler factory: the route is a feature switched off for the user's lead source = 404. */
export function requireFeature(key: FeatureKey) {
  return async (request: FastifyRequest) => {
    const admin = request.admin;
    if (!admin) throw problems.unauthorized();
    if (!hasFeature(admin, key)) throw problems.notFound();
  };
}

export const actorOf = (req: FastifyRequest) => ({
  type: "admin" as const,
  id: req.admin!.id,
  label: req.admin!.email,
  requestId: req.id,
  ip: req.ip,
});
