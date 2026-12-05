import Link from "next/link";
import { GitBranch } from "lucide-react";

export function ForgeMark({ size = 26 }: { size?: number }) {
  return <GitBranch className="forge-mark" aria-hidden="true" width={size} height={size} strokeWidth={2} />;
}

export function ForgeBrand({ href = "/", compact = false }: { href?: string; compact?: boolean }) {
  return (
    <Link href={href} aria-label="Forge home" className="forge-brand">
      <ForgeMark />
      {!compact && <span>Forge</span>}
    </Link>
  );
}
