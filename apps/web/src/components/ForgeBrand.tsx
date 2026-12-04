import Link from "next/link";

export function ForgeMark({ size = 30 }: { size?: number }) {
  return (
    <svg className="forge-mark" aria-hidden="true" width={size} height={size} viewBox="0 0 32 32" fill="none">
      <rect width="32" height="32" rx="9" fill="var(--brand-mark-bg)" />
      <path d="M9 7.5h14v4h-10v4h8v4h-8v6H9v-18Z" fill="var(--brand-mark-fg)" />
      <path d="m27 4.5.9 2 2 .9-2 .9-.9 2-.9-2-2-.9 2-.9.9-2Z" fill="var(--brand-mark-spark)" />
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
