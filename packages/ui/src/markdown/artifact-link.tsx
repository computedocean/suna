"use client";

import { getArtifact, getPublicArtifact, parseArtifactUrl } from "@kortix/sdk";
import { QueryClientContext, useQuery } from "@tanstack/react-query";
import { useContext, type ReactElement, type ReactNode } from "react";
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from "../primitives/hover-card";
import { KIND_GLYPH, artifactKindOf } from "../primitives/kind-glyphs";
import { useLocale, useTranslations } from "../i18n";

/**
 * Enrich a chat link without changing its destination or click behavior.
 * `children` gets the label (the title, for a bare URL) and the link's lead mark: the
 * artifact's kind glyph, `null` while it loads (the slot is kept, so the text does not
 * move when the glyph lands), or `undefined` for a plain link (no access, no client).
 */
type ArtifactLinkProps = {
  href: string;
  raw: boolean;
  children: (label: ReactNode, lead: ReactNode | undefined) => ReactElement;
};

export function ArtifactLink(props: ArtifactLinkProps) {
  const client = useContext(QueryClientContext);
  if (!client) return props.children(undefined, undefined);
  return <ResolvedArtifactLink {...props} />;
}

function ResolvedArtifactLink({ href, raw, children }: ArtifactLinkProps) {
  const ref = parseArtifactUrl(href)!;
  const t = useTranslations("markdownAppLinks");
  const locale = useLocale();
  const project = useQuery({
    queryKey: ["artifact-link-project", ref.projectId, ref.artifactId],
    queryFn: () =>
      getArtifact(ref.projectId!, ref.artifactId, { showErrors: false }),
    enabled: !!ref.projectId,
    staleTime: 60_000,
    retry: false,
  });
  const shared = useQuery({
    queryKey: ["artifact-link-public", ref.artifactId],
    queryFn: () => getPublicArtifact(ref.artifactId),
    // A workspace link the viewer cannot read (a shared session's reader): the public artifact, if it is shared.
    enabled: !ref.projectId || project.isError,
    staleTime: 60_000,
    retry: false,
  });
  const read = ref.projectId && !project.isError ? project : shared;
  const artifact = read.data;
  if (!artifact) return children(undefined, read.isError ? undefined : null);
  const updated = new Date(artifact.updated_at);
  const kind = artifactKindOf(artifact);
  const Glyph = KIND_GLYPH[kind];
  return (
    <HoverCard>
      <HoverCardTrigger asChild>
        {children(raw ? artifact.title : undefined, <Glyph className="block size-full" />)}
      </HoverCardTrigger>
      <HoverCardContent
        align="start"
        className="w-72 max-w-[calc(100vw-2rem)] text-xs"
      >
        <div className="flex flex-col gap-2">
          {/* The card's head: the kind glyph and the title, a step above the details under them. */}
          {/* The sheet is drawn 2.5 of 16 units in: -2.8px puts its edge on the text edge below. */}
          <div className="flex min-w-0 items-start gap-1">
            <Glyph className="mt-px -ml-[2.8px] size-[18px]" />
            <span className="text-foreground min-w-0 break-words text-sm font-medium">{artifact.title}</span>
          </div>
          {artifact.description && (
            <p className="text-muted-foreground break-words whitespace-pre-wrap">
              {artifact.description}
            </p>
          )}
          <div className="text-muted-foreground">
            {t(KIND_LABEL[kind])}
          </div>
          {!Number.isNaN(updated.getTime()) && (
            <div className="text-muted-foreground">
              <time dateTime={artifact.updated_at}>
                {t("artifactUpdated", {
                  date: new Intl.DateTimeFormat(locale, {
                    dateStyle: "medium",
                  }).format(updated),
                })}
              </time>
            </div>
          )}
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

/** The hover card's kind line. */
const KIND_LABEL = {
  doc: "artifactDocument",
  sheet: "artifactSheet",
  slides: "artifactSlides",
  page: "artifactPage",
  pdf: "artifactPdf",
  canvas: "artifactCanvas",
} as const;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1"]);

/** Only enrich destinations on Kortix or the current host. */
export function isArtifactLink(href: string): boolean {
  if (!parseArtifactUrl(href)) return false;
  try {
    const url = new URL(href, "https://kortix.com");
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password
    )
      return false;
    return (
      (href.startsWith("/") && url.origin === "https://kortix.com") ||
      (url.protocol === "https:" &&
        !url.port &&
        (url.hostname === "kortix.com" ||
          url.hostname.endsWith(".kortix.com"))) ||
      (typeof window !== "undefined" && url.origin === window.location.origin) ||
      // Local stacks run on several ports: a session made on one is read on another.
      (typeof window !== "undefined" &&
        LOCAL_HOSTS.has(url.hostname) &&
        LOCAL_HOSTS.has(window.location.hostname))
    );
  } catch {
    return false;
  }
}
