"use client";

import { Suspense, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { api, ApiError } from "@/lib/api";
import { AuthShell } from "@/components/auth-shell";
import { Button, Field, Input } from "@/components/ui";

const MIN = 12;

function ResetForm() {
  const token = useSearchParams().get("token") ?? "";
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [expired, setExpired] = useState(!token);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < MIN) return setError(`The password must be at least ${MIN} characters.`);
    if (password !== confirm) return setError("The two passwords don't match.");
    setBusy(true);
    try {
      await api.post("/auth/reset-password", { token, new_password: password });
      setDone(true);
    } catch (err) {
      if (err instanceof ApiError && err.errors.some((x) => x.path === "token")) setExpired(true);
      else
        setError(
          err instanceof ApiError && err.status === 429
            ? "Too many attempts. Please wait a minute."
            : "Something went wrong. Please try again.",
        );
    } finally {
      setBusy(false);
    }
  }

  if (done) {
    return (
      <div className="space-y-4 text-sm text-slate-600" role="status">
        <p className="font-medium text-slate-900">Password changed</p>
        <p>
          You can now sign in with your new password. You&apos;ve been signed out everywhere else.
        </p>
        <Button className="w-full" onClick={() => (window.location.href = "/login")}>
          Sign in
        </Button>
      </div>
    );
  }

  if (expired) {
    return (
      <div className="space-y-4 text-sm text-slate-600" role="alert">
        <p className="font-medium text-slate-900">This link has expired or was already used</p>
        <p>Reset links work once and expire after 60 minutes. Ask for a new one.</p>
        <Button className="w-full" onClick={() => (window.location.href = "/forgot-password")}>
          Send a new link
        </Button>
      </div>
    );
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="New password" hint={`At least ${MIN} characters. A short sentence works well.`}>
        <Input
          type="password"
          autoComplete="new-password"
          required
          autoFocus
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <Field label="Confirm new password">
        <Input
          type="password"
          autoComplete="new-password"
          required
          value={confirm}
          onChange={(e) => setConfirm(e.target.value)}
        />
      </Field>
      {error && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" loading={busy} className="w-full">
        Change password
      </Button>
    </form>
  );
}

export default function ResetPasswordPage() {
  return (
    <AuthShell
      title="Choose a new password"
      subtitle="Lead Integration · staff and partner portal"
      below={
        <Link href="/login" className="font-medium text-emerald-700 hover:underline">
          Back to sign in
        </Link>
      }
    >
      <Suspense>
        <ResetForm />
      </Suspense>
    </AuthShell>
  );
}
