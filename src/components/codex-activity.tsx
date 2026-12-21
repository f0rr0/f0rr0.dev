"use client";

import { useState } from "react";
import type { ReactNode } from "react";

import { SiteSection } from "@/components/site-page";
import {
  TooltipContent,
  TooltipGroup,
  TooltipTrigger,
} from "@/components/site-tooltip";
import { TokenMonthAxis } from "@/components/token-month-axis";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { PublicCodexSeries } from "@/lib/codex/stats";
import { formatDate } from "@/lib/date";

const number = new Intl.NumberFormat("en-US");
const compactNumber = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 1,
  notation: "compact",
});
const date = (day: string) => new Date(`${day}T00:00:00.000Z`);
const weekStart = (day: string) => {
  const value = date(day);
  value.setUTCDate(value.getUTCDate() - value.getUTCDay());
  return value;
};

export const activityThresholds = (counts: number[]) => {
  const positive = counts
    .filter((count) => count > 0)
    .toSorted((a, b) => a - b);
  return [0.25, 0.5, 0.75].map(
    (quantile) =>
      positive[Math.max(0, Math.ceil(positive.length * quantile) - 1)] ?? 0
  );
};

// One trigger handles the whole grid. Each active day keeps its own tab
// stop and exact accessible label, even before JavaScript is available.
const ActivityGrid = ({
  children,
  label,
}: {
  children: ReactNode;
  label: string;
}) => {
  const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
  const targetDay = (event: { target: EventTarget }) => {
    setAnchor(event.target instanceof HTMLButtonElement ? event.target : null);
  };
  return (
    <TooltipTrigger
      render={<div />}
      role="group"
      aria-label={label}
      className="grid auto-cols-fr grid-flow-col grid-rows-7 gap-0.5 sm:gap-1"
      onFocus={targetDay}
      onMouseOver={targetDay}
      payload={
        anchor && (
          <TooltipContent anchor={anchor}>
            {anchor.dataset.tooltip}
          </TooltipContent>
        )
      }
    >
      {children}
    </TooltipTrigger>
  );
};

const ActivityHeatmap = ({
  mode,
  series,
}: {
  mode: "cumulative" | "daily" | "weekly";
  series: PublicCodexSeries;
}) => {
  const thresholds = activityThresholds(
    series.values.map(({ tokens }) => tokens)
  );
  const leadingDays = date(series.values[0]?.day ?? "1970-01-04").getUTCDay();
  return (
    <figure>
      <ActivityGrid
        label={`${mode} token activity${series.partial ? ", partial data" : ""}`}
      >
        {Array.from({ length: leadingDays }, (_, index) => (
          <span aria-hidden="true" key={`leading-${String(index)}`} />
        ))}
        {series.values.map(({ day, tokens }) => {
          const band = thresholds.filter(
            (threshold) => tokens > threshold
          ).length;
          const color =
            tokens === 0
              ? "bg-muted/60"
              : band === 0
                ? "bg-primary/25"
                : band === 1
                  ? "bg-primary/45"
                  : band === 2
                    ? "bg-primary/70"
                    : "bg-primary";
          const className = `aspect-square min-w-0 rounded-heatmap ${color}`;
          if (tokens === 0) {
            return <span aria-hidden="true" className={className} key={day} />;
          }
          const dayLabel = formatDate(mode === "weekly" ? weekStart(day) : day);
          return (
            <button
              key={day}
              data-tooltip={`${dayLabel} · ${compactNumber.format(tokens)} tokens`}
              aria-label={`${dayLabel}: ${number.format(tokens)} tokens`}
              className={`${className} focus-visible:ring-ring outline-none focus-visible:z-10 focus-visible:ring-2`}
              type="button"
            />
          );
        })}
      </ActivityGrid>
      <TokenMonthAxis calendarOffset={leadingDays} values={series.values} />
    </figure>
  );
};

export const CodexActivity = ({
  cumulative,
  daily,
  weekly,
}: {
  cumulative: PublicCodexSeries;
  daily: PublicCodexSeries;
  weekly: PublicCodexSeries;
}) => {
  const views = (
    [
      ["daily", "Daily", daily],
      ["weekly", "Weekly", weekly],
      ["cumulative", "Cumulative", cumulative],
    ] as const
  ).filter(
    (entry) =>
      entry[2].values.length > 0 &&
      (!entry[2].partial || entry[2].values.some((point) => point.tokens > 0))
  );
  if (views.length === 0) {
    return null;
  }
  return (
    <TooltipGroup>
      <Tabs className="gap-4" defaultValue={views[0][0]}>
        <SiteSection
          id="token-activity"
          title="Activity"
          className=""
          action={
            <TabsList aria-label="Token activity interval" variant="line">
              {views.map(([mode, label]) => (
                <TabsTrigger
                  className="text-muted-foreground font-normal transition-[color,background-color,border-color,box-shadow] duration-(--motion-fast) data-active:font-medium motion-reduce:transition-none"
                  key={mode}
                  value={mode}
                >
                  {label}
                </TabsTrigger>
              ))}
            </TabsList>
          }
        >
          {views.map(([mode, , series]) => (
            <TabsContent key={mode} value={mode}>
              <ActivityHeatmap mode={mode} series={series} />
            </TabsContent>
          ))}
        </SiteSection>
      </Tabs>
    </TooltipGroup>
  );
};
