/**
 * Sending Creditex status signals: order, what counts as received, retries with the same body,
 * failure after the last retry, a missing signal URL and the sweep for pending signals.
 */

import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Writable } from "node:stream";
import type { FastifyInstance } from "fastify";
import pino from "pino";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { vi } from "vitest";
import { QUEUES } from "@lim/core";
import { addPartnerSignals, createDestination, createOrganisation, createPlatform } from "@lim/db";
import type { PgBoss } from "@lim/jobs";
import { buildApp } from "../../../../apps/api/src/app.js";
import {
  creditexSignalBody,
  sendLeadSignals,
  sweepPendingSignals,
  type PartnerSignalCode,
} from "../../src/index.js";
import { createTestDatabase, startTestBoss, type TestDatabase } from "../../../../test/helpers.js";

const TZ = "Australia/Sydney";
const WEBHOOK_KEY = "test-creditex-webhook-key-0123456789abcdef";
let t: TestDatabase;
let app: FastifyInstance;
let boss: PgBoss;
let seq = 0;

/** Stand-in for the partner: records each body and answers `status`. */
let server: Server;
let signalUrl: string;
let status = 200;
let received: string[] = [];

/** Captured log lines, to check the signal URL never appears. */
const logLines: string[] = [];
const log = pino(
  { level: "debug" },
  new Writable({
    write(chunk, _enc, done) {
      logLines.push(String(chunk));
      done();
    },
  }),
);

const deps = (over: Record<string, unknown> = {}) => ({
  db: t.db,
  config: { ...t.config, CREDITEX_SIGNAL_URL: signalUrl, ...over },
  log,
  mailer: null,
});

/** Stores a Creditex lead and returns its id and Ref ID. */
async function creditexLead(): Promise<{ id: string; ref: string }> {
  const ref = `CX-${700000 + ++seq}`;
  const lead = {
    First_Name: "Sam",
    Last_Name: "Taylor",
    Full_Name: "Sam Taylor",
    Email: `sam${seq}@example.com`,
    Phone: `+614123460${String(seq).padStart(2, "0")}`,
    Mobile: "",
    Flat_House_No_Building_Apartment_Name: "",
    Street: "",
    City: "",
    State: "",
    Zip_Code: "2000",
    Country: "Australia",
    Products_Selected: ["Heatpump"],
    CrediteX_Ref_ID: ref,
    Submission_ID: "",
    Consent_checker: true,
    Original_Lead_Creation_Date_and_Time: "2026-12-01T10:15:00+11:00",
  };
  const res = await app.inject({
    method: "POST",
    url: `/partners/creditex/leads?key=${WEBHOOK_KEY}`,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    payload: new URLSearchParams({ lead: JSON.stringify(lead) }).toString(),
  });
  expect(res.statusCode).toBe(200);
  const row = await t.db
    .selectFrom("leads")
    .select("id")
    .where("external_lead_id", "=", ref)
    .executeTakeFirstOrThrow();
  return { id: row.id, ref };
}

async function addSignal(
  lead: { id: string; ref: string },
  signal: PartnerSignalCode,
  at: string,
  partnerStatus = "Stage",
) {
  const time = new Date(at);
  await addPartnerSignals(t.db, [
    {
      leadId: lead.id,
      refId: lead.ref,
      signal,
      signalTime: time,
      payload: creditexSignalBody({ refId: lead.ref, signal, at: time, partnerStatus }, TZ),
    },
  ]);
}

const signalsOf = (leadId: string) =>
  t.db
    .selectFrom("partner_signals")
    .select(["id", "signal", "status", "attempts", "http_status", "last_error", "sent_at"])
    .where("lead_id", "=", leadId)
    .orderBy("signal_time")
    .execute();

const job = (leadId: string, retryCount = 0) => ({
  id: `job-${leadId}`,
  retryCount,
  data: { leadId },
});

beforeAll(async () => {
  server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      received.push(body);
      res.writeHead(status, { "content-type": "application/json" });
      res.end("{}");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  signalUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hooks/secret-token-123`;

  t = await createTestDatabase({
    config: { RATE_LIMIT_IP_PER_MIN: "1000", CREDITEX_WEBHOOK_KEY: WEBHOOK_KEY },
  });
  boss = await startTestBoss(t);
  app = await buildApp({ config: t.config, db: t.db, boss, logger: false });
  await app.ready();
  const org = await createOrganisation(
    t.db,
    { name: "Org", slug: "org" },
    { type: "system", label: "test" },
  );
  await createPlatform(
    t.db,
    { organisationId: org.id, code: "CREDITEX", displayName: "Creditex" },
    { type: "system", label: "test" },
  );
  await createDestination(
    t.db,
    { type: "mock", name: "Mock", isDefault: true, config: {}, credentialRef: "NONE_REQUIRED" },
    { type: "system", label: "test" },
  );
});

beforeEach(() => {
  status = 200;
  received = [];
});

afterAll(async () => {
  await app?.close();
  await boss?.stop({ graceful: false, close: true });
  await t?.destroy();
  await new Promise((resolve) => server?.close(resolve));
});

describe("send-partner-signals", () => {
  it("sends a lead's signals oldest first as JSON, timed when sent, and marks them sent", async () => {
    const lead = await creditexLead();
    await addSignal(lead, "CONTACTED", "2026-12-01T03:05:00Z", "Contact made");
    await addSignal(lead, "LEAD_ACCEPTED", "2026-12-01T02:20:00Z", "Lead created");

    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-16T01:00:00.400Z") });
    const r = await sendLeadSignals(deps(), job(lead.id)).finally(() => vi.useRealTimers());
    expect(r).toEqual({ status: "done", sent: 2 });

    expect(received.map((b) => JSON.parse(b))).toEqual([
      {
        crediteX_ref_id: lead.ref,
        signal: "LEAD_ACCEPTED",
        signal_time: "2026-12-16T12:00:00+11:00",
        amount: "",
        event_date: "",
        reason: "",
        partner_status: "Lead created",
        remarks: "",
      },
      {
        crediteX_ref_id: lead.ref,
        signal: "CONTACTED",
        // Each one later than the last, so the partner keeps them all.
        signal_time: "2026-12-16T12:00:01+11:00",
        amount: "",
        event_date: "",
        reason: "",
        partner_status: "Contact made",
        remarks: "",
      },
    ]);
    const rows = await signalsOf(lead.id);
    expect(rows.map((s) => [s.signal, s.status, s.attempts, s.http_status])).toEqual([
      ["LEAD_ACCEPTED", "sent", 1, 200],
      ["CONTACTED", "sent", 1, 200],
    ]);
    expect(rows.every((s) => s.sent_at !== null)).toBe(true);

    // Nothing left: a second run sends nothing.
    expect(await sendLeadSignals(deps(), job(lead.id))).toEqual({ status: "done", sent: 0 });
    expect(received).toHaveLength(2);
  });

  it("times a new signal after the last one the partner was given", async () => {
    const lead = await creditexLead();
    await addSignal(lead, "LEAD_ACCEPTED", "2026-12-01T02:20:00Z");
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-16T01:00:00Z") });
    try {
      await sendLeadSignals(deps(), job(lead.id));
      await addSignal(lead, "CONTACTED", "2026-12-01T03:05:00Z");
      await sendLeadSignals(deps(), job(lead.id)); // same second
    } finally {
      vi.useRealTimers();
    }
    expect(received.map((b) => JSON.parse(b).signal_time)).toEqual([
      "2026-12-16T12:00:00+11:00",
      "2026-12-16T12:00:01+11:00",
    ]);
  });

  it("fills a won signal's missing date won with the send date", async () => {
    const lead = await creditexLead();
    await addSignal(lead, "CLOSED_WON", "2026-12-08T00:00:00Z");
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-16T01:00:00Z") });
    await sendLeadSignals(deps(), job(lead.id)).finally(() => vi.useRealTimers());
    expect(JSON.parse(received[0]!).event_date).toBe("2026-12-16");
  });

  it("sends signals with the same time in stage order", async () => {
    const lead = await creditexLead();
    await addSignal(lead, "PROPOSAL_SENT", "2026-12-04T00:00:00Z");
    await addSignal(lead, "CONTACTED", "2026-12-04T00:00:00Z");
    await sendLeadSignals(deps(), job(lead.id));
    expect(received.map((b) => JSON.parse(b).signal)).toEqual(["CONTACTED", "PROPOSAL_SENT"]);
  });

  it("retries on any answer but 200, resending the same body and signal_time", async () => {
    const lead = await creditexLead();
    await addSignal(lead, "LEAD_ACCEPTED", "2026-12-01T02:20:00Z");
    await addSignal(lead, "CONTACTED", "2026-12-01T03:05:00Z");

    status = 202;
    await expect(sendLeadSignals(deps(), job(lead.id))).rejects.toThrow(/http_202/);
    let rows = await signalsOf(lead.id);
    expect(rows.map((s) => [s.status, s.attempts, s.http_status, s.last_error])).toEqual([
      ["pending", 1, 202, "http_202"],
      ["pending", 0, null, null],
    ]);
    // The later signal waits for the earlier one.
    expect(received).toHaveLength(1);

    status = 200;
    expect(await sendLeadSignals(deps(), job(lead.id, 1))).toEqual({ status: "done", sent: 2 });
    expect(received[1]).toBe(received[0]);
    rows = await signalsOf(lead.id);
    expect(rows.map((s) => [s.status, s.attempts, s.last_error])).toEqual([
      ["sent", 2, null],
      ["sent", 1, null],
    ]);
  });

  it("marks the signal failed and tells staff when the last retry fails", async () => {
    const lead = await creditexLead();
    await addSignal(lead, "LEAD_ACCEPTED", "2026-12-01T02:20:00Z");
    await addSignal(lead, "CONTACTED", "2026-12-01T03:05:00Z");

    status = 503;
    const r = await sendLeadSignals(deps(), job(lead.id, QUEUES.sendPartnerSignals.retryLimit));
    expect(r).toEqual({ status: "failed", sent: 0, error: "http_503" });
    const [first, second] = await signalsOf(lead.id);
    expect([first!.status, second!.status]).toEqual(["failed", "pending"]);

    const logged = await t.db
      .selectFrom("notification_log")
      .select("event")
      .where("dedupe_key", "=", `signal.failed:${first!.id}`)
      .execute();
    expect(logged).toEqual([{ event: "signal.failed" }]);
  });

  it("records no response without the URL, and never logs the URL", async () => {
    const lead = await creditexLead();
    await addSignal(lead, "LEAD_ACCEPTED", "2026-12-01T02:20:00Z");
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const deadUrl = `http://127.0.0.1:${(closed.address() as AddressInfo).port}/hooks/secret-token-123`;
    await new Promise((resolve) => closed.close(resolve));

    await expect(
      sendLeadSignals(deps({ CREDITEX_SIGNAL_URL: deadUrl }), job(lead.id)),
    ).rejects.toThrow(/no_response/);
    const [row] = await signalsOf(lead.id);
    expect(row!.last_error).toMatch(/^no_response/);
    expect(row!.http_status).toBeNull();
    expect(row!.last_error).not.toContain("secret-token");
    expect(logLines.join("")).not.toContain("secret-token");
  });

  it("leaves signals pending while no signal URL is set", async () => {
    const lead = await creditexLead();
    await addSignal(lead, "LEAD_ACCEPTED", "2026-12-01T02:20:00Z");
    const r = await sendLeadSignals(deps({ CREDITEX_SIGNAL_URL: undefined }), job(lead.id));
    expect(r).toEqual({ status: "no_url", sent: 0 });
    const [row] = await signalsOf(lead.id);
    expect([row!.status, row!.attempts]).toEqual(["pending", 0]);
    expect(received).toHaveLength(0);
  });

  it("queues a send for every lead with pending signals", async () => {
    const a = await creditexLead();
    const b = await creditexLead();
    await addSignal(a, "LEAD_ACCEPTED", "2026-12-01T02:20:00Z");
    await addSignal(b, "LEAD_ACCEPTED", "2026-12-01T02:20:00Z");
    const queued: string[] = [];
    await sweepPendingSignals(deps(), async (id) => queued.push(id));
    expect(queued).toEqual(expect.arrayContaining([a.id, b.id]));

    const none: string[] = [];
    expect(
      await sweepPendingSignals(deps({ CREDITEX_SIGNAL_URL: undefined }), async (id) =>
        none.push(id),
      ),
    ).toBe(0);
    expect(none).toEqual([]);
  });
});
