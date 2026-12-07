"use client";

import React, { useEffect } from "react";
import { RouteErrorFallback } from "@/components/RouteRecovery";

export default function RepositoryRouteError({
  error,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    console.error("[repository] route render failed", error.digest ?? "unhandled error");
    document.getElementById("route-error-title")?.focus();
  }, [error]);

  return (
    <RouteErrorFallback
      eyebrow="Repository page error"
      title="This repository page could not be loaded"
      description="A temporary problem interrupted this repository page. Your changes are safe. Try again, or return to your dashboard."
      onRetry={() => window.location.reload()}
      onHome={() => window.location.assign("/")}
    />
  );
}
