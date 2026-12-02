/**
 * Email over SMTP (e.g. a Microsoft 365 or Google Workspace mailbox). When SMTP_HOST is not set,
 * email is off and only in-app notifications are created.
 */

import nodemailer, { type Transporter } from "nodemailer";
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

/** Email is ready once the server and sender are set, and the password when a login is used. */
const emailReady = (config: Env) =>
  Boolean(config.SMTP_HOST && config.SMTP_FROM && (!config.SMTP_USER || config.SMTP_PASSWORD));

export function emailStatus(config: Env): {
  configured: boolean;
  from: string | null;
  missing_password: boolean;
} {
  return {
    configured: emailReady(config),
    from: config.SMTP_FROM ?? null,
    missing_password: Boolean(config.SMTP_HOST && config.SMTP_USER && !config.SMTP_PASSWORD),
  };
}

let cached: { key: string; transport: Transporter } | undefined;

/** The SMTP mailer, or null when email is not configured. */
export function smtpMailer(config: Env): Mailer | null {
  if (!emailReady(config) || !config.SMTP_HOST || !config.SMTP_FROM) return null;
  const key = `${config.SMTP_HOST}:${config.SMTP_PORT}:${config.SMTP_USER ?? ""}`;
  if (cached?.key !== key) {
    cached = {
      key,
      transport: nodemailer.createTransport({
        host: config.SMTP_HOST,
        port: config.SMTP_PORT,
        secure: config.SMTP_SECURE,
        requireTLS: !config.SMTP_SECURE,
        ...(config.SMTP_USER
          ? { auth: { user: config.SMTP_USER, pass: config.SMTP_PASSWORD ?? "" } }
          : {}),
        connectionTimeout: 15_000,
        socketTimeout: 30_000,
      }),
    };
  }
  const transport = cached.transport;
  const from = config.SMTP_FROM;
  return {
    async send(m) {
      await transport.sendMail({ from, to: m.to, subject: m.subject, text: m.text, html: m.html });
    },
  };
}

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** A plain, branded notification email. */
export function renderEmail(n: { title: string; body: string; url?: string | null }): {
  subject: string;
  text: string;
  html: string;
} {
  const text = [n.body, n.url ? `\nOpen: ${n.url}` : "", "\n— Lead Integration"].join("\n");
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#0f172a;max-width:560px">
<p style="font-size:16px;font-weight:bold;margin:0 0 12px">${escapeHtml(n.title)}</p>
<p style="margin:0 0 16px;line-height:1.5">${escapeHtml(n.body).replace(/\n/g, "<br>")}</p>
${n.url ? `<p style="margin:0 0 16px"><a href="${escapeHtml(n.url)}" style="background:#047857;color:#fff;padding:8px 14px;border-radius:6px;text-decoration:none">Open in Lead Integration</a></p>` : ""}
<p style="color:#64748b;font-size:12px;margin:24px 0 0">Lead Integration notifications. You can turn emails off in My account.</p>
</div>`;
  return { subject: `[Lead Integration] ${n.title}`, text, html };
}
