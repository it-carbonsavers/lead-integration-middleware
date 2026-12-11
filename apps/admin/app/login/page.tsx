"use client";

import { Suspense, useState } from "react";
import { useSearchParams } from "next/navigation";
import { api, ApiError, type Me } from "@/lib/api";
import { cacheMe, clearCachedMe } from "@/lib/session-cache";
import { Button, Field, Input } from "@/components/ui";
import Link from "next/link";
import { AuthShell } from "@/components/auth-shell";

function LoginForm() {
  const params = useSearchParams();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      clearCachedMe();
      await api.post("/auth/login", { email, password });
      // Remember who signed in, so the first page draws straight away (see lib/session-cache).
      await api
        .get<Me>("/auth/me")
        .then(cacheMe)
        .catch(() => {});
      const next = params.get("next");
      window.location.href = next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
    } catch (err) {
      setError(
        err instanceof ApiError && err.status === 429
          ? "Too many attempts. Please wait a minute."
          : "Incorrect email or password, or the account is temporarily locked.",
      );
      setBusy(false);
    }
  }

  return (
    <form onSubmit={submit} className="space-y-4">
      <Field label="Email">
        <Input
          type="email"
          autoComplete="username"
          required
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </Field>
      <Field label="Password">
        <Input
          type="password"
          autoComplete="current-password"
          required
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </Field>
      <p className="-mt-2 text-right text-sm">
        <Link
          href={`/forgot-password${email ? `?email=${encodeURIComponent(email)}` : ""}`}
          className="font-medium text-emerald-700 hover:underline"
        >
          Forgot password?
        </Link>
      </p>
      {error && (
        <p className="rounded-lg bg-red-50 px-3 py-2 text-sm text-red-700" role="alert">
          {error}
        </p>
      )}
      <Button type="submit" loading={busy} className="w-full">
        Sign in
      </Button>
    </form>
  );
}

export default function LoginPage() {
  return (
    <AuthShell title="Sign in" subtitle="Lead Integration · staff and partner portal">
      <Suspense>
        <LoginForm />
      </Suspense>
    </AuthShell>
  );
}
