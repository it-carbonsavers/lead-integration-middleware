"use client";

import Link from "next/link";
import { Suspense, useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Download, Trophy, X } from "lucide-react";
import { api, type Me } from "@/lib/api";
import { can, hasFeature, isProvider, useMe } from "@/lib/me";
import type { Options } from "@/lib/types";
import {
  BarList,
  Card,
  ChartSkeleton,
  EmptyState,
  ErrorBanner,
  Input,
  Notice,
  PageHeader,
  Pagination,
  Segmented,
  Select,
  StatCard,
  StatCardsSkeleton,
  Table,
  TableSkeleton,
  Td,
  Th,
  fmtDate,
  useLoad,
} from "@/components/ui";

interface Funnel {
  received: number;
  tracked: number;
  called: number;
  contacted: number;
  interested: number;
  proposal_sent: number;
  sold: number;
  installed: number;
  lost: number;
  avg_days_to_sale: number | null;
  avg_days_to_install: number | null;
  sold_with_value: number;
  sale_value: number;
  quoted_value: number;
  open_quote_value: number;
  contact_rate_pct: number | null;
  conversion_rate_pct: number | null;
  proposal_to_sale_pct: number | null;
  install_rate_pct: number | null;
  value_per_lead: number | null;
  value_coverage_pct: number | null;
}
interface Summary {
  range: { timezone: string };
  totals: Funnel;
  by_outcome: Record<string, number>;
  lost_reasons: { reason: string; n: number }[];
  disqualification_reasons: { reason: string; n: number }[];
  campaigns: string[];
  sub_methods: string[];
  by_product: ProductRow[];
  /** Deals sold and installed in the dates picked, by the product of the deal. */
  sales_by_product: { product: string; sold: number; installed: number; sale_value: number }[];
  lead_types: { new: number; retargeting: number };
  sync: { enabled: boolean; last_run_at: string | null; deals_unreadable: string | null };
}
interface ProductRow extends Funnel {
  product: string;
  /** The other products these leads also picked, and how many. */
  also_picked: { product: string; n: number }[];
}
interface ProviderRow extends Funnel {
  platform: string;
  platform_name: string;
  drilldown: string;
}

const OUTCOME_LABEL: Record<string, string> = {
  sold: "Sold",
  lost: "Proposal rejected / lost",
  disqualified: "Disqualified",
  proposal_sent: "Proposal sent",
  interested: "Interested (deal created)",
  contacted: "Contacted",
  attempting: "Calling, not reached yet",
  new: "Not called yet",
  missing: "Removed from HubSpot",
  not_tracked: "No outcome yet",
};

const p = (v: number | null) => (v === null ? "—" : `${v}%`);
const money = (v: number | null) =>
  v === null
    ? "—"
    : v.toLocaleString("en-AU", { style: "currency", currency: "AUD", maximumFractionDigits: 0 });
const iso = (d: Date) => d.toISOString().slice(0, 10);
const days = (n: number) => `avg ${n} ${n === 1 ? "day" : "days"}`;

function View() {
  const me = useMe();
  const shown = shownFor(me);
  // Provider users see their own source only: no source filter and no comparison.
  const provider = isProvider(me);
  const params = useSearchParams();
  const router = useRouter();
  const preset = params.get("period") ?? "90";
  const from = params.get("from") ?? iso(new Date(Date.now() - (Number(preset) - 1) * 86_400_000));
  const to = params.get("to") ?? iso(new Date());
  const platform = params.get("platform") ?? "";
  const campaign = params.get("campaign") ?? "";
  const product = params.get("product") ?? "";
  const subMethod = params.get("sub_method") ?? "";
  const leadType = params.get("lead_type") ?? "new";
  const sort = params.get("sort") ?? "conversion";
  const qs = new URLSearchParams({
    from,
    to,
    ...(platform ? { platform } : {}),
    ...(campaign ? { campaign } : {}),
    ...(product ? { product } : {}),
    ...(subMethod ? { sub_method: subMethod } : {}),
    lead_type: leadType,
  }).toString();

  const options = useLoad(
    () => (provider ? Promise.resolve(null) : api.get<Options>("/options")),
    [provider],
  );
  const summary = useLoad(() => api.get<Summary>(`/performance/summary?${qs}`), [qs]);
  const providers = useLoad(
    () =>
      provider
        ? Promise.resolve({ items: [] as ProviderRow[] })
        : api.get<{ items: ProviderRow[] }>(`/performance/providers?${qs}`),
    [qs, provider],
  );
  const set = (changes: Record<string, string | null>) => {
    const sp = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(changes)) {
      if (v) sp.set(k, v);
      else sp.delete(k);
    }
    router.push(`/performance?${sp.toString()}`, { scroll: false });
  };

  // Drill-down: which leads to list under the summary (d_* params, kept separate from the
  // page filters so the numbers above do not change when a list is opened).
  const drill = {
    step: params.get("d_step") ?? "",
    outcome: params.get("d_outcome") ?? "",
    lost: params.get("d_lost"),
    dq: params.get("d_dq"),
    source: params.get("d_source") ?? "",
  };
  const drillOpen = !!(
    drill.step ||
    drill.outcome ||
    drill.lost !== null ||
    drill.dq !== null ||
    drill.source
  );
  const drillHref = (d: Record<string, string>) => {
    const sp = new URLSearchParams(params.toString());
    for (const k of ["d_step", "d_outcome", "d_lost", "d_dq", "d_source", "d_page"]) sp.delete(k);
    for (const [k, v] of Object.entries(d)) sp.set(`d_${k}`, v);
    return `/performance?${sp.toString()}`;
  };
  const sourceName = (code: string) =>
    providers.data?.items.find((x) => x.platform === code)?.platform_name ?? code;
  const drillTitle = [
    drill.step && STEP_LABEL[drill.step],
    drill.outcome && `Now: ${OUTCOME_LABEL[drill.outcome] ?? drill.outcome}`,
    drill.lost !== null && `Lost: ${drill.lost}`,
    drill.dq !== null && `Disqualified: ${drill.dq}`,
    drill.source && sourceName(drill.source),
  ]
    .filter(Boolean)
    .join(" · ");

  const t = summary.data?.totals;
  const sync = summary.data?.sync;
  const sorted = [...(providers.data?.items ?? [])].sort((a, b) =>
    sort === "value"
      ? (b.value_per_lead ?? -1) - (a.value_per_lead ?? -1)
      : sort === "volume"
        ? b.received - a.received
        : (b.conversion_rate_pct ?? -1) - (a.conversion_rate_pct ?? -1),
  );
  const step = (n: number) =>
    t && t.received ? `${Math.round((n / t.received) * 100)}% of leads` : undefined;
  const ofSold = (n: number) =>
    t && t.sold ? `${Math.round((n / t.sold) * 100)}% of sold` : undefined;

  return (
    <>
      <PageHeader
        title="Performance"
        description={
          provider
            ? `What happened to the leads you sent: calls, interest, proposals${shown.sale ? ", sales and sale values" : " and sales"}, by the date each lead was received.`
            : "What happened to delivered leads in HubSpot: calls, interest, proposals and sales, by the date each lead was received."
        }
        actions={
          can(me, "leads.export") && shown.export && t && t.received > 0 ? (
            <a
              href={`/admin-api/performance/export.csv?${qs}`}
              className="inline-flex items-center gap-2 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 shadow-sm hover:bg-slate-50"
            >
              <Download className="h-4 w-4" /> Export CSV
            </a>
          ) : null
        }
      />

      <div className="mb-6 flex flex-wrap items-center gap-3">
        <Segmented
          value={params.get("from") ? "custom" : preset}
          onChange={(v) =>
            v === "custom"
              ? set({ from, to, period: null })
              : set({ period: v, from: null, to: null })
          }
          options={[
            { value: "30", label: "30 days" },
            { value: "90", label: "90 days" },
            { value: "180", label: "180 days" },
            { value: "custom", label: "Custom" },
          ]}
        />
        {params.get("from") && (
          <>
            <Input
              className="w-40"
              type="date"
              value={from}
              onChange={(e) => set({ from: e.target.value })}
              aria-label="From"
            />
            <Input
              className="w-40"
              type="date"
              value={to}
              onChange={(e) => set({ to: e.target.value })}
              aria-label="To"
            />
          </>
        )}
        {!provider && (
          <Select
            className="w-52"
            value={platform}
            onChange={(e) => set({ platform: e.target.value || null })}
            aria-label="Source"
            disabled={!options.data}
          >
            <option value="">{options.data ? "All sources" : "Loading sources…"}</option>
            {options.data?.sources.map((s) => (
              <option key={s.code} value={s.code}>
                {s.name}
              </option>
            ))}
          </Select>
        )}
        {!provider && (
          <Select
            className="w-56"
            value={subMethod}
            onChange={(e) => set({ sub_method: e.target.value || null })}
            aria-label="Lead Source Sub-Method"
          >
            <option value="">All sub-methods</option>
            {[...new Set([...(summary.data?.sub_methods ?? []), subMethod])]
              .filter(Boolean)
              .map((x) => (
                <option key={x} value={x}>
                  {x}
                </option>
              ))}
          </Select>
        )}
        <Select
          className="w-80 max-w-full"
          value={campaign}
          onChange={(e) => set({ campaign: e.target.value || null })}
          aria-label="Campaign"
        >
          <option value="">All campaigns</option>
          {summary.data?.campaigns.map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </Select>
        <Select
          className="w-44"
          value={product}
          onChange={(e) => set({ product: e.target.value || null })}
          aria-label="Product"
        >
          <option value="">All products</option>
          {[...new Set([...(summary.data?.by_product.map((r) => r.product) ?? []), product])]
            .filter(Boolean)
            .map((x) => (
              <option key={x} value={x}>
                {x}
              </option>
            ))}
        </Select>
        <Segmented
          value={leadType}
          onChange={(v) => set({ lead_type: v === "new" ? null : v })}
          options={[
            {
              value: "new",
              label: `New leads${summary.data ? ` (${summary.data.lead_types.new.toLocaleString()})` : ""}`,
            },
            {
              value: "retargeting",
              label: `Retargeting${summary.data ? ` (${summary.data.lead_types.retargeting.toLocaleString()})` : ""}`,
            },
            { value: "all", label: "All" },
          ]}
        />
      </div>

      {sync && !sync.enabled && (
        <Notice tone="info">
          {provider
            ? "Outcomes are not available yet, so the figures below stay empty."
            : "Outcomes are not being read from HubSpot: the outcome sync is switched off in this environment (OUTCOME_SYNC_ENABLED on the worker), so the figures below stay empty."}
        </Notice>
      )}
      {sync?.deals_unreadable && (
        <Notice tone="warning">
          HubSpot did not allow deals to be read ({sync.deals_unreadable}). Lead stages and calls
          are shown; proposals, sales and values are missing until the HubSpot key can read deals.
        </Notice>
      )}
      <ErrorBanner error={summary.error ?? providers.error} />

      <div className="mb-8 grid grid-cols-2 gap-4 lg:grid-cols-3 2xl:grid-cols-6">
        {!t ? (
          summary.error ? null : (
            <StatCardsSkeleton />
          )
        ) : (
          <>
            <StatCard
              label="Leads delivered"
              value={t.received.toLocaleString()}
              hint={`${t.tracked.toLocaleString()} with an outcome from HubSpot`}
              loading={summary.refreshing}
            />
            <StatCard
              label="Contacted"
              value={p(t.contact_rate_pct)}
              hint={`${t.contacted.toLocaleString()} leads reached`}
              tone="sky"
              loading={summary.refreshing}
            />
            <StatCard
              label="Sold"
              value={t.sold.toLocaleString()}
              hint={`${p(t.conversion_rate_pct)} of leads · ${p(t.proposal_to_sale_pct)} of proposals${t.avg_days_to_sale !== null ? ` · ${days(t.avg_days_to_sale)} from lead` : ""}`}
              tone="emerald"
              loading={summary.refreshing}
            />
            <StatCard
              label="Installed"
              value={t.installed.toLocaleString()}
              hint={`${p(t.install_rate_pct)} of sales · ${(t.sold - t.installed).toLocaleString()} awaiting install${t.avg_days_to_install !== null ? ` · ${days(t.avg_days_to_install)} from sale` : ""}`}
              tone="emerald"
              loading={summary.refreshing}
            />
            {shown.quoted && (
              <StatCard
                label="Quoted value"
                value={money(t.quoted_value)}
                hint={`${money(t.open_quote_value)} still open · ${t.proposal_sent.toLocaleString()} proposals`}
                loading={summary.refreshing}
              />
            )}
            {shown.sale && (
              <StatCard
                label="Sale value"
                value={money(t.sale_value)}
                hint={`${money(t.value_per_lead)} per lead · value on ${p(t.value_coverage_pct)} of sales`}
                loading={summary.refreshing}
              />
            )}
          </>
        )}
      </div>

      <div className="mb-8 grid gap-6 lg:grid-cols-3">
        <Card
          className="lg:col-span-2"
          title="Funnel"
          description="Each step counts every lead that reached it or went further"
          loading={summary.refreshing}
        >
          {!t ? (
            summary.error ? null : (
              <ChartSkeleton rows={6} />
            )
          ) : (
            <BarList
              items={[
                { label: "Delivered", value: t.received, href: drillHref({ step: "all" }) },
                {
                  label: "Called",
                  value: t.called,
                  sub: step(t.called),
                  href: drillHref({ step: "called" }),
                },
                {
                  label: "Contacted",
                  value: t.contacted,
                  sub: step(t.contacted),
                  href: drillHref({ step: "contacted" }),
                },
                {
                  label: "Interested (deal created)",
                  value: t.interested,
                  sub: step(t.interested),
                  href: drillHref({ step: "interested" }),
                },
                {
                  label: "Proposal sent",
                  value: t.proposal_sent,
                  sub: step(t.proposal_sent),
                  href: drillHref({ step: "proposal_sent" }),
                },
                {
                  label: "Sold",
                  value: t.sold,
                  sub: step(t.sold),
                  href: drillHref({ step: "sold" }),
                },
                {
                  label: "Installed",
                  value: t.installed,
                  sub: ofSold(t.installed),
                  href: drillHref({ step: "installed" }),
                  indent: true,
                  tone: "teal",
                },
                {
                  label: "Awaiting install",
                  value: t.sold - t.installed,
                  sub: ofSold(t.sold - t.installed),
                  href: drillHref({ step: "awaiting_install" }),
                  indent: true,
                  tone: "amber",
                },
              ]}
            />
          )}
        </Card>
        <Card title="Where leads are now" loading={summary.refreshing}>
          {!summary.data ? (
            summary.error ? null : (
              <ChartSkeleton rows={6} />
            )
          ) : (
            <BarList
              items={Object.entries(summary.data.by_outcome)
                .filter(([, n]) => n > 0)
                .map(([k, n]) => ({
                  label: OUTCOME_LABEL[k] ?? k,
                  value: n,
                  href: drillHref({ outcome: k }),
                }))}
            />
          )}
          {summary.data && Object.values(summary.data.by_outcome).every((n) => n === 0) && (
            <p className="text-sm text-slate-500">No delivered leads in this period.</p>
          )}
        </Card>
      </div>

      {!provider && (
        <Card
          className="mb-8"
          title="Compare sources"
          padded={false}
          loading={providers.loading && !!providers.data}
          actions={
            <Segmented
              value={sort}
              onChange={(v) => set({ sort: v === "conversion" ? null : v })}
              options={[
                { value: "conversion", label: "Conversion" },
                { value: "value", label: "Value per lead" },
                { value: "volume", label: "Volume" },
              ]}
            />
          }
        >
          {!providers.data ? (
            providers.error ? null : (
              <TableSkeleton cols={11} rows={4} />
            )
          ) : sorted.length === 0 ? (
            <EmptyState icon={Trophy} title="No delivered leads in this period" />
          ) : (
            <Table
              head={
                <tr>
                  <Th>Source</Th>
                  <Th className="text-right">Delivered</Th>
                  <Th className="text-right">Contacted</Th>
                  <Th className="text-right">Interested</Th>
                  <Th className="text-right">Proposals</Th>
                  <Th className="text-right">Sold</Th>
                  <Th className="text-right">Installed</Th>
                  <Th className="text-right">Conversion</Th>
                  <Th className="text-right">Quoted</Th>
                  <Th className="text-right">Sale value</Th>
                  <Th className="text-right">Per lead</Th>
                </tr>
              }
            >
              {sorted.map((r) => (
                <tr key={r.platform} className="hover:bg-slate-50">
                  <Td>
                    <div className="font-medium text-slate-900">{r.platform_name}</div>
                    <div className="text-xs text-slate-500">{r.platform}</div>
                  </Td>
                  <Td className="text-right">
                    <CountLink href={drillHref({ source: r.platform, step: "all" })}>
                      {r.received.toLocaleString()}
                    </CountLink>
                  </Td>
                  <Td className="text-right">
                    <CountLink href={drillHref({ source: r.platform, step: "contacted" })}>
                      {p(r.contact_rate_pct)}
                    </CountLink>
                  </Td>
                  <Td className="text-right">
                    <CountLink href={drillHref({ source: r.platform, step: "interested" })}>
                      {r.interested}
                    </CountLink>
                  </Td>
                  <Td className="text-right">
                    <CountLink href={drillHref({ source: r.platform, step: "proposal_sent" })}>
                      {r.proposal_sent}
                    </CountLink>
                  </Td>
                  <Td className="text-right">
                    <CountLink href={drillHref({ source: r.platform, step: "sold" })}>
                      {r.sold}
                    </CountLink>
                  </Td>
                  <Td className="text-right">
                    <CountLink href={drillHref({ source: r.platform, step: "installed" })}>
                      {r.installed}
                    </CountLink>
                  </Td>
                  <Td className="text-right font-medium tabular-nums">
                    {p(r.conversion_rate_pct)}
                  </Td>
                  <Td className="text-right tabular-nums">{money(r.quoted_value)}</Td>
                  <Td className="text-right tabular-nums">{money(r.sale_value)}</Td>
                  <Td className="text-right tabular-nums">{money(r.value_per_lead)}</Td>
                </tr>
              ))}
            </Table>
          )}
        </Card>
      )}

      <Card
        className="mb-8"
        title="Leads by product"
        description="From Activities Interested on the HubSpot lead. Each lead counts once, under its main product: Full Home Electrification, then Solar, HVAC, Batteries, EV Chargers, Heat Pumps. Also picked shows the other products that came with it."
        padded={false}
        loading={summary.refreshing}
      >
        {!summary.data ? (
          summary.error ? null : (
            <TableSkeleton cols={9} rows={4} />
          )
        ) : summary.data.by_product.length === 0 ? (
          <EmptyState icon={Trophy} title="No delivered leads in this period" />
        ) : (
          <Table
            head={
              <tr>
                <Th>Product</Th>
                <Th className="text-right">Delivered</Th>
                <Th>Also picked</Th>
                <Th className="text-right">Proposals</Th>
                <Th className="text-right">Sold</Th>
                <Th className="text-right">Installed</Th>
                <Th className="text-right">Conversion</Th>
                {shown.quoted && <Th className="text-right">Quoted</Th>}
                {shown.sale && <Th className="text-right">Sale value</Th>}
              </tr>
            }
          >
            {summary.data.by_product.map((r) => (
              <tr key={r.product} className="hover:bg-slate-50">
                <Td>
                  <button
                    onClick={() => set({ product: product === r.product ? null : r.product })}
                    className="font-medium text-slate-900 hover:underline"
                  >
                    {r.product}
                  </button>
                </Td>
                <Td className="text-right tabular-nums">{r.received.toLocaleString()}</Td>
                <Td className="text-xs text-slate-600">
                  {r.also_picked.length === 0
                    ? "—"
                    : r.also_picked.map((a) => (
                        <div key={a.product} className="whitespace-nowrap">
                          {a.product}{" "}
                          <span className="font-medium tabular-nums text-slate-900">
                            {a.n.toLocaleString()}
                          </span>
                        </div>
                      ))}
                </Td>
                <Td className="text-right tabular-nums">{r.proposal_sent.toLocaleString()}</Td>
                <Td className="text-right tabular-nums">{r.sold.toLocaleString()}</Td>
                <Td className="text-right tabular-nums">{r.installed.toLocaleString()}</Td>
                <Td className="text-right font-medium tabular-nums">{p(r.conversion_rate_pct)}</Td>
                {shown.quoted && (
                  <Td className="text-right tabular-nums">{money(r.quoted_value)}</Td>
                )}
                {shown.sale && <Td className="text-right tabular-nums">{money(r.sale_value)}</Td>}
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <Card
        className="mb-8"
        title="Sales and installs by product"
        description={`Deals sold and installed in these dates, from any lead, including leads that came in earlier. Each deal counts under the product of its HubSpot pipeline: a heat pump deal from an HVAC lead counts as Heat Pumps. A Solar + Battery deal counts under both${shown.sale ? ", with its value under Solar" : ""}.`}
        padded={false}
        loading={summary.refreshing}
      >
        {!summary.data ? (
          summary.error ? null : (
            <TableSkeleton cols={4} rows={4} />
          )
        ) : summary.data.sales_by_product.length === 0 ? (
          <EmptyState icon={Trophy} title="No sales or installs in this period" />
        ) : (
          <Table
            head={
              <tr>
                <Th>Product</Th>
                <Th className="text-right">Sold</Th>
                <Th className="text-right">Installed</Th>
                {shown.sale && <Th className="text-right">Sale value</Th>}
              </tr>
            }
          >
            {summary.data.sales_by_product.map((r) => (
              <tr key={r.product} className="hover:bg-slate-50">
                <Td className="font-medium text-slate-900">{r.product}</Td>
                <Td className="text-right tabular-nums">{r.sold.toLocaleString()}</Td>
                <Td className="text-right tabular-nums">{r.installed.toLocaleString()}</Td>
                {shown.sale && <Td className="text-right tabular-nums">{money(r.sale_value)}</Td>}
              </tr>
            ))}
          </Table>
        )}
      </Card>

      <div className="grid gap-6 lg:grid-cols-2">
        {shown.lost && (
          <Card title="Why proposals were rejected" description="Lost deals by reason">
            {!summary.data ? (
              summary.error ? null : (
                <ChartSkeleton />
              )
            ) : summary.data.lost_reasons.length === 0 ? (
              <p className="text-sm text-slate-500">No lost deals in this period.</p>
            ) : (
              <BarList
                items={summary.data.lost_reasons.map((r) => ({
                  label: r.reason,
                  value: r.n,
                  href: drillHref({ lost: r.reason }),
                }))}
              />
            )}
          </Card>
        )}
        {shown.dq && (
          <Card title="Why leads were disqualified" description="Disqualified leads by reason">
            {!summary.data ? (
              summary.error ? null : (
                <ChartSkeleton />
              )
            ) : summary.data.disqualification_reasons.length === 0 ? (
              <p className="text-sm text-slate-500">No disqualified leads in this period.</p>
            ) : (
              <BarList
                items={summary.data.disqualification_reasons.map((r) => ({
                  label: r.reason,
                  value: r.n,
                  href: drillHref({ dq: r.reason }),
                }))}
              />
            )}
          </Card>
        )}
      </div>

      {drillOpen && (
        <LeadList
          filterQs={qs}
          drill={drill}
          title={drillTitle}
          page={Number(params.get("d_page") ?? "1")}
          onPage={(n) => set({ d_page: n > 1 ? String(n) : null })}
          onClose={() =>
            set({
              d_step: null,
              d_outcome: null,
              d_lost: null,
              d_dq: null,
              d_source: null,
              d_page: null,
            })
          }
        />
      )}

      {summary.data && (
        <p className="mt-4 text-xs text-slate-500">
          Dates use the {summary.data.range.timezone} time zone. A sale is a deal that reached an
          Assessments or Installations pipeline or has a Sale Date in HubSpot (the sale date is that
          date when set), unless the deal was cancelled, lost or did not qualify; it is installed
          once the deal has an Installation Date. Its value is the quote total, or the deal amount
          when there is no quote total. Quoted value is the same figure for every proposal sent,
          sold or not. Retargeting leads have an applied campaign other than Referral in HubSpot and
          are shown apart from new leads. Campaigns are the Applied Campaign/Discount in HubSpot and
          any campaign the lead provider sent with the lead.
          {sync?.last_run_at ? ` Last read from HubSpot ${fmtDate(sync.last_run_at)}.` : ""}
        </p>
      )}
    </>
  );
}

/** Which parts of the page this user sees (a lead source can have some switched off). */
const shownFor = (me: Me) => ({
  sale: hasFeature(me, "sale_values"),
  quoted: hasFeature(me, "quoted_values"),
  lost: hasFeature(me, "lost_reasons"),
  dq: hasFeature(me, "disqualification_reasons"),
  hubspot: hasFeature(me, "hubspot_details"),
  export: hasFeature(me, "performance_export"),
});

const STEP_LABEL: Record<string, string> = {
  all: "All delivered leads",
  called: "Called",
  contacted: "Contacted",
  interested: "Interested (deal created)",
  proposal_sent: "Proposal sent",
  sold: "Sold",
  installed: "Installed",
  awaiting_install: "Sold, awaiting install",
};

function CountLink({ href, children }: { href: string; children: React.ReactNode }) {
  return (
    <Link href={href} scroll={false} className="font-medium tabular-nums hover:underline">
      {children}
    </Link>
  );
}

interface PerfLead {
  lead_ref: string;
  name: string;
  platform: string;
  platform_name: string;
  campaign: string | null;
  received_at: string;
  outcome: string;
  lead_stage: string | null;
  deal_pipeline: string | null;
  deal_stage: string | null;
  proposal_sent_at: string | null;
  lost_reason: string | null;
  disqualification_reason: string | null;
  sold_at: string | null;
  approved_at: string | null;
  installed_at: string | null;
  sale_value: number | null;
  quote_value: number | null;
  products: string[] | null;
  retargeting: boolean;
}

/** The leads behind a number on the page, opened by clicking it. */
function LeadList({
  filterQs,
  drill,
  title,
  page,
  onPage,
  onClose,
}: {
  filterQs: string;
  drill: { step: string; outcome: string; lost: string | null; dq: string | null; source: string };
  title: string;
  page: number;
  onPage: (n: number) => void;
  onClose: () => void;
}) {
  const shown = shownFor(useMe());
  const sp = new URLSearchParams(filterQs);
  if (drill.step && drill.step !== "all") sp.set("step", drill.step);
  if (drill.outcome) sp.set("outcome", drill.outcome);
  if (drill.lost !== null) sp.set("lost_reason", drill.lost);
  if (drill.dq !== null) sp.set("dq_reason", drill.dq);
  if (drill.source) sp.set("platform", drill.source);
  sp.set("page", String(page));
  const apiQs = sp.toString();
  const list = useLoad(
    () =>
      api.get<{ items: PerfLead[]; total: number; page: number; pageSize: number }>(
        `/performance/leads?${apiQs}`,
      ),
    [apiQs],
  );
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
  }, [title]);

  return (
    <div ref={ref} className="mt-8 scroll-mt-6">
      <Card
        title={`Leads: ${title}`}
        description={list.data ? `${list.data.total.toLocaleString()} leads` : undefined}
        padded={false}
        loading={list.loading && !!list.data}
        actions={
          <button
            onClick={onClose}
            className="rounded-md p-1.5 text-slate-500 hover:bg-slate-100"
            aria-label="Close the list"
          >
            <X className="h-4 w-4" />
          </button>
        }
      >
        <ErrorBanner error={list.error} />
        {!list.data ? (
          list.error ? null : (
            <TableSkeleton cols={6} rows={5} />
          )
        ) : list.data.items.length === 0 ? (
          <EmptyState icon={Trophy} title="No leads" />
        ) : (
          <>
            <Table
              head={
                <tr>
                  <Th>Lead</Th>
                  <Th>Source</Th>
                  <Th>Received</Th>
                  <Th>Where it is now</Th>
                  {shown.hubspot && <Th>In HubSpot</Th>}
                  {(shown.lost || shown.dq) && <Th>Reason</Th>}
                  {shown.quoted && <Th className="text-right">Quoted</Th>}
                  {shown.sale && <Th className="text-right">Sale value</Th>}
                </tr>
              }
            >
              {list.data.items.map((l) => (
                <tr key={l.lead_ref} className="hover:bg-slate-50">
                  <Td>
                    <Link
                      href={`/leads/${l.lead_ref}`}
                      className="font-medium text-slate-900 hover:underline"
                    >
                      {l.name || l.lead_ref}
                    </Link>
                    <div className="text-xs text-slate-500">{l.lead_ref}</div>
                  </Td>
                  <Td>
                    <div>{l.platform_name}</div>
                    {l.campaign && <div className="text-xs text-slate-500">{l.campaign}</div>}
                    {!!l.products?.length && (
                      <div className="text-xs text-slate-500">{l.products.join(", ")}</div>
                    )}
                    {l.retargeting && <div className="text-xs text-amber-700">Retargeting</div>}
                  </Td>
                  <Td className="whitespace-nowrap text-slate-600">
                    {fmtDate(l.received_at, false)}
                  </Td>
                  <Td>
                    <div>{OUTCOME_LABEL[l.outcome] ?? l.outcome}</div>
                    {l.proposal_sent_at && (
                      <div className="text-xs text-slate-500">
                        Proposal {fmtDate(l.proposal_sent_at, false)}
                      </div>
                    )}
                    {l.sold_at && (
                      <div className="text-xs text-slate-500">Sold {fmtDate(l.sold_at, false)}</div>
                    )}
                    {l.approved_at && (
                      <div className="text-xs text-slate-500">
                        Approved {fmtDate(l.approved_at, false)}
                      </div>
                    )}
                    {l.installed_at ? (
                      <div className="text-xs text-teal-700">
                        Installed {fmtDate(l.installed_at, false)}
                      </div>
                    ) : (
                      l.outcome === "sold" && (
                        <div className="text-xs text-amber-700">Awaiting install</div>
                      )
                    )}
                  </Td>
                  {shown.hubspot && (
                    <Td>
                      <div>{l.deal_stage ?? l.lead_stage ?? "—"}</div>
                      {l.deal_pipeline && (
                        <div className="text-xs text-slate-500">{l.deal_pipeline}</div>
                      )}
                    </Td>
                  )}
                  {(shown.lost || shown.dq) && (
                    <Td className="text-slate-600">
                      {l.lost_reason ?? l.disqualification_reason ?? "—"}
                    </Td>
                  )}
                  {shown.quoted && (
                    <Td className="text-right tabular-nums">{money(l.quote_value)}</Td>
                  )}
                  {shown.sale && <Td className="text-right tabular-nums">{money(l.sale_value)}</Td>}
                </tr>
              ))}
            </Table>
            <Pagination
              page={list.data.page}
              pageSize={list.data.pageSize}
              total={list.data.total}
              onPage={onPage}
              loading={list.loading}
            />
          </>
        )}
      </Card>
    </div>
  );
}

export default function PerformancePage() {
  return (
    <Suspense>
      <View />
    </Suspense>
  );
}
