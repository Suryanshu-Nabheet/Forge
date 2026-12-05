"use client";

import React, { useEffect } from "react";
import { RouteErrorFallback } from "../components/RouteRecovery";

export default function AppRouteError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  useEffect(() => {
    console.error("[app] route render failed", error.digest ?? "unhandled error");
  }, [error]);

  return (
    <RouteErrorFallback
      onRetry={reset}
      onHome={() => window.location.assign("/")}
    />
  );
}
