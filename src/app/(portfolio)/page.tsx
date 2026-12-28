import { Star, GitFork } from "lucide-react";

import { CodexStats } from "@/components/codex-stats";
import { GitHubTimeline } from "@/components/github-timeline";
import { LanguageIcon } from "@/components/language-icon";
import {
  HoverCardGroup,
  HoverCardContent,
  HoverCardTrigger,
} from "@/components/site-hover-card";
import { SiteMain, SiteSection } from "@/components/site-page";
import { SiteShell } from "@/components/site-shell";
import { WritingList } from "@/components/writing-list";
import { homeIntroduction, projectEditorial } from "@/content/home";
import { pages } from "@/content/pages";
import { primaryGitHubProfile, resumeData } from "@/content/resume";
import { siteNavigation } from "@/content/site";
import { tokenPreferences } from "@/content/tokens";
import { getBlogPosts } from "@/lib/blog-utils";
import { getPublicCodexStats } from "@/lib/codex/public-stats";
import { getInitialGitHubActivity } from "@/lib/github-activity-feed";
import { getGitHubProfile } from "@/lib/github-profile";
import type { GitHubProfile } from "@/lib/github-profile";
import { buildPageMetadata } from "@/lib/page-metadata";
import {
  activityVersion,
  tokenPreviewVersion,
} from "@/lib/public-page-versions";
import { getRequestDay } from "@/lib/server-time";

export const metadata = buildPageMetadata(pages.home);

// Changed versions are warmed within five minutes. This is outage recovery.
export const revalidate = 3600;

const OpenSource = ({ github }: Readonly<{ github: GitHubProfile }>) => {
  const projects = github.projects
    .filter(({ name }) => name !== "koa-webpack-boilerplate")
    .slice(0, 4);

  return projects.length === 0 ? null : (
    <SiteSection
      href={`${primaryGitHubProfile.url}?tab=repositories&sort=stargazers`}
      id="open-source"
      title="Open source"
    >
      <HoverCardGroup>
        <ol className="divide-border divide-y">
          {projects.map((project) => (
            <li key={project.name}>
              <HoverCardTrigger
                payload={
                  <HoverCardContent side="left">
                    <div className="p-4">
                      <p className="wrap-break-word">{project.name}</p>
                      <p className="text-muted-foreground mt-2">
                        {projectEditorial[
                          project.name as keyof typeof projectEditorial
                        ]?.description ?? project.description}
                      </p>
                      <div className="site-row-meta text-muted-foreground mt-2 flex min-h-6 shrink-0 items-center justify-start gap-2 text-sm tabular-nums">
                        {project.language === null ? null : (
                          <LanguageIcon language={project.language} />
                        )}
                        {project.stars === null ? null : (
                          <span
                            className="inline-flex items-center gap-1"
                            aria-label={`${project.stars} stars`}
                          >
                            <Star aria-hidden="true" className="size-3.5" />
                            {project.stars}
                          </span>
                        )}
                        {project.forks === null ? null : (
                          <span
                            className="inline-flex items-center gap-1"
                            aria-label={`${project.forks} forks`}
                          >
                            <GitFork aria-hidden="true" className="size-3.5" />
                            {project.forks}
                          </span>
                        )}
                      </div>
                    </div>
                  </HoverCardContent>
                }
                className="site-row text-foreground focus-visible:outline-ring group grid min-h-11 w-full grid-cols-[minmax(0,1fr)_auto] items-start gap-x-4 rounded-sm py-3 text-start text-base focus-visible:outline-2 focus-visible:outline-offset-4"
                href={project.url}
                rel="noopener noreferrer"
                target="_blank"
              >
                <span className="min-w-0 truncate font-normal group-hover:underline">
                  {project.name}
                </span>
                {project.stars === null ? null : (
                  <span
                    aria-label={`${String(project.stars)} GitHub stars`}
                    className="site-row-meta text-muted-foreground flex min-h-6 shrink-0 items-center justify-end gap-2 text-sm tabular-nums"
                  >
                    <Star aria-hidden="true" className="size-3" />
                    {project.stars}
                  </span>
                )}
              </HoverCardTrigger>
            </li>
          ))}
        </ol>
      </HoverCardGroup>
    </SiteSection>
  );
};

const Home = async () => {
  const [codexStats, activity, posts, github] = await Promise.all([
    tokenPreferences.enabled && tokenPreferences.homepagePreview
      ? getPublicCodexStats()
      : null,
    getInitialGitHubActivity(),
    getBlogPosts(),
    getGitHubProfile(),
  ]);
  return (
    <SiteShell currentPath={pages.home.path}>
      <SiteMain
        codexVersion={codexStats ? tokenPreviewVersion(codexStats) : undefined}
        feedRevision={activity?.head.feedRevision}
        githubVersion={
          activity
            ? activityVersion(activity, getRequestDay(), true)
            : undefined
        }
      >
        <h1 className="sr-only">{resumeData.person.name}</h1>
        <div className="space-y-4 text-pretty">
          {homeIntroduction.map((paragraph) => (
            <p key={paragraph}>{paragraph}</p>
          ))}
        </div>

        <SiteSection
          href={pages.writing.path}
          id="writing"
          title={siteNavigation.writing.title}
        >
          <WritingList posts={posts.slice(0, 3)} />
        </SiteSection>

        <OpenSource github={github} />
        <GitHubTimeline initialPage={activity} now={getRequestDay()} preview />
        {codexStats === null ? null : <CodexStats stats={codexStats} />}
      </SiteMain>
    </SiteShell>
  );
};

export default Home;
