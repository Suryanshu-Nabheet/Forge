import Link from "next/link";

export function ForgeMark({ size = 30 }: { size?: number }) {
  return (
    <svg className="forge-mark" aria-hidden="true" width={size} height={size} viewBox="0 0 32 32" fill="none">
      <rect width="32" height="32" rx="8" fill="var(--brand-mark-bg)" />
      <path d="M9 23V9m0 7h5.5a6 6 0 0 0 6-6V8" stroke="var(--brand-mark-fg)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" />
      <circle cx="9" cy="23" r="2" fill="var(--brand-mark-fg)" />
      <circle cx="9" cy="8" r="2" fill="var(--brand-mark-fg)" />
      <circle cx="20.5" cy="8" r="2" fill="var(--brand-mark-spark)" />
    </svg>
  );
}

export function ForgeBrand({ href = "/", compact = false }: { href?: string; compact?: boolean }) {
  return (
    <Link href={href} aria-label="Forge home" className="forge-brand">
      <ForgeMark />
      {!compact && <span>Forge</span>}
    </Link>
  );
}
