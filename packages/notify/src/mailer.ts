/**
 * Email through Resend (https://resend.com). When RESEND_API_KEY or EMAIL_FROM is not set,
 * email is off and only in-app notifications are created. The sender's domain must be verified
 * in Resend.
 */

import type { Env } from "@lim/config";

export interface EmailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: EmailMessage): Promise<void>;
}

const RESEND_URL = "https://api.resend.com/emails";

export function emailStatus(config: Env): {
  configured: boolean;
  from: string | null;
  missing_key: boolean;
} {
  return {
    configured: Boolean(config.RESEND_API_KEY && config.EMAIL_FROM),
    from: config.EMAIL_FROM ?? null,
    missing_key: Boolean(config.EMAIL_FROM && !config.RESEND_API_KEY),
  };
}

/** The Resend mailer, or null when email is not configured. */
export function resendMailer(
  config: Env,
  fetchImpl: typeof fetch = fetch,
  url: string = RESEND_URL,
): Mailer | null {
  const key = config.RESEND_API_KEY;
  const from = config.EMAIL_FROM;
  if (!key || !from) return null;
  return {
    async send(m) {
      const res = await fetchImpl(url, {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ from, to: [m.to], subject: m.subject, text: m.text, html: m.html }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) {
        // Resend explains the problem in "message" (e.g. the domain is not verified).
        let reason = `Resend returned ${res.status}`;
        try {
          const body = (await res.json()) as { message?: unknown };
          if (typeof body.message === "string") reason += `: ${body.message}`;
        } catch {
          // not JSON: keep the status only
        }
        throw new Error(reason.slice(0, 200));
      }
    },
  };
}
