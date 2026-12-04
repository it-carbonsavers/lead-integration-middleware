"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell, CheckCheck } from "lucide-react";
import { api } from "@/lib/api";
import {
  NOTIFICATIONS_CHANGED,
  NotificationIcon,
  type NotificationPage,
} from "@/lib/notifications";
import { cx, timeAgo } from "@/components/ui";

const POLL_MS = 60_000;
const PANEL_SIZE = 20;

/** The bell: unread count, and a panel of the latest notifications (unread or all). */
export function NotificationBell({ align = "left" }: { align?: "left" | "right" }) {
  const [page, setPage] = useState<NotificationPage | null>(null);
  const [unread, setUnread] = useState(0);
  const [tab, setTab] = useState<"unread" | "all">("unread");
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  // The badge is refreshed in the background; the list only while the panel is open.
  const loadCount = useCallback(() => {
    api
      .get<NotificationPage>("/notifications?limit=1")
      .then((r) => setUnread(r.unread))
      .catch(() => {});
  }, []);
  const loadList = useCallback((which: "unread" | "all") => {
    const q = which === "unread" ? "&unread=true" : "";
    api
      .get<NotificationPage>(`/notifications?limit=${PANEL_SIZE}${q}`)
      .then((r) => {
        setPage(r);
        setUnread(r.unread);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    loadCount();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") loadCount();
    }, POLL_MS);
    window.addEventListener(NOTIFICATIONS_CHANGED, loadCount);
    return () => {
      clearInterval(t);
      window.removeEventListener(NOTIFICATIONS_CHANGED, loadCount);
    };
  }, [loadCount]);

  useEffect(() => {
    if (open) loadList(tab);
  }, [open, tab, loadList]);

  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setOpen(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [open]);

  async function markRead(ids?: string[]) {
    await api.post("/notifications/read", ids ? { ids } : {}).catch(() => {});
    if (open) loadList(tab);
    else loadCount();
  }

  const items = page?.items ?? [];

  return (
    <div className="relative" ref={box}>
      <button
        onClick={() => {
          if (!open) setTab(unread > 0 ? "unread" : "all");
          setOpen((o) => !o);
        }}
        className="relative rounded-full p-2 text-slate-500 hover:bg-slate-100 hover:text-slate-800"
        aria-label={unread ? `Notifications, ${unread} unread` : "Notifications"}
        aria-expanded={open}
      >
        <Bell className="h-5 w-5" />
        {unread > 0 && (
          <span className="absolute right-0.5 top-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-red-600 px-1 text-[10px] font-semibold leading-none text-white">
            {unread > 99 ? "99+" : unread}
          </span>
        )}
      </button>
      {open && (
        <div
          className={cx(
            "absolute z-50 mt-2 flex w-[400px] max-w-[calc(100vw-2rem)] flex-col overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl",
            align === "right" ? "right-0" : "left-0",
          )}
        >
          <div className="flex items-center justify-between gap-3 border-b border-slate-100 px-4 pt-3">
            <div className="flex gap-4">
              {(["unread", "all"] as const).map((t) => (
                <button
                  key={t}
                  onClick={() => setTab(t)}
                  className={cx(
                    "-mb-px border-b-2 pb-2.5 text-sm",
                    tab === t
                      ? "border-emerald-600 font-semibold text-slate-900"
                      : "border-transparent text-slate-500 hover:text-slate-800",
                  )}
                >
                  {t === "unread" ? "Unread" : "All"}
                  {t === "unread" && unread > 0 && (
                    <span className="ml-1.5 rounded-full bg-red-50 px-1.5 py-0.5 text-[11px] font-semibold text-red-600">
                      {unread}
                    </span>
                  )}
                </button>
              ))}
            </div>
            {unread > 0 && (
              <button
                onClick={() => markRead()}
                className="mb-2 inline-flex items-center gap-1 text-xs font-medium text-emerald-700 hover:underline"
              >
                <CheckCheck className="h-3.5 w-3.5" /> Mark all as read
              </button>
            )}
          </div>

          {page === null ? (
            <p className="px-4 py-10 text-center text-sm text-slate-400">Loading…</p>
          ) : items.length === 0 ? (
            <p className="px-4 py-10 text-center text-sm text-slate-500">
              {tab === "unread" ? "You're all caught up." : "No notifications yet."}
            </p>
          ) : (
            <ul className="max-h-[min(28rem,70vh)] divide-y divide-slate-100 overflow-y-auto">
              {items.map((n) => {
                const content = (
                  <div
                    className={cx(
                      "flex gap-3 px-4 py-3 hover:bg-slate-50",
                      !n.read_at && "bg-emerald-50/30",
                    )}
                  >
                    <NotificationIcon event={n.event} size="sm" />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-start gap-2">
                        <div
                          className={cx(
                            "min-w-0 flex-1 text-sm leading-snug",
                            n.read_at ? "text-slate-700" : "font-semibold text-slate-900",
                          )}
                        >
                          {n.title}
                        </div>
                        {!n.read_at && (
                          <span className="mt-1.5 h-2 w-2 shrink-0 rounded-full bg-emerald-600" />
                        )}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-slate-500">
                        {n.body}
                      </div>
                      <div className="mt-1 text-[11px] text-slate-400">{timeAgo(n.created_at)}</div>
                    </div>
                  </div>
                );
                const onOpen = () => {
                  setOpen(false);
                  if (!n.read_at) void markRead([n.id]);
                };
                return (
                  <li key={n.id}>
                    {n.link ? (
                      <Link href={n.link} onClick={onOpen}>
                        {content}
                      </Link>
                    ) : (
                      <button className="w-full text-left" onClick={onOpen}>
                        {content}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}

          <Link
            href="/notifications"
            onClick={() => setOpen(false)}
            className="border-t border-slate-100 px-4 py-2.5 text-center text-sm font-medium text-emerald-700 hover:bg-slate-50"
          >
            View all notifications
            {page && page.total > items.length ? ` (${page.total})` : ""}
          </Link>
        </div>
      )}
    </div>
  );
}
