import { memo } from "react";
import { Database, Gauge } from "lucide-react";
import {
  formatCompactDuration,
  formatCompactTokens,
  formatExactTokens,
  formatUsdCost,
  type SessionUsageSummary,
  type UsageDisplayMode,
} from "../session-usage.ts";
import { UsageStatPopover } from "./UsageStatPopover.tsx";

export interface SessionUsageBarProps {
  usage: SessionUsageSummary;
  mode: UsageDisplayMode;
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

export const SessionUsageBar = memo(function SessionUsageBar({ usage, mode }: SessionUsageBarProps) {
  const showActivity = mode === "detailed" && usage.steps > 0;
  const cacheHitText = usage.cacheHitPercent !== null ? `Cache hit ${usage.cacheHitPercent}%` : null;
  const showUsage = mode === "compact" ? usage.hasBilledUsage && cacheHitText !== null : usage.hasBilledUsage;

  if (!showActivity && !showUsage) {
    return null;
  }

  const { totals } = usage;
  const compactTotal = `${formatCompactTokens(totals.totalTokens)} tok`;
  const exactTotal = `${formatExactTokens(totals.totalTokens)} tok`;
  const formattedCost = formatUsdCost(totals.costTotal);
  const countsText = `${pluralize(usage.turns, "turn", "turns")} ${pluralize(usage.steps, "step", "steps")}`;
  const llmDurationText = usage.llmMs > 0 ? formatCompactDuration(usage.llmMs) : null;
  const activityText = llmDurationText ? `${countsText} · ${llmDurationText}` : countsText;
  const usageText = cacheHitText ? `${compactTotal} · ${cacheHitText}` : compactTotal;

  return (
    <div className="session-usage-bar" role="group" aria-label="Session usage statistics">
      {showActivity && (
        <UsageStatPopover
          triggerClassName="usage-pill"
          triggerAriaLabel={activityText}
          triggerTitle={activityText}
          title="Session activity"
          titleIcon={<Gauge size={13} aria-hidden="true" />}
          titleValue={countsText}
          triggerLabel={
            <>
              <Gauge size={13} className="usage-pill-icon" aria-hidden="true" />
              <span className="usage-pill-label">
                {countsText}
                {llmDurationText && (
                  <>
                    <span className="usage-pill-sep" aria-hidden="true">·</span>
                    {llmDurationText}
                  </>
                )}
              </span>
            </>
          }
        >
          <dl className="usage-popover-details">
            <dt>Turns</dt>
            <dd>{formatExactTokens(usage.turns)}</dd>
            <dt>LLM steps</dt>
            <dd>{formatExactTokens(usage.steps)}</dd>
            {llmDurationText && (
              <>
                <dt>LLM time</dt>
                <dd>{llmDurationText}</dd>
              </>
            )}
            {usage.compactions > 0 && (
              <>
                <dt>Compactions</dt>
                <dd>{formatExactTokens(usage.compactions)}</dd>
              </>
            )}
          </dl>
        </UsageStatPopover>
      )}

      {showUsage &&
        (mode === "compact" ? (
          <span className="usage-pill usage-pill-static" title={cacheHitText ?? undefined}>
            <Database size={13} className="usage-pill-icon" aria-hidden="true" />
            <span className="usage-pill-label">{cacheHitText}</span>
          </span>
        ) : (
          <UsageStatPopover
            triggerClassName="usage-pill"
            triggerAriaLabel={usageText}
            triggerTitle={usageText}
            title="Token usage"
            titleIcon={<Database size={13} aria-hidden="true" />}
            titleValue={exactTotal}
            triggerLabel={
              <>
                <Database size={13} className="usage-pill-icon" aria-hidden="true" />
                <span className="usage-pill-label">
                  {compactTotal}
                  {cacheHitText && (
                    <>
                      <span className="usage-pill-sep" aria-hidden="true">·</span>
                      {cacheHitText}
                    </>
                  )}
                </span>
              </>
            }
          >
            <dl className="usage-popover-details">
              {usage.cacheHitPercent !== null && (
                <>
                  <dt>Cache hit</dt>
                  <dd>{`${usage.cacheHitPercent}%`}</dd>
                </>
              )}
              <dt>Uncached input</dt>
              <dd>{`${formatExactTokens(totals.uncachedInputTokens)} tok`}</dd>
              <dt>Cached input</dt>
              <dd>{`${formatExactTokens(totals.cacheReadTokens)} tok`}</dd>
              {totals.cacheWriteTokens > 0 && (
                <>
                  <dt>Cache write</dt>
                  <dd>{`${formatExactTokens(totals.cacheWriteTokens)} tok`}</dd>
                </>
              )}
              <dt>Output</dt>
              <dd>
                {`${formatExactTokens(totals.outputTokens)} tok`}
                {totals.reasoningTokens > 0 && (
                  <>
                    {" "}
                    <span className="usage-popover-sub">
                      {`(${formatExactTokens(totals.reasoningTokens)} reasoning)`}
                    </span>
                  </>
                )}
              </dd>
              {formattedCost && (
                <>
                  <dt>Est. cost</dt>
                  <dd>{formattedCost}</dd>
                </>
              )}
            </dl>
          </UsageStatPopover>
        ))}
    </div>
  );
});
