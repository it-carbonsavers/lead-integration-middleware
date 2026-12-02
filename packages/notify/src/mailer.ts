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
