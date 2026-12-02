"use client";

import { useState } from "react";
import { CheckCircle2, Mail, XCircle } from "lucide-react";
import { api } from "@/lib/api";
import { ROLE_LABEL } from "@/lib/me";
import {
  Button,
  Card,
  CardSkeleton,
  ErrorBanner,
  Notice,
  Skeleton,
  timeAgo,
  useLoad,
} from "@/components/ui";

interface EventRule {
  key: string;
  label: string;
  description: string;
  group: string;
  enabled: boolean;
  in_app: boolean;
  email: boolean;
  roles: string[];
}
interface Settings {
  email: { configured: boolean; from: string | null; admin_url: string | null };
  roles: string[];
  events: EventRule[];
  last_sent: {
    event: string;
    created_at: string;
    recipients: number;
    emailed: number;
    email_error: string | null;
  } | null;
}

function Check({
  label,
  checked,
  disabled,
  onChange,
}: {
  label: string;
  checked: boolean;
  disabled?: boolean;
  onChange: (v: boolean) => void;
}) {
  return (
    <label className="inline-flex items-center gap-2 text-sm text-slate-700">
      <input
        type="checkbox"
        className="h-4 w-4 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
        checked={checked}
        disabled={disabled}
        onChange={(e) => onChange(e.target.checked)}
      />
      {label}
    </label>
  );
}

function RuleRow({
  rule,
  roles,
  onSaved,
  onError,
}: {
  rule: EventRule;
  roles: string[];
  onSaved: () => void;
  onError: (e: unknown) => void;
}) {
  const [draft, setDraft] = useState(rule);
  const dirty =
    draft.enabled !== rule.enabled ||
    draft.in_app !== rule.in_app ||
    draft.email !== rule.email ||
    [...draft.roles].sort().join() !== [...rule.roles].sort().join();
  const set = (patch: Partial<EventRule>) => setDraft((d) => ({ ...d, ...patch }));

  return (
    <div className="space-y-3 px-5 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="text-sm font-medium text-slate-900">{rule.label}</div>
          <div className="mt-0.5 text-xs text-slate-500">{rule.description}</div>
        </div>
        <Check label="On" checked={draft.enabled} onChange={(v) => set({ enabled: v })} />
      </div>
      <div className={draft.enabled ? "space-y-3" : "pointer-events-none space-y-3 opacity-50"}>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <span className="w-20 text-xs font-medium uppercase tracking-wide text-slate-400">
            Send by
          </span>
          <Check label="In-app" checked={draft.in_app} onChange={(v) => set({ in_app: v })} />
          <Check label="Email" checked={draft.email} onChange={(v) => set({ email: v })} />
        </div>
        <div className="flex flex-wrap gap-x-6 gap-y-2">
          <span className="w-20 text-xs font-medium uppercase tracking-wide text-slate-400">
            Send to
          </span>
          {roles.map((r) => (
            <Check
              key={r}
              label={ROLE_LABEL[r] ?? r}
              checked={draft.roles.includes(r)}
              onChange={(v) =>
                set({ roles: v ? [...draft.roles, r] : draft.roles.filter((x) => x !== r) })
              }
            />
          ))}
        </div>
      </div>
      {dirty && (
        <div className="flex items-center gap-2">
          <Button
            size="sm"
            onClick={async () => {
              try {
                await api.put(`/notification-settings/${rule.key}`, {
                  enabled: draft.enabled,
                  in_app: draft.in_app,
                  email: draft.email,
                  roles: draft.roles,
                });
                onSaved();
              } catch (e) {
                onError(e);
              }
            }}
          >
            Save
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setDraft(rule)}>
            Cancel
          </Button>
          {draft.enabled && draft.roles.length === 0 && (
            <span className="text-xs text-amber-700">No one will receive this.</span>
          )}
        </div>
      )}
    </div>
  );
}

export default function NotificationSettingsPage() {
  const { data, error, refreshing, reload } = useLoad(
    () => api.get<Settings>("/notification-settings"),
    [],
  );
  const [actionError, setActionError] = useState<unknown>(null);
  const [test, setTest] = useState<{ ok: boolean; text: string } | null>(null);

  if (error && !data) return <ErrorBanner error={error} onRetry={reload} />;
  if (!data)
    return (
      <div className="space-y-6">
        <CardSkeleton>
          <Skeleton className="h-4 w-64" />
        </CardSkeleton>
        <CardSkeleton>
          <Skeleton className="h-24 w-full" />
        </CardSkeleton>
      </div>
    );

  const groups = [...new Set(data.events.map((e) => e.group))];
  const e = data.email;

  return (
    <div className="space-y-6">
      <ErrorBanner error={actionError ?? error} onRetry={reload} />
      <Card
        title="Email"
        description="Notifications are emailed from the mailbox set up in the hosting settings."
        loading={refreshing}
        actions={
          e.configured && (
            <Button
              size="sm"
              variant="secondary"
              icon={Mail}
              onClick={async () => {
                setTest(null);
                try {
                  const r = await api.post<{ ok: boolean; to?: string; error?: string }>(
                    "/notification-settings/test-email",
                  );
                  setTest(
                    r.ok
                      ? { ok: true, text: `Test email sent to ${r.to}.` }
                      : { ok: false, text: `The test email could not be sent: ${r.error}` },
                  );
                } catch (err) {
                  setActionError(err);
                }
              }}
            >
              Send test email
            </Button>
          )
        }
      >
        <div className="flex items-center gap-3">
          {e.configured ? (
            <CheckCircle2 className="h-5 w-5 text-emerald-600" />
          ) : (
            <XCircle className="h-5 w-5 text-slate-400" />
          )}
          <div className="text-sm">
            {e.configured ? (
              <>
                <span className="font-medium text-slate-900">Email is set up</span>
                <span className="text-slate-500"> · sent from {e.from}</span>
              </>
            ) : (
              <>
                <span className="font-medium text-slate-900">Email is not set up yet</span>
                <span className="text-slate-500">
                  {" "}
                  · notifications show in the app (the bell) only until a mailbox is connected.
                </span>
              </>
            )}
          </div>
        </div>
        {test && (
          <div className="mt-4">
            <Notice tone={test.ok ? "success" : "warning"}>{test.text}</Notice>
          </div>
        )}
        {data.last_sent && (
          <p className="mt-4 text-xs text-slate-500">
            Last notification {timeAgo(data.last_sent.created_at)}: {data.last_sent.recipients}{" "}
            recipient(s), {data.last_sent.emailed} emailed
            {data.last_sent.email_error ? ` · email problem: ${data.last_sent.email_error}` : ""}.
          </p>
        )}
      </Card>

      {groups.map((g) => (
        <Card
          key={g}
          title={g}
          description="Choose whether each notification is sent, how, and to which roles. Each person can also turn emails off in My account."
          padded={false}
        >
          <div className="divide-y divide-slate-100">
            {data.events
              .filter((ev) => ev.group === g)
              .map((ev) => (
                <RuleRow
                  key={`${ev.key}:${ev.enabled}:${ev.in_app}:${ev.email}:${ev.roles.join()}`}
                  rule={ev}
                  roles={data.roles}
                  onSaved={() => {
                    setActionError(null);
                    reload();
                  }}
                  onError={setActionError}
                />
              ))}
          </div>
        </Card>
      ))}
    </div>
  );
}
