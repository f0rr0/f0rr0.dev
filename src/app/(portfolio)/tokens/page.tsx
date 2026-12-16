import { notFound } from "next/navigation";

import { SiteMain } from "@/components/site-page";
import { SiteShell } from "@/components/site-shell";
import { TokenUsageDetails } from "@/components/token-details";
import { pages } from "@/content/pages";
import { tokenPreferences } from "@/content/tokens";
import { getPublicTokenPage } from "@/lib/codex/public-stats";
import { buildPageMetadata } from "@/lib/page-metadata";

export const metadata = buildPageMetadata(pages.tokens);

// Changed versions are warmed within five minutes. This is outage recovery.
export const revalidate = 3600;

const TokensPage = async () => {
  if (!tokenPreferences.enabled) {
    notFound();
  }
  const { data, version } = await getPublicTokenPage();
  return (
    <SiteShell activeHref={pages.tokens.path}>
      <SiteMain codexVersion={version}>
        <TokenUsageDetails {...data} />
      </SiteMain>
    </SiteShell>
  );
};

export default TokensPage;
