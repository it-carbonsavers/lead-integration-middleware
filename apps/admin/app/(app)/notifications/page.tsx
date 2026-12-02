"use client";

import Link from "next/link";
import { useState } from "react";
import { BellOff, CheckCheck, Settings } from "lucide-react";
import { api } from "@/lib/api";
import { can, useMe } from "@/lib/me";
import {
  NOTIFICATION_GROUPS,
  NOTIFICATIONS_CHANGED,
  NotificationIcon,
  type NotificationItem,
  type NotificationPage,
} from "@/lib/notifications";
import {
  Button,
  Card,
  EmptyState,
  ErrorBanner,
  fmtDate,
  PageHeader,
  Pagination,
  Segmented,
  Select,
  Skeleton,
  cx,
  timeAgo,
  useLoad,
} from "@/components/ui";

const PAGE_SIZE = 25;

function Row({ n, onRead }: { n: NotificationItem; onRead: (id: string) => void }) {
  return (
    <li className={cx("flex gap-4 px-5 py-4", !n.read_at && "bg-emerald-50/30")}>
      <NotificationIcon event={n.event} />
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-1">
          <div
            className={cx(
              "min-w-0 text-sm",
              n.read_at ? "text-slate-800" : "font-semibold text-slate-900",
            )}
          >
            {!n.read_at && (
              <span className="mr-2 inline-block h-2 w-2 rounded-full bg-emerald-600 align-middle" />
            )}
            {n.title}
          </div>
          <span className="shrink-0 text-xs text-slate-400" title={fmtDate(n.created_at)}>
            {timeAgo(n.created_at)}
          </span>
        </div>
        <p className="mt-1 whitespace-pre-line text-sm leading-relaxed text-slate-600">{n.body}</p>
        <div className="mt-2 flex gap-4 text-xs font-medium">
          {n.link && (
            <Link
              href={n.link}
              onClick={() => !n.read_at && onRead(n.id)}
              className="text-emerald-700 hover:underline"
            >
              Open
            </Link>
          )}
          {!n.read_at && (
            <button onClick={() => onRead(n.id)} className="text-slate-500 hover:text-slate-800">
              Mark as read
            </button>
          )}
        </div>
      </div>
    </li>
  );
}

export default function NotificationsPage() {
  const me = useMe();
  const [show, setShow] = useState<"all" | "unread">("all");
  const [group, setGroup] = useState("");
  const [page, setPage] = useState(1);
  const [actionError, setActionError] = useState<unknown>(null);

  const { data, error, refreshing, reload } = useLoad(() => {
    const q = new URLSearchParams({
      limit: String(PAGE_SIZE),
      offset: String((page - 1) * PAGE_SIZE),
    });
    if (show === "unread") q.set("unread", "true");
    if (group) q.set("group", group);
    return api.get<NotificationPage>(`/notifications?${q}`);
  }, [show, group, page]);

  async function markRead(ids?: string[]) {
    setActionError(null);
    try {
      await api.post("/notifications/read", ids ? { ids } : {});
      window.dispatchEvent(new Event(NOTIFICATIONS_CHANGED));
      reload();
    } catch (e) {
      setActionError(e);
    }
  }

  return (
    <>
      <PageHeader
        title="Notifications"
        description="Everything the system has told you about, newest first."
        actions={
          can(me, "platforms.manage") && (
            <Link
              href="/settings/notifications"
              className="inline-flex items-center gap-1.5 text-sm font-medium text-slate-600 hover:text-slate-900"
            >
              <Settings className="h-4 w-4" /> Notification settings
            </Link>
          )
        }
      />
      <ErrorBanner error={actionError ?? error} onRetry={reload} />
      <Card
        padded={false}
        loading={refreshing}
        title={
          <div className="flex flex-wrap items-center gap-3">
            <Segmented
              value={show}
              options={[
                { value: "all", label: "All" },
                { value: "unread", label: data ? `Unread (${data.unread})` : "Unread" },
              ]}
              onChange={(v) => {
                setShow(v);
                setPage(1);
              }}
            />
            <Select
              value={group}
              onChange={(e) => {
                setGroup(e.target.value);
                setPage(1);
              }}
              className="w-56"
              aria-label="Type"
            >
              <option value="">All types</option>
              {NOTIFICATION_GROUPS.map((g) => (
                <option key={g} value={g}>
                  {g}
                </option>
              ))}
            </Select>
          </div>
        }
        actions={
          data && data.unread > 0 ? (
            <Button size="sm" variant="secondary" icon={CheckCheck} onClick={() => markRead()}>
              Mark all as read
            </Button>
          ) : undefined
        }
      >
        {!data ? (
          <div className="divide-y divide-slate-100">
            {Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="flex gap-4 px-5 py-4">
                <Skeleton className="h-9 w-9 rounded-full" />
                <div className="flex-1 space-y-2">
                  <Skeleton className="h-4 w-2/3" />
                  <Skeleton className="h-3 w-full" />
                </div>
              </div>
            ))}
          </div>
        ) : data.items.length === 0 ? (
          <EmptyState
            icon={BellOff}
            title={show === "unread" ? "You're all caught up" : "No notifications"}
            text={
              group || show === "unread"
                ? "Nothing matches these filters."
                : "Notifications appear here when something needs your attention."
            }
          />
        ) : (
          <>
            <ul className="divide-y divide-slate-100">
              {data.items.map((n) => (
                <Row key={n.id} n={n} onRead={(id) => markRead([id])} />
              ))}
            </ul>
            <div className="border-t border-slate-100 px-5 py-3">
              <Pagination
                page={page}
                pageSize={PAGE_SIZE}
                total={data.total}
                onPage={setPage}
                loading={refreshing}
              />
            </div>
          </>
        )}
      </Card>
    </>
  );
}
