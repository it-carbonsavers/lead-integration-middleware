import { Logo } from "@/components/brand";

/** Layout for the signed-out pages (sign in, forgot password, reset password). */
export function AuthShell({
  title,
  subtitle,
  children,
  below,
}: {
  title: string;
  subtitle: string;
  children: React.ReactNode;
  /** Shown under the card, e.g. a link back to sign in. */
  below?: React.ReactNode;
}) {
  return (
    <main className="flex min-h-screen bg-slate-50">
      {/* Brand panel (large screens): Slate Gray with the Mantis + white logo and the six-dot motif. */}
      <section className="relative hidden w-[44%] overflow-hidden bg-cs-slate p-12 text-cs-cream lg:flex lg:flex-col lg:justify-between">
        <div
          aria-hidden
          className="absolute -bottom-40 -right-40 h-[28rem] w-[28rem] rounded-full bg-emerald-500/15"
        />
        <div
          aria-hidden
          className="absolute -right-10 top-24 h-48 w-48 rounded-full bg-emerald-500/10"
        />
        <Logo variant="mantis-white" width={210} priority />
        <div className="relative max-w-sm">
          <h2 className="text-3xl font-bold leading-tight text-white">
            Every lead, every consent, in one place.
          </h2>
          <p className="mt-3 text-base text-cs-cream">
            Leads from our partners arrive here, go straight to the CRM, and are matched with their
            consent recordings.
          </p>
        </div>
        <p className="relative text-xs text-cs-cream/80">Carbon Savers · Lead Integration</p>
      </section>

      <div className="flex flex-1 items-center justify-center p-6">
        <div className="w-full max-w-sm">
          <div className="mb-8 text-center">
            <Logo width={170} className="mb-2 lg:hidden" priority />
            <h1 className="text-2xl font-bold text-slate-900">{title}</h1>
            <p className="mt-1 text-sm text-slate-500">{subtitle}</p>
          </div>
          <div className="rounded-2xl border border-slate-200 bg-white p-6 shadow-sm">
            {children}
          </div>
          {below && <div className="mt-6 text-center text-sm text-slate-500">{below}</div>}
        </div>
      </div>
    </main>
  );
}
