"use client";

import { useEffect, useState } from "react";
import { Markdown } from "@/components/Markdown";

type IntentDetails = {
  org: string;
  repo: string;
  number: number;
  title: string;
  description: string;
};

export function IntentTitleView(props: IntentDetails) {
  const details = useIntentDetails(props);
  return (
    <div className="intent-detail-title-row">
      <h1>{details.title}</h1>
      <span>#{props.number}</span>
    </div>
  );
}

export function IntentDescriptionView({ authorName, kind, ...props }: IntentDetails & { authorName: string; kind: string }) {
  const details = useIntentDetails(props);
  return (
    <section className="intent-description-card card" aria-label="Issue description">
      <div className="intent-description-heading"><span>{authorName}</span><span>opened this {kind.toLowerCase()}</span></div>
      <Markdown text={details.description || "No description was provided."} className="intent-description-body" />
    </section>
  );
}

function useIntentDetails({ org, repo, number, title, description }: IntentDetails) {
  const [details, setDetails] = useState({ title, description });

  useEffect(() => {
    setDetails({ title, description });
  }, [title, description]);

  useEffect(() => {
    const onDetailsChanged = (event: Event) => {
      const detail = (event as CustomEvent<{
        org?: string;
        repo?: string;
        number?: number;
        title?: string;
        description?: string;
      }>).detail;
      if (detail?.org !== org || detail.repo !== repo || detail.number !== number
        || typeof detail.title !== "string" || typeof detail.description !== "string") return;
      setDetails({ title: detail.title, description: detail.description });
    };
    window.addEventListener("forge:repo-issue-details-changed", onDetailsChanged);
    return () => window.removeEventListener("forge:repo-issue-details-changed", onDetailsChanged);
  }, [org, repo, number]);

  return details;
}
