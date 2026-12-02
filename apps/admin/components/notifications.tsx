"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { Bell } from "lucide-react";
import { api } from "@/lib/api";
import { cx, timeAgo } from "@/components/ui";

export interface NotificationItem {
  id: string;
  event: string;
  title: string;
  body: string;
  link: string | null;
  created_at: string;
  read_at: string | null;
}

const POLL_MS = 60_000;

/** The bell: unread count, and a panel of the latest notifications. */
export function NotificationBell({ align = "left" }: { align?: "left" | "right" }) {
  const [items, setItems] = useState<NotificationItem[]>([]);
  const [unread, setUnread] = useState(0);
  const [open, setOpen] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  const load = useCallback(() => {
    api
      .get<{ items: NotificationItem[]; unread: number }>("/notifications?limit=15")
      .then((r) => {
        setItems(r.items);
        setUnread(r.unread);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    const t = setInterval(() => {
      if (document.visibilityState === "visible") load();
    }, POLL_MS);
    return () => clearInterval(t);
  }, [load]);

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
    load();
  }

  return (
    <div className="relative" ref={box}>
      <button
        onClick={() => {
          setOpen((o) => !o);
          if (!open) load();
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
            "absolute z-50 mt-2 w-80 max-w-[calc(100vw-2rem)] overflow-hidden rounded-xl border border-slate-200 bg-white shadow-xl",
            align === "right" ? "right-0" : "left-0",
          )}
        >
          <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
            <span className="text-sm font-semibold text-slate-900">Notifications</span>
            {unread > 0 && (
              <button
                onClick={() => markRead()}
                className="text-xs font-medium text-emerald-700 hover:underline"
              >
                Mark all as read
              </button>
            )}
          </div>
          {items.length === 0 ? (
            <p className="px-4 py-8 text-center text-sm text-slate-500">No notifications yet.</p>
          ) : (
            <ul className="max-h-96 divide-y divide-slate-100 overflow-y-auto">
              {items.map((n) => {
                const content = (
                  <div className="flex gap-3 px-4 py-3 hover:bg-slate-50">
                    <span
                      className={cx(
                        "mt-1.5 h-2 w-2 shrink-0 rounded-full",
                        n.read_at ? "bg-transparent" : "bg-emerald-600",
                      )}
                    />
                    <div className="min-w-0">
                      <div
                        className={cx(
                          "text-sm",
                          n.read_at ? "text-slate-700" : "font-medium text-slate-900",
                        )}
                      >
                        {n.title}
                      </div>
                      <div className="mt-0.5 whitespace-pre-line text-xs leading-relaxed text-slate-500">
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
        </div>
      )}
    </div>
  );
}
