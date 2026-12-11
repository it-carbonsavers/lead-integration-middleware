/**
 * Branded notification email (Carbon Savers Brand Book: Slate Gray #273F41, Mantis #80B458,
 * Cream #EDF0DA, Outfit with email-safe fallbacks). Built with tables and inline styles so it
 * renders the same in Gmail, Outlook and phone mail apps. The logo is loaded from the admin
 * site (ADMIN_PUBLIC_URL); without it the name is shown as text.
 */

import type { Env } from "@lim/config";
import { severityOf, type Severity } from "./events.js";

export interface EmailContent {
  /** Catalogue event key (sets the label colour); omit for a plain message such as a test. */
  event?: string;
  title: string;
  body: string;
  /** Full address of the related admin page. */
  url?: string | null;
  /** Button text; default "Open in Lead Integration". */
  buttonLabel?: string;
  /**
   * An email about the reader's own account (such as a password reset): no severity label, and
   * the footer explains why it was sent instead of offering to turn emails off.
   */
  account?: boolean;
}

const C = {
  slate: "#273F41",
  slateText: "#475C5E",
  muted: "#7D8C8D",
  line: "#D4D9D9",
  page: "#F5F7F4",
  mantis: "#80B458",
  mantisDark: "#4F744B",
  cream: "#EDF0DA",
};

const LABEL: Record<Severity, { text: string; fg: string; bg: string; bar: string }> = {
  urgent: { text: "Action needed", fg: "#B42318", bg: "#FEF3F2", bar: "#D92D20" },
  warning: { text: "Needs attention", fg: "#B54708", bg: "#FFFAEB", bar: "#F79009" },
  info: { text: "For your information", fg: C.mantisDark, bg: "#F2F8EE", bar: C.mantis },
};

const FONT = "'Outfit','Segoe UI',Helvetica,Arial,sans-serif";

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** Summary bodies are "Label: value" lines; show them as a neat two-column table. */
function bodyHtml(body: string): string {
  const lines = body.split("\n").filter((l) => l.trim() !== "");
  const isTable = lines.length > 1 && lines.every((l) => /^[^:]{2,40}: /.test(l));
  if (!isTable)
    return `<p style="margin:0;font-size:15px;line-height:24px;color:${C.slateText};">${esc(body).replace(/\n/g, "<br>")}</p>`;
  const rows = lines
    .map((l, i) => {
      const at = l.indexOf(": ");
      const border = i === lines.length - 1 ? "" : `border-bottom:1px solid ${C.line};`;
      return `<tr>
<td style="padding:10px 0;${border}font-size:14px;color:${C.slateText};">${esc(l.slice(0, at))}</td>
<td align="right" style="padding:10px 0;${border}font-size:14px;font-weight:600;color:${C.slate};">${esc(l.slice(at + 2))}</td>
</tr>`;
    })
    .join("");
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-family:${FONT};">${rows}</table>`;
}

export function renderEmail(
  n: EmailContent,
  config?: Pick<Env, "ADMIN_PUBLIC_URL" | "APP_ENV">,
): { subject: string; text: string; html: string } {
  const admin = config?.ADMIN_PUBLIC_URL ?? null;
  const test = config ? config.APP_ENV !== "production" : false;
  const label = LABEL[n.event ? severityOf(n.event) : "info"];
  const preheader = n.body.split("\n")[0]!.slice(0, 140);
  const subject = `${test ? "[TEST] " : ""}${n.title}`;

  const text = [
    test ? "TEST ENVIRONMENT\n" : "",
    n.title,
    "",
    n.body,
    n.url ? `\n${n.buttonLabel ?? "Open in Lead Integration"}: ${n.url}` : "",
    "",
    "—",
    "Carbon Savers · Lead Integration",
    n.account
      ? "You are receiving this because of a request for your Lead Integration account."
      : admin
        ? `Turn emails off in My account: ${admin}/account`
        : "You can turn emails off in My account.",
  ].join("\n");

  const logo = admin
    ? `<img src="${esc(admin)}/brand/logo-primary.png" width="132" height="51" alt="Carbon Savers" style="display:block;border:0;outline:none;text-decoration:none;height:51px;width:132px;font-family:${FONT};font-size:20px;font-weight:700;color:${C.slate};">`
    : `<span style="font-size:22px;font-weight:700;color:${C.slate};letter-spacing:-0.3px;">carbon savers</span>`;

  const button = n.url
    ? `<table role="presentation" cellpadding="0" cellspacing="0" style="margin-top:28px;">
<tr><td style="border-radius:999px;background:${C.slate};">
<a href="${esc(n.url)}" style="display:inline-block;padding:12px 24px;font-family:${FONT};font-size:14px;font-weight:600;color:#FFFFFF;text-decoration:none;border-radius:999px;">${esc(n.buttonLabel ?? "Open in Lead Integration")} &rarr;</a>
</td></tr></table>`
    : "";

  const footerLinks = n.account
    ? ""
    : admin
      ? `<a href="${esc(admin)}/account" style="color:${C.mantisDark};text-decoration:underline;">Turn off emails</a>
&nbsp;&middot;&nbsp;<a href="${esc(admin)}/notifications" style="color:${C.mantisDark};text-decoration:underline;">All notifications</a>`
      : "You can turn emails off in My account.";

  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<meta name="supported-color-schemes" content="light">
<title>${esc(subject)}</title>
</head>
<body style="margin:0;padding:0;background:${C.page};-webkit-text-size-adjust:100%;">
<div style="display:none;max-height:0;overflow:hidden;opacity:0;color:${C.page};">${esc(preheader)}&nbsp;&zwnj;&nbsp;&zwnj;&nbsp;&zwnj;</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:${C.page};">
<tr><td align="center" style="padding:32px 16px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;font-family:${FONT};">
${
  test
    ? `<tr><td style="padding:0 0 12px;text-align:center;font-size:12px;color:${C.muted};">Test environment &middot; not a live alert</td></tr>`
    : ""
}
<tr><td style="background:#FFFFFF;border:1px solid ${C.line};border-radius:16px;overflow:hidden;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0">
<tr><td style="height:4px;line-height:4px;font-size:0;background:${C.mantis};">&nbsp;</td></tr>
<tr><td style="padding:24px 32px 20px;border-bottom:1px solid ${C.line};">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr>
<td valign="middle">${logo}</td>
<td valign="middle" align="right" style="font-size:11px;font-weight:600;letter-spacing:1.2px;text-transform:uppercase;color:${C.muted};">Lead Integration</td>
</tr></table>
</td></tr>
<tr><td style="padding:28px 32px 32px;">
${
  n.account
    ? ""
    : `<table role="presentation" cellpadding="0" cellspacing="0"><tr>
<td style="background:${label.bg};border-left:3px solid ${label.bar};border-radius:4px;padding:4px 10px;font-size:12px;font-weight:600;color:${label.fg};">${label.text}</td>
</tr></table>`
}
<h1 style="margin:${n.account ? "0" : "16px"} 0 12px;font-size:22px;line-height:30px;font-weight:700;color:${C.slate};">${esc(n.title)}</h1>
${bodyHtml(n.body)}
${button}
</td></tr>
</table>
</td></tr>
<tr><td style="padding:20px 24px 0;text-align:center;font-size:12px;line-height:20px;color:${C.muted};">
${
  n.account
    ? "You are receiving this because of a request for your Carbon Savers Lead Integration account."
    : `You are receiving this because of your role in Carbon Savers Lead Integration.<br>
${footerLinks}`
}
</td></tr>
<tr><td style="padding:16px 0 0;text-align:center;">
<span style="display:inline-block;width:24px;height:2px;background:${C.mantis};border-radius:2px;"></span>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  return { subject, text, html };
}
