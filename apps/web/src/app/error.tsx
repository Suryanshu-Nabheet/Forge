"use client";

import React, { useEffect } from "react";
import { RouteErrorFallback } from "../components/RouteRecovery";

export default function AppRouteError({ error }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[app] route render failed", error.digest ?? "unhandled error");
    document.getElementById("route-error-title")?.focus();
  }, [error]);

  return (
    <RouteErrorFallback
      onRetry={() => window.location.reload()}
      onHome={() => window.location.assign("/")}
    />
  );
}
