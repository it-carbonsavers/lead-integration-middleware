"use client";

/**
 * New lead form. Sends the same lead body as POST /v1/leads to POST /admin/v1/leads, which runs
 * the same intake (validation, duplicate checks, consent rules, delivery). Errors come back with
 * the API's own field paths and codes and are shown next to the field.
 */

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useRef, useState } from "react";
import { api, ApiError, type FieldError } from "@/lib/api";
import { can, hasFeature, isProvider, useMe } from "@/lib/me";
import type { Options } from "@/lib/types";
import {
  MAX_MB,
  RECORDING_ACCEPT,
  UPLOAD_REASON,
  uploadRecordingFile,
  type UploadResult,
} from "@/components/upload-recordings";
import {
  Button,
  Card,
  ErrorBanner,
  Input,
  Notice,
  PageHeader,
  Select,
  Textarea,
  cx,
  useLoad,
} from "@/components/ui";

const RECORDING_EXT = /\.(wav|mp3|m4a|ogg)$/i;

/** What happened to the recording attached in the form (after the lead was created). */
function recordingMessage(r: Exclude<UploadResult, { state: "uploading" }>): string {
  switch (r.state) {
    case "matched":
      return "The consent recording was uploaded and attached to this lead.";
    case "duplicate":
      return "This recording was already received earlier (same file).";
    case "not_matched":
      return "The recording was uploaded but could not be attached; attach it from the lead page.";
    case "rejected":
      return `The recording was not accepted: ${UPLOAD_REASON[r.reason] ?? r.reason} You can upload it again from Consent recordings.`;
    case "error":
      return `${r.message} The lead itself was created; upload the recording again from Consent recordings.`;
  }
}

interface Created {
  lead_ref: string;
  external_lead_id: string;
  status: string;
  duplicate: boolean;
  possible_duplicate: boolean;
}

/** Plain-English text for the API's validation codes (the code itself is shown too). */
const MESSAGES: Record<string, string> = {
  required: "Required",
  invalid_type: "Required",
  too_small: "Required, or too short",
  too_big: "Too long",
  invalid_format: "Not in a valid format",
  invalid_string: "Not in a valid format",
  invalid_phone: "Not a valid phone number",
  in_future: "Can't be in the future",
  recording_without_consent: "A recording reference needs verbal consent",
  unknown_field: "Not a field the API accepts",
  unknown_source: "Unknown source",
};
const messageOf = (e: FieldError) => MESSAGES[e.code] ?? e.code.replace(/_/g, " ");

const pad = (n: number) => String(n).padStart(2, "0");
/** Value for <input type="datetime-local"> in the browser's time zone. */
const localNow = () => {
  const d = new Date();
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
};
/** datetime-local value -> ISO 8601 with offset, as the API expects. */
const toIso = (v: string) => (v ? new Date(v).toISOString() : "");
const newReference = () => {
  const d = new Date();
  const rand = Math.random().toString(36).slice(2, 8).toUpperCase();
  return `PORTAL-${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${rand}`;
};

const EMPTY = {
  source: "",
  external_lead_id: "",
  transferred_at: "",
  first_name: "",
  last_name: "",
  phone: "",
  email: "",
  line1: "",
  line2: "",
  city: "",
  state: "",
  postcode: "",
  country: "",
  agent_id: "",
  agent_name: "",
  agent_email: "",
  campaign: "",
  product_interest: "",
  energy_plan: "",
  verbal_consent: false,
  captured_at: "",
  recording_ref: "",
  notes: "",
};
type FormState = typeof EMPTY;

/** Builds the API lead body; empty optional fields are left out, required ones always sent. */
function toLead(f: FormState) {
  const opt = (v: string) => (v.trim() ? v.trim() : undefined);
  const address = [f.line1, f.line2, f.city, f.state, f.postcode, f.country].some((v) => v.trim())
    ? {
        line1: f.line1,
        line2: opt(f.line2),
        city: opt(f.city),
        state: opt(f.state),
        postcode: opt(f.postcode),
        country: opt(f.country),
      }
    : undefined;
  return {
    schema_version: "1",
    external_lead_id: f.external_lead_id,
    transferred_at: toIso(f.transferred_at),
    customer: {
      first_name: f.first_name,
      last_name: f.last_name,
      phone: f.phone,
      email: opt(f.email),
      address,
    },
    agent: { external_id: f.agent_id, name: opt(f.agent_name), email: opt(f.agent_email) },
    campaign: opt(f.campaign),
    product_interest: opt(f.product_interest),
    energy_plan: opt(f.energy_plan),
    consent: {
      verbal_consent: f.verbal_consent,
      captured_at: f.captured_at ? toIso(f.captured_at) : undefined,
      recording_ref: opt(f.recording_ref),
    },
    notes: opt(f.notes),
  };
}

export default function NewLeadPage() {
  const me = useMe();
  const router = useRouter();
  const provider = isProvider(me);
  const options = useLoad(() => api.get<Options>("/options"), []);
  const [form, setForm] = useState<FormState>(() => ({
    ...EMPTY,
    source: me.platform ?? "",
    external_lead_id: newReference(),
    transferred_at: localNow(),
  }));
  // One key per form fill: a double click or a retry returns the first answer, never a 2nd lead.
  const [idemKey, setIdemKey] = useState(() => crypto.randomUUID());
  const [errors, setErrors] = useState<FieldError[]>([]);
  const [failure, setFailure] = useState<unknown>(null);
  const [created, setCreated] = useState<Created | null>(null);
  // Optional consent recording, uploaded and attached right after the lead is created.
  const [recording, setRecording] = useState<File | null>(null);
  const [recordingError, setRecordingError] = useState<string | null>(null);
  const [recordingResult, setRecordingResult] = useState<Exclude<
    UploadResult,
    { state: "uploading" }
  > | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const canUpload = can(me, "recordings.upload") && hasFeature(me, "recording_upload");

  const set = <K extends keyof FormState>(k: K, v: FormState[K]) => {
    setForm((f) => ({ ...f, [k]: v }));
    setIdemKey(crypto.randomUUID());
  };
  const agents = useMemo(
    () => (options.data?.agents ?? []).filter((a) => !form.source || a.platform === form.source),
    [options.data, form.source],
  );
  const sources = (options.data?.sources ?? []).filter((s) => s.status === "active");

  if (!can(me, "leads.create") || !hasFeature(me, "lead_form")) {
    return (
      <>
        <PageHeader title="New lead" back={{ href: "/leads", label: "Leads" }} />
        <Notice tone="warning">Your account can't create leads.</Notice>
      </>
    );
  }

  /** Errors for a field (API path), e.g. "customer.phone"; prefix match for nested objects. */
  const errs = (...paths: string[]) =>
    errors.filter((e) => paths.some((p) => e.path === p || e.path.startsWith(`${p}.`)));
  const shown = new Set<string>();
  const field = (
    label: string,
    path: string,
    input: React.ReactNode,
    opts: { hint?: string; required?: boolean; className?: string } = {},
  ) => {
    const list = errs(path);
    list.forEach((e) => shown.add(e.path + e.code));
    return (
      <label className={cx("block", opts.className)}>
        <span className="mb-1.5 block text-sm font-medium text-slate-700">
          {label}
          {opts.required && <span className="text-red-600"> *</span>}
        </span>
        {input}
        {list.length > 0 ? (
          <span className="mt-1 block text-xs text-red-600" role="alert">
            {list.map((e) => `${messageOf(e)} (${e.code})`).join(" · ")}
          </span>
        ) : (
          opts.hint && <span className="mt-1 block text-xs text-slate-500">{opts.hint}</span>
        )}
      </label>
    );
  };
  const text = (k: keyof FormState, props: React.InputHTMLAttributes<HTMLInputElement> = {}) => (
    <Input value={form[k] as string} onChange={(e) => set(k, e.target.value as never)} {...props} />
  );

  function chooseRecording(file: File | null) {
    setRecordingError(null);
    if (file && !RECORDING_EXT.test(file.name)) {
      setRecordingError(UPLOAD_REASON["invalid_file_name_or_type"] ?? "Not an audio file.");
      file = null;
    } else if (file && file.size > MAX_MB * 1024 * 1024) {
      setRecordingError(UPLOAD_REASON["file_too_large"] ?? "File too large.");
      file = null;
    } else if (file && file.size === 0) {
      setRecordingError(UPLOAD_REASON["empty_file"] ?? "The file is empty.");
      file = null;
    }
    setRecording(file);
    if (!file && fileInput.current) fileInput.current.value = "";
  }

  async function submit() {
    setErrors([]);
    setFailure(null);
    setRecordingResult(null);
    try {
      const res = await api.post<Created>("/leads", {
        ...(provider ? {} : { source: form.source }),
        lead: toLead(form),
        idempotency_key: idemKey,
      });
      // Attach the recording to the lead just created (or the existing one, for a repeat).
      if (recording && form.verbal_consent && canUpload) {
        const ext = recording.name.slice(recording.name.lastIndexOf(".")).toLowerCase();
        setRecordingResult(
          await uploadRecordingFile(recording, {
            ...(provider ? {} : { platform: form.source }),
            leadRef: res.lead_ref,
            fileName: `${res.lead_ref}${ext}`,
          }),
        );
      }
      setCreated(res);
    } catch (e) {
      if (e instanceof ApiError && e.status === 422 && e.errors.length) {
        setErrors(e.errors);
        window.scrollTo({ top: 0, behavior: "smooth" });
      } else setFailure(e);
    }
  }

  if (created) {
    return (
      <>
        <PageHeader title="New lead" back={{ href: "/leads", label: "Leads" }} />
        <Notice tone="success">
          {created.duplicate ? (
            <>
              This lead was already received (reference {created.external_lead_id}), so nothing new
              was created or sent again.
            </>
          ) : (
            <>
              Lead received as {created.lead_ref}. It is queued for delivery, just like a lead sent
              over the API.
              {created.possible_duplicate &&
                " We have seen this phone or email recently, so it is flagged as a possible duplicate."}
            </>
          )}
        </Notice>
        {recordingResult && (
          <Notice
            tone={
              recordingResult.state === "matched" || recordingResult.state === "duplicate"
                ? "success"
                : "warning"
            }
          >
            {recordingMessage(recordingResult)}
          </Notice>
        )}
        <div className="flex flex-wrap gap-2">
          <Link href={`/leads/${created.lead_ref}`}>
            <Button>View lead</Button>
          </Link>
          <Button
            variant="secondary"
            onClick={() => {
              setCreated(null);
              setRecording(null);
              setRecordingResult(null);
              setForm({
                ...EMPTY,
                source: form.source,
                agent_id: form.agent_id,
                agent_name: form.agent_name,
                agent_email: form.agent_email,
                campaign: form.campaign,
                external_lead_id: newReference(),
                transferred_at: localNow(),
              });
              setIdemKey(crypto.randomUUID());
            }}
          >
            Enter another lead
          </Button>
          <Button variant="ghost" onClick={() => router.push("/leads?origin=portal")}>
            Leads entered in the portal
          </Button>
        </div>
      </>
    );
  }

  const otherErrors = () => errors.filter((e) => !shown.has(e.path + e.code));

  const body = (
    <div className="space-y-6">
      <Card title="Lead" description="Fields marked * are required, as in the API.">
        <div className="grid gap-4 md:grid-cols-2">
          {!provider &&
            field(
              "Source",
              "source",
              <Select
                value={form.source}
                onChange={(e) => set("source", e.target.value)}
                disabled={!options.data}
              >
                <option value="">{options.data ? "Choose a source" : "Loading sources…"}</option>
                {sources.map((s) => (
                  <option key={s.code} value={s.code}>
                    {s.name} ({s.code})
                  </option>
                ))}
              </Select>,
              { required: true, hint: "The lead is recorded against this source." },
            )}
          {field("Your reference", "external_lead_id", text("external_lead_id"), {
            required: true,
            hint: "Your own unique id for this lead. Letters, digits and . _ : / -",
          })}
          {field(
            "Transferred at",
            "transferred_at",
            text("transferred_at", { type: "datetime-local" }),
            { required: true, hint: "When the customer was transferred. Not in the future." },
          )}
        </div>
      </Card>

      <Card title="Customer">
        <div className="grid gap-4 md:grid-cols-2">
          {field("First name", "customer.first_name", text("first_name"), { required: true })}
          {field("Last name", "customer.last_name", text("last_name"), { required: true })}
          {field("Phone", "customer.phone", text("phone", { type: "tel" }), {
            required: true,
            hint: "Any common format. National numbers are read as Australian unless the country says otherwise.",
          })}
          {field("Email", "customer.email", text("email", { type: "email" }), {
            hint: "Recommended.",
          })}
          {field("Address line 1", "customer.address.line1", text("line1"), {
            hint: "Required if you enter any part of the address.",
          })}
          {field("Address line 2", "customer.address.line2", text("line2"))}
          {field("City", "customer.address.city", text("city"))}
          {field("State", "customer.address.state", text("state"))}
          {field("Postcode", "customer.address.postcode", text("postcode"))}
          {field("Country", "customer.address.country", text("country", { maxLength: 2 }), {
            hint: "Two-letter code, e.g. AU.",
          })}
          {/* address-level errors such as a missing line1 when other parts are given */}
          {errs("customer.address")
            .filter((e) => e.path === "customer.address")
            .map((e) => (
              <p key={e.code} className="text-xs text-red-600 md:col-span-2">
                Address: {messageOf(e)} ({e.code})
              </p>
            ))}
        </div>
      </Card>

      <Card title="Agent and campaign">
        <div className="grid gap-4 md:grid-cols-2">
          {field(
            "Agent id",
            "agent.external_id",
            <>
              <Input
                value={form.agent_id}
                onChange={(e) => {
                  const v = e.target.value;
                  const known = agents.find((a) => a.external_agent_id === v);
                  setForm((f) => ({
                    ...f,
                    agent_id: v,
                    agent_name: known?.name && !f.agent_name ? known.name : f.agent_name,
                  }));
                  setIdemKey(crypto.randomUUID());
                }}
                list="known-agents"
              />
              <datalist id="known-agents">
                {agents.map((a) => (
                  <option key={a.id} value={a.external_agent_id}>
                    {a.name ?? ""}
                  </option>
                ))}
              </datalist>
            </>,
            { required: true, hint: "Your id for the agent who handled the call." },
          )}
          {field("Agent name", "agent.name", text("agent_name"))}
          {field("Agent email", "agent.email", text("agent_email", { type: "email" }))}
          {field("Campaign", "campaign", text("campaign"))}
          {field("Product interest", "product_interest", text("product_interest"))}
          {field("Energy plan", "energy_plan", text("energy_plan"))}
        </div>
      </Card>

      <Card title="Consent">
        <div className="grid gap-4 md:grid-cols-2">
          <label className="flex items-center gap-2 text-sm font-medium text-slate-700 md:col-span-2">
            <input
              type="checkbox"
              className="h-4 w-4 rounded border-slate-300"
              checked={form.verbal_consent}
              onChange={(e) => {
                set("verbal_consent", e.target.checked);
                if (!e.target.checked) chooseRecording(null);
              }}
            />
            Verbal consent was captured on the call
          </label>
          {field(
            "Consent captured at",
            "consent.captured_at",
            text("captured_at", { type: "datetime-local" }),
          )}
          {field("Recording reference", "consent.recording_ref", text("recording_ref"), {
            hint: "Identifies the consent recording file. Only with verbal consent.",
          })}
          {canUpload && form.verbal_consent && (
            <div className="md:col-span-2">
              <span className="mb-1.5 block text-sm font-medium text-slate-700">
                Consent recording (optional)
              </span>
              <div className="flex flex-wrap items-center gap-3">
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => fileInput.current?.click()}
                >
                  {recording ? "Choose another file" : "Choose recording"}
                </Button>
                {recording && (
                  <span className="text-sm text-slate-700">
                    {recording.name} · {Math.max(1, Math.round(recording.size / 1024))} KB{" "}
                    <button
                      type="button"
                      className="ml-1 text-xs font-medium text-slate-500 hover:text-slate-800 hover:underline"
                      onClick={() => chooseRecording(null)}
                    >
                      Remove
                    </button>
                  </span>
                )}
                <input
                  ref={fileInput}
                  type="file"
                  accept={RECORDING_ACCEPT}
                  className="hidden"
                  onChange={(e) => chooseRecording(e.target.files?.[0] ?? null)}
                />
              </div>
              {recordingError ? (
                <span className="mt-1 block text-xs text-red-600" role="alert">
                  {recordingError}
                </span>
              ) : (
                <span className="mt-1 block text-xs text-slate-500">
                  If you have the call recording now, add it here. It is uploaded and attached to
                  this lead when you create it, with the same checks as an SFTP upload. mp3, wav,
                  m4a or ogg, up to {MAX_MB} MB. You can also send it later.
                </span>
              )}
            </div>
          )}
        </div>
      </Card>

      <Card title="Notes">
        {field(
          "Notes",
          "notes",
          <Textarea
            rows={4}
            className="font-sans text-sm"
            value={form.notes}
            maxLength={2000}
            onChange={(e) => set("notes", e.target.value)}
          />,
          { hint: "Up to 2,000 characters." },
        )}
      </Card>
    </div>
  );

  const rest = otherErrors();
  return (
    <>
      <PageHeader
        title="New lead"
        back={{ href: "/leads", label: "Leads" }}
        description={
          provider
            ? `Enter a lead for ${me.platform}. It is checked and delivered exactly like a lead sent over the API.`
            : "Enter a lead for a source. It is checked and delivered exactly like a lead sent over the API."
        }
      />
      {errors.length > 0 && (
        <Notice tone="warning">
          Please fix the highlighted fields ({errors.length} problem{errors.length === 1 ? "" : "s"}
          ).
          {rest.length > 0 && (
            <ul className="mt-1 list-disc pl-5">
              {rest.map((e) => (
                <li key={e.path + e.code}>
                  {e.path}: {messageOf(e)} ({e.code})
                </li>
              ))}
            </ul>
          )}
        </Notice>
      )}
      <ErrorBanner error={failure} />
      <form
        onSubmit={(e) => {
          e.preventDefault();
        }}
        noValidate
      >
        {body}
        <div className="mt-6 flex justify-end gap-2">
          <Link href="/leads">
            <Button type="button" variant="ghost">
              Cancel
            </Button>
          </Link>
          <Button type="button" onClick={submit}>
            Create lead
          </Button>
        </div>
      </form>
    </>
  );
}
