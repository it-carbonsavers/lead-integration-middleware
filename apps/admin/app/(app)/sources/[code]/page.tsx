"use client";

import Link from "next/link";
import { Suspense, useState } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { KeyRound, Plus, UserPlus, Users } from "lucide-react";
import { api, ApiError } from "@/lib/api";
import { can, useMe } from "@/lib/me";
import { RecordingHealth, type FeatureInfo, type Source } from "@/components/sources";
import { SourceRecordings } from "@/components/source-recordings";
import { ProviderApiDetails } from "@/components/api-details";
import {
  Button,
  Card,
  CardSkeleton,
  CopyValue,
  EmptyState,
  ErrorBanner,
  Field,
  fmtDate,
  Input,
  KeyValue,
  Modal,
  Notice,
  PageHeader,
  pct,
  Select,
  Skeleton,
  StatCard,
  StatCardsSkeleton,
  StatusPill,
  Table,
  TableSkeleton,
  Tabs,
  Td,
  Textarea,
  Th,
  timeAgo,
  useLoad,
} from "@/components/ui";

interface Key {
  id: string;
  key_prefix: string;
  label: string | null;
  created_at: string;
  last_used_at: string | null;
  expires_at: string | null;
  revoked_at: string | null;
}
interface PortalUser {
  id: string;
  email: string;
  name: string | null;
  status: string;
  last_login_at: string | null;
  locked_until: string | null;
}
interface Agent {
  id: string;
  external_agent_id: string;
  name: string | null;
  lead_count: number;
  last_seen_at: string;
}

function OverviewTab({ s }: { s: Source }) {
  const agents = useLoad(() => api.get<{ items: Agent[] }>(`/agents?platform=${s.code}`), [s.code]);
  return (
    <div className="space-y-6">
      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCard
          label="Leads (30 days)"
          value={s.leads_30d.toLocaleString()}
          href={`/leads?platform=${s.code}`}
        />
        <StatCard
          label="Delivered"
          value={pct(s.delivered_30d, s.leads_30d)}
          hint="of leads in 30 days"
        />
        <StatCard
          label="Last lead"
          value={<span className="text-xl">{timeAgo(s.last_lead_at)}</span>}
        />
        <StatCard label="All-time leads" value={s.lead_count.toLocaleString()} />
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <Card title="Integration status">
          <KeyValue
            items={[
              { label: "Status", value: <StatusPill status={s.status} /> },
              {
                label: "API access",
                value: s.active_keys
                  ? `${s.active_keys} active key(s), used ${timeAgo(s.last_api_use_at)}`
                  : "No active key",
              },
              { label: "Consent recordings", value: <RecordingHealth s={s} /> },
              {
                label: "Partner portal",
                value: s.portal_users ? `${s.portal_users} login(s)` : "No logins",
              },
            ]}
          />
        </Card>
        <Card
          title="Agents"
          description="Agents are added automatically when leads arrive."
          padded={false}
        >
          {!agents.data || (agents.loading && !agents.data.items.length) ? (
            agents.error && !agents.data ? (
              <ErrorBanner error={agents.error} onRetry={agents.reload} />
            ) : (
              <TableSkeleton cols={3} rows={4} />
            )
          ) : agents.data.items.length ? (
            <Table
              loading={agents.loading}
              head={
                <tr>
                  <Th>Agent</Th>
                  <Th className="text-right">Leads</Th>
                  <Th className="text-right">Last seen</Th>
                </tr>
              }
            >
              {agents.data.items.slice(0, 8).map((a) => (
                <tr key={a.id}>
                  <Td>
                    <Link
                      className="font-medium text-slate-900 hover:underline"
                      href={`/leads?platform=${s.code}&agent=${a.id}`}
                    >
                      {a.name ?? a.external_agent_id}
                    </Link>
                    <div className="text-xs text-slate-500">{a.external_agent_id}</div>
                  </Td>
                  <Td className="text-right tabular-nums">{a.lead_count}</Td>
                  <Td className="text-right text-slate-500">{timeAgo(a.last_seen_at)}</Td>
                </tr>
              ))}
            </Table>
          ) : (
            <EmptyState icon={Users} title="No agents yet" />
          )}
        </Card>
      </div>
    </div>
  );
}

/**
 * An IPv4/IPv6 address with an optional /prefix, the same rule the API applies (it checks again).
 * Lets the form name the bad line instead of showing the API's generic validation message.
 */
function isCidr(value: string) {
  const [addr = "", bits, extra] = value.split("/");
  if (extra !== undefined || (bits !== undefined && !/^\d{1,3}$/.test(bits))) return false;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(addr);
  if (v4) return v4.slice(1).every((o) => Number(o) <= 255) && Number(bits ?? 32) <= 32;
  const v6 = /^[0-9a-fA-F:.]+$/.test(addr) && addr.includes(":");
  return v6 && Number(bits ?? 128) <= 128;
}

function ApiTab({
  s,
  onChanged,
  standardLimit,
}: {
  s: Source;
  onChanged: () => Promise<void>;
  /** The limit a source gets when none is set for it (RATE_LIMIT_PLATFORM_DEFAULT_PER_MIN). */
  standardLimit: number | undefined;
}) {
  const keys = useLoad(() => api.get<{ items: Key[] }>(`/platforms/${s.code}/keys`), [s.code]);
  const [issuing, setIssuing] = useState(false);
  const [newKey, setNewKey] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [rate, setRate] = useState(s.rate_limit_per_min?.toString() ?? "");
  const [cidrs, setCidrs] = useState(s.allowed_cidrs.join("\n"));
  const [cidrError, setCidrError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  return (
    <div className="space-y-6">
      <ErrorBanner error={error} />
      {newKey && (
        <Notice tone="warning" onClose={() => setNewKey(null)}>
          <div className="font-medium">New API key (shown once)</div>
          <div className="mt-2">
            <CopyValue value={newKey} />
          </div>
          <div className="mt-1 text-xs">
            Send it to the provider over a secure channel. We only keep a fingerprint of it.
          </div>
        </Notice>
      )}
      <Card
        title="API keys"
        description="The provider sends this key with every lead. Issue a new key and revoke the old one to rotate."
        padded={false}
        actions={
          <Button size="sm" icon={Plus} onClick={() => setIssuing(true)}>
            Issue key
          </Button>
        }
      >
        {!keys.data || (keys.loading && !keys.data.items.length) ? (
          keys.error && !keys.data ? (
            <ErrorBanner error={keys.error} onRetry={keys.reload} />
          ) : (
            <TableSkeleton cols={5} rows={2} />
          )
        ) : keys.data.items.length ? (
          <Table
            loading={keys.loading}
            head={
              <tr>
                <Th>Key</Th>
                <Th>Created</Th>
                <Th>Last used</Th>
                <Th>Status</Th>
                <Th />
              </tr>
            }
          >
            {keys.data.items.map((k) => {
              const state = k.revoked_at
                ? "revoked"
                : k.expires_at && new Date(k.expires_at) < new Date()
                  ? "expired"
                  : "active";
              return (
                <tr key={k.id}>
                  <Td>
                    <div className="font-mono text-xs">{k.key_prefix}…</div>
                    <div className="text-xs text-slate-500">{k.label ?? "No label"}</div>
                  </Td>
                  <Td className="text-slate-500">{fmtDate(k.created_at, false)}</Td>
                  <Td className="text-slate-500">{timeAgo(k.last_used_at)}</Td>
                  <Td>
                    <StatusPill
                      label={
                        state === "active"
                          ? k.expires_at
                            ? `Active until ${fmtDate(k.expires_at, false)}`
                            : "Active"
                          : state === "expired"
                            ? "Expired"
                            : "Revoked"
                      }
                      tone={state === "active" ? "green" : "gray"}
                    />
                  </Td>
                  <Td className="text-right">
                    {state === "active" && (
                      <Button
                        size="sm"
                        variant="danger"
                        onClick={async () => {
                          if (
                            !confirm(
                              `Revoke key ${k.key_prefix}…? Requests using it will be refused immediately.`,
                            )
                          )
                            return;
                          try {
                            await api.del(`/platforms/${s.code}/keys/${k.key_prefix}`);
                            // keep the button busy until the list shows the key as revoked
                            await Promise.all([keys.reload(), onChanged()]);
                          } catch (e) {
                            setError(e);
                          }
                        }}
                      >
                        Revoke
                      </Button>
                    )}
                  </Td>
                </tr>
              );
            })}
          </Table>
        ) : (
          <EmptyState
            icon={KeyRound}
            title="No API keys yet"
            text="Issue a key so this source can start sending leads."
          />
        )}
      </Card>

      <ProviderApiDetails />

      <Card title="Access rules">
        {saved && (
          <Notice tone="success" onClose={() => setSaved(false)}>
            Access rules saved.
          </Notice>
        )}
        <div className="grid gap-4 md:grid-cols-2">
          <Field
            label="Request limit per minute"
            hint={
              standardLimit
                ? `Leave empty to use the standard limit (${standardLimit} per minute).`
                : "Leave empty to use the standard limit."
            }
          >
            <Input
              type="number"
              min={1}
              value={rate}
              onChange={(e) => setRate(e.target.value)}
              placeholder={standardLimit ? `Standard (${standardLimit} per minute)` : "Standard"}
            />
          </Field>
          <Field
            label="Allowed IP addresses"
            hint={
              cidrError ? (
                <span className="text-red-600">{cidrError}</span>
              ) : (
                "One per line (e.g. 203.0.113.10 or 203.0.113.0/24). Empty = any address."
              )
            }
          >
            <Textarea
              rows={3}
              value={cidrs}
              aria-invalid={cidrError ? true : undefined}
              onChange={(e) => {
                setCidrs(e.target.value);
                setCidrError(null);
              }}
            />
          </Field>
        </div>
        <div className="mt-4 flex justify-end">
          <Button
            onClick={async () => {
              setError(null);
              const list = cidrs.split(/[\s,]+/).filter(Boolean);
              const bad = list.find((c) => !isCidr(c));
              if (bad) {
                setCidrError(
                  `"${bad}" is not an IP address or range. Use one per line, e.g. 203.0.113.10 or 203.0.113.0/24.`,
                );
                return;
              }
              try {
                await api.patch(`/platforms/${s.code}`, {
                  rate_limit_per_min: rate ? Number(rate) : null,
                  allowed_cidrs: list,
                });
                await onChanged();
                setSaved(true);
              } catch (e) {
                setError(e);
              }
            }}
          >
            Save access rules
          </Button>
        </div>
      </Card>
      {issuing && (
        <IssueKey
          code={s.code}
          onClose={() => setIssuing(false)}
          onIssued={async (token) => {
            await Promise.all([keys.reload(), onChanged()]);
            setIssuing(false);
            setNewKey(token);
          }}
        />
      )}
    </div>
  );
}

function IssueKey({
  code,
  onClose,
  onIssued,
}: {
  code: string;
  onClose: () => void;
  onIssued: (token: string) => Promise<void>;
}) {
  const [label, setLabel] = useState("");
  const [days, setDays] = useState("365");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  return (
    <Modal title="Issue an API key" onClose={onClose} busy={busy}>
      <ErrorBanner error={error} />
      <div className="space-y-4">
        <Field label="Label" hint="Helps you tell keys apart, e.g. 'production 2026'.">
          <Input value={label} onChange={(e) => setLabel(e.target.value)} />
        </Field>
        <Field label="Valid for">
          <Select value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="90">90 days</option>
            <option value="180">6 months</option>
            <option value="365">1 year</option>
          </Select>
        </Field>
        <div className="flex justify-end gap-2">
          <Button variant="ghost" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button
            loading={busy}
            onClick={async () => {
              setBusy(true);
              setError(null);
              try {
                const r = await api.post<{ token: string }>(`/platforms/${code}/keys`, {
                  label: label || undefined,
                  expires_in_days: Number(days),
                });
                await onIssued(r.token);
              } catch (e) {
                setError(e);
                setBusy(false);
              }
            }}
          >
            Issue key
          </Button>
        </div>
      </div>
    </Modal>
  );
}

function LoginsTab({ code, onChanged }: { code: string; onChanged: () => Promise<void> }) {
  const users = useLoad(() => api.get<{ items: PortalUser[] }>(`/platforms/${code}/users`), [code]);
  const [adding, setAdding] = useState(false);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [secret, setSecret] = useState<{ email: string; password: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const act = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      // keeps the "Partner logins" count on the tab up to date; the button stays busy until done
      await Promise.all([users.reload(), onChanged()]);
    } catch (e) {
      setError(e);
    }
  };
  return (
    <div className="space-y-6">
      <ErrorBanner error={error} />
      {secret && (
        <Notice tone="warning" onClose={() => setSecret(null)}>
          <div className="font-medium">Temporary password for {secret.email} (shown once)</div>
          <div className="mt-2">
            <CopyValue value={secret.password} />
          </div>
          <div className="mt-1 text-xs">They can change it under My account after signing in.</div>
        </Notice>
      )}
      <Card
        title="Partner portal logins"
        description="People at this provider who can sign in to see only their own leads, delivery status and consent recordings."
        padded={false}
        actions={
          <Button size="sm" icon={UserPlus} onClick={() => setAdding(true)}>
            Add login
          </Button>
        }
      >
        {!users.data || (users.loading && !users.data.items.length) ? (
          users.error && !users.data ? (
            <ErrorBanner error={users.error} onRetry={users.reload} />
          ) : (
            <TableSkeleton cols={4} rows={2} />
          )
        ) : users.data.items.length ? (
          <Table
            loading={users.loading}
            head={
              <tr>
                <Th>Person</Th>
                <Th>Status</Th>
                <Th>Last sign-in</Th>
                <Th />
              </tr>
            }
          >
            {users.data.items.map((u) => {
              const locked = u.locked_until && new Date(u.locked_until) > new Date();
              return (
                <tr key={u.id}>
                  <Td>
                    <div className="font-medium text-slate-900">{u.name}</div>
                    <div className="text-xs text-slate-500">{u.email}</div>
                  </Td>
                  <Td>
                    {locked ? (
                      <StatusPill label="Locked" tone="red" />
                    ) : (
                      <StatusPill status={u.status} />
                    )}
                  </Td>
                  <Td className="text-slate-500">{timeAgo(u.last_login_at)}</Td>
                  <Td className="text-right">
                    <div className="flex justify-end gap-1">
                      {locked && (
                        <Button
                          size="sm"
                          variant="secondary"
                          onClick={() =>
                            act(() =>
                              api.patch(`/platforms/${code}/users/${u.id}`, { unlock: true }),
                            )
                          }
                        >
                          Unlock
                        </Button>
                      )}
                      <Button
                        size="sm"
                        variant="secondary"
                        onClick={() =>
                          act(async () => {
                            if (!confirm(`Reset the password for ${u.email}?`)) return;
                            const r = await api.post<{ temporary_password: string }>(
                              `/platforms/${code}/users/${u.id}/reset-password`,
                            );
                            setSecret({ email: u.email, password: r.temporary_password });
                          })
                        }
                      >
                        Reset password
                      </Button>
                      <Button
                        size="sm"
                        variant={u.status === "active" ? "danger" : "secondary"}
                        onClick={() =>
                          act(() =>
                            api.patch(`/platforms/${code}/users/${u.id}`, {
                              status: u.status === "active" ? "disabled" : "active",
                            }),
                          )
                        }
                      >
                        {u.status === "active" ? "Disable" : "Enable"}
                      </Button>
                    </div>
                  </Td>
                </tr>
              );
            })}
          </Table>
        ) : (
          <EmptyState
            icon={Users}
            title="No portal logins"
            text="Add a login so the provider can check their own leads."
          />
        )}
      </Card>
      {adding && (
        <Modal title="Add a partner login" onClose={() => setAdding(false)} busy={saving}>
          <form
            className="space-y-4"
            onSubmit={(e) => {
              e.preventDefault();
              if (saving) return;
              setSaving(true);
              void act(async () => {
                const r = await api.post<{ email: string; temporary_password: string }>(
                  `/platforms/${code}/users`,
                  { email, name },
                );
                setSecret({ email: r.email, password: r.temporary_password });
                setAdding(false);
                setEmail("");
                setName("");
              }).finally(() => setSaving(false));
            }}
          >
            <Field label="Name">
              <Input required value={name} onChange={(e) => setName(e.target.value)} />
            </Field>
            <Field label="Email">
              <Input
                type="email"
                required
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
            </Field>
            <div className="flex justify-end gap-2">
              <Button
                type="button"
                variant="ghost"
                onClick={() => setAdding(false)}
                disabled={saving}
              >
                Cancel
              </Button>
              <Button type="submit" loading={saving}>
                Add login
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}

/** Existing HubSpot leads for this source, matched by HubSpot's "Lead Company" field. */
function HubSpotImportCard({ s, onChanged }: { s: Source; onChanged: () => Promise<void> }) {
  const [company, setCompany] = useState(s.hubspot_lead_company ?? "");
  const [error, setError] = useState<unknown>(null);
  const [saving, setSaving] = useState(false);
  const save = async (value: string | null) => {
    setSaving(true);
    setError(null);
    try {
      await api.patch(`/platforms/${s.code}`, { hubspot_lead_company: value });
      await onChanged();
    } catch (e) {
      setError(e);
    } finally {
      setSaving(false);
    }
  };
  return (
    <Card
      title="Existing leads in HubSpot"
      description="Report on leads this provider sent before the integration. They are read from HubSpot (nothing there is changed), with their contact details kept in step with HubSpot."
    >
      <ErrorBanner error={error} />
      <div className="flex flex-wrap items-end gap-3">
        <div className="min-w-[260px] flex-1">
          <Field
            label="HubSpot Lead Company"
            hint="Exactly as it appears in the Lead Company column in HubSpot. Leave empty to import nothing."
          >
            <Input value={company} onChange={(e) => setCompany(e.target.value)} maxLength={200} />
          </Field>
        </div>
        <Button
          disabled={saving || company.trim() === (s.hubspot_lead_company ?? "")}
          onClick={() => save(company.trim() || null)}
        >
          Save
        </Button>
      </div>
      <p className="mt-3 text-sm text-slate-600">
        {s.hubspot_lead_company
          ? `${s.imported_count.toLocaleString()} HubSpot leads imported so far. New ones are picked up every 15 minutes while the outcome sync is on.`
          : "Not importing from HubSpot."}
      </p>
    </Card>
  );
}

/**
 * What this source's partner portal users see. Each switch saves straight away and applies on
 * their next page load; staff always see everything.
 */
function FeaturesTab({
  s,
  features,
  onChanged,
}: {
  s: Source;
  features: FeatureInfo[];
  onChanged: () => Promise<void>;
}) {
  const me = useMe();
  const editable = can(me, "platforms.manage");
  const [state, setState] = useState<Record<string, boolean>>(s.features);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const toggle = async (key: string) => {
    const on = !(state[key] ?? true);
    setSaving(key);
    setError(null);
    setState((x) => ({ ...x, [key]: on }));
    try {
      await api.patch(`/platforms/${s.code}`, { features: { [key]: on } });
      await onChanged();
    } catch (e) {
      setState((x) => ({ ...x, [key]: !on }));
      setError(e);
    } finally {
      setSaving(null);
    }
  };
  const groups = [...new Set(features.map((f) => f.group))];
  const off = features.filter((f) => state[f.key] === false).length;
  return (
    <>
      <Notice tone="info">
        These switches decide what {s.display_name}&apos;s partner portal logins can see and do. A
        switched-off feature is hidden from their pages, exports and the API. Staff always see
        everything. Other sources are not affected.{" "}
        {off === 0 ? "Everything is on." : `${off} switched off.`}
      </Notice>
      <ErrorBanner error={error} />
      <div className="mt-4 grid gap-6">
        {groups.map((g) => (
          <Card key={g} title={g} padded={false}>
            <ul className="divide-y divide-slate-100">
              {features
                .filter((f) => f.group === g)
                .map((f) => {
                  const on = state[f.key] ?? true;
                  return (
                    <li key={f.key} className="flex items-center justify-between gap-6 px-5 py-4">
                      <div>
                        <div className="font-medium text-slate-900">{f.label}</div>
                        <div className="text-sm text-slate-500">{f.description}</div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        aria-checked={on}
                        aria-label={f.label}
                        disabled={!editable || saving !== null}
                        onClick={() => toggle(f.key)}
                        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-60 ${on ? "bg-emerald-600" : "bg-slate-300"}`}
                      >
                        <span
                          className={`inline-block h-5 w-5 rounded-full bg-white shadow transition-transform ${on ? "translate-x-5" : "translate-x-0.5"}`}
                        />
                      </button>
                    </li>
                  );
                })}
            </ul>
          </Card>
        ))}
      </div>
    </>
  );
}

function SettingsTab({ s, onChanged }: { s: Source; onChanged: () => Promise<void> }) {
  const me = useMe();
  const dests = useLoad(
    () =>
      can(me, "destinations.manage")
        ? api.get<{ items: { id: string; name: string; type: string; is_default: boolean }[] }>(
            "/destinations",
          )
        : Promise.resolve({ items: [] }),
    [],
  );
  const [dest, setDest] = useState(s.destination_id ?? "");
  const [error, setError] = useState<unknown>(null);
  const [saved, setSaved] = useState(false);
  return (
    <div className="space-y-6">
      <ErrorBanner error={error} />
      {saved && (
        <Notice tone="success" onClose={() => setSaved(false)}>
          Saved.
        </Notice>
      )}
      {can(me, "destinations.manage") && (
        <Card
          title="Where leads are delivered"
          description="Normally every source uses the standard destination."
        >
          <div className="flex flex-wrap items-end gap-3">
            <div className="min-w-[260px] flex-1">
              <Field label="Destination">
                <Select
                  value={dest}
                  onChange={(e) => setDest(e.target.value)}
                  disabled={!dests.data}
                >
                  <option value="">
                    {dests.data ? "Standard destination" : "Loading destinations…"}
                  </option>
                  {dests.data?.items.map((d) => (
                    <option key={d.id} value={d.id}>
                      {d.name}
                    </option>
                  ))}
                </Select>
              </Field>
            </div>
            <Button
              disabled={!dests.data}
              onClick={async () => {
                try {
                  await api.patch(`/platforms/${s.code}`, { destination_id: dest || null });
                  await onChanged();
                  setSaved(true);
                } catch (e) {
                  setError(e);
                }
              }}
            >
              Save
            </Button>
          </div>
        </Card>
      )}
      {can(me, "destinations.manage") && <HubSpotImportCard s={s} onChanged={onChanged} />}
      <Card title={s.status === "active" ? "Suspend this source" : "Re-activate this source"}>
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="max-w-xl text-sm text-slate-600">
            {s.status === "active"
              ? "A suspended source cannot send leads (requests are refused) and its SFTP account stops working. Data already received is kept."
              : "The source can send leads again with its existing API keys."}
          </p>
          <Button
            variant={s.status === "active" ? "danger" : "primary"}
            onClick={async () => {
              if (s.status === "active" && !confirm(`Suspend ${s.display_name}?`)) return;
              try {
                await api.patch(`/platforms/${s.code}`, {
                  status: s.status === "active" ? "suspended" : "active",
                });
                await onChanged();
              } catch (e) {
                setError(e);
              }
            }}
          >
            {s.status === "active" ? "Suspend source" : "Activate source"}
          </Button>
        </div>
      </Card>
      {s.status === "suspended" && <DeleteSourceCard s={s} onError={setError} />}
    </div>
  );
}

/** Only a source that never sent anything can be deleted; the API refuses otherwise. */
function DeleteSourceCard({ s, onError }: { s: Source; onError: (e: unknown) => void }) {
  const router = useRouter();
  const [refused, setRefused] = useState<string | null>(null);
  return (
    <Card title="Delete this source">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="max-w-xl text-sm text-slate-600">
          For a test or mistaken source that never sent leads or recordings. Its API keys and portal
          logins are deleted too. This cannot be undone. A source with data stays suspended instead.
        </p>
        <Button
          variant="danger"
          onClick={async () => {
            if (
              !confirm(
                `Delete ${s.display_name} (${s.code})? Its API keys and portal logins are deleted too. This cannot be undone.`,
              )
            )
              return;
            setRefused(null);
            try {
              await api.del(`/platforms/${s.code}`);
              router.replace("/sources");
            } catch (e) {
              // A refusal (the source has data) is explained here; anything else goes to the banner.
              if (e instanceof ApiError && e.status === 409 && e.detail) setRefused(e.detail);
              else onError(e);
            }
          }}
        >
          Delete source
        </Button>
      </div>
      {refused && <p className="mt-3 text-sm text-red-700">{refused}</p>}
    </Card>
  );
}

function View() {
  const { code } = useParams<{ code: string }>();
  const params = useSearchParams();
  const tab = params.get("tab") ?? "overview";
  const { data, error, loading, reload } = useLoad(
    () =>
      api.get<{ items: Source[]; default_rate_limit: number; feature_list: FeatureInfo[] }>(
        "/platforms",
      ),
    [],
  );
  const s = data?.items.find((x) => x.code === code);
  if (error) return <ErrorBanner error={error} onRetry={reload} />;
  if (loading && !data) return <SourcePageSkeleton />;
  if (!s)
    return (
      <EmptyState
        title="Source not found"
        action={<Link href="/sources">Back to lead sources</Link>}
      />
    );
  const href = (t: string) => `/sources/${code}${t === "overview" ? "" : `?tab=${t}`}`;
  return (
    <>
      <PageHeader
        back={{ href: "/sources", label: "Lead Sources" }}
        title={
          <span className="flex flex-wrap items-center gap-3">
            {s.display_name} <StatusPill status={s.status} />
          </span>
        }
        description={`Code ${s.code}`}
      />
      <Tabs
        active={tab}
        tabs={[
          { key: "overview", label: "Overview", href: href("overview") },
          { key: "api", label: "API access", href: href("api") },
          { key: "recordings", label: "Consent recordings", href: href("recordings") },
          { key: "logins", label: "Partner logins", href: href("logins"), count: s.portal_users },
          { key: "features", label: "Features", href: href("features") },
          { key: "settings", label: "Settings", href: href("settings") },
        ]}
      />
      {tab === "overview" && <OverviewTab s={s} />}
      {tab === "api" && (
        <ApiTab s={s} onChanged={reload} standardLimit={data?.default_rate_limit} />
      )}
      {tab === "recordings" && <SourceRecordings code={s.code} />}
      {tab === "logins" && <LoginsTab code={s.code} onChanged={reload} />}
      {tab === "features" && (
        <FeaturesTab s={s} features={data?.feature_list ?? []} onChanged={reload} />
      )}
      {tab === "settings" && <SettingsTab s={s} onChanged={reload} />}
    </>
  );
}

/** First load of a source: header, tabs and the overview's cards, at their real size. */
function SourcePageSkeleton() {
  return (
    <div role="status" aria-label="Loading">
      <Skeleton className="mb-2 h-4 w-28" />
      <Skeleton className="mb-2 h-8 w-64" />
      <Skeleton className="mb-6 h-4 w-24" />
      <div className="mb-6 flex gap-6 border-b border-slate-200 pb-3">
        {Array.from({ length: 5 }, (_, i) => (
          <Skeleton key={i} className="h-4 w-20" />
        ))}
      </div>
      <div className="mb-6 grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <StatCardsSkeleton />
      </div>
      <div className="grid gap-6 lg:grid-cols-2">
        <CardSkeleton />
        <CardSkeleton>
          <TableSkeleton cols={3} rows={3} />
        </CardSkeleton>
      </div>
    </div>
  );
}

export default function SourcePage() {
  return (
    <Suspense>
      <View />
    </Suspense>
  );
}
