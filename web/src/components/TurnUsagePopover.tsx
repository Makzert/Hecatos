import { useContext } from "react";
import { useAuiState } from "@assistant-ui/react";
import { Database } from "lucide-react";
import {
  formatCompactTokens,
  formatExactTokens,
  formatUsdCost,
  type TurnUsageSummary,
} from "../session-usage.ts";
import { UsageDisplayModeContext, UsageStatPopover } from "./UsageStatPopover.tsx";

export function TurnUsagePopover() {
  const mode = useContext(UsageDisplayModeContext);
  const turnUsage = useAuiState((s) => s.message.metadata.custom.turnUsage) as
    | TurnUsageSummary
    | undefined;

  if (mode === "compact" || !turnUsage) {
    return null;
  }

  const compactTotal = `${formatCompactTokens(turnUsage.totalTokens)} tok`;
  const exactTotal = `${formatExactTokens(turnUsage.totalTokens)} tok`;
  const labelText = `Usage ${compactTotal}`;
  const formattedCost = formatUsdCost(turnUsage.costTotal);
  const routesText = turnUsage.routes
    ? turnUsage.routes.map((route) => `${route.provider}/${route.model}`).join(", ")
    : "";

  return (
    <UsageStatPopover
      triggerClassName="msg-action-btn msg-usage-btn"
      triggerAriaLabel={labelText}
      triggerTitle={labelText}
      title="Turn usage"
      titleIcon={<Database size={13} aria-hidden="true" />}
      titleValue={exactTotal}
      triggerLabel={
        <>
          <Database size={12} aria-hidden="true" />
          <span>{labelText}</span>
        </>
      }
    >
      <dl className="usage-popover-details">
        {routesText && (
          <>
            <dt>Provider / model</dt>
            <dd className="usage-popover-route">{routesText}</dd>
          </>
        )}
        {turnUsage.cacheHitPercent !== null && (
          <>
            <dt>Cache hit</dt>
            <dd>{`${turnUsage.cacheHitPercent}%`}</dd>
          </>
        )}
        <dt>Uncached input</dt>
        <dd>{`${formatExactTokens(turnUsage.uncachedInputTokens)} tok`}</dd>
        <dt>Cached input</dt>
        <dd>{`${formatExactTokens(turnUsage.cacheReadTokens)} tok`}</dd>
        {turnUsage.cacheWriteTokens > 0 && (
          <>
            <dt>Cache write</dt>
            <dd>{`${formatExactTokens(turnUsage.cacheWriteTokens)} tok`}</dd>
          </>
        )}
        <dt>Output</dt>
        <dd>
          {`${formatExactTokens(turnUsage.outputTokens)} tok`}
          {turnUsage.reasoningTokens > 0 && (
            <>
              {" "}
              <span className="usage-popover-sub">
                {`(${formatExactTokens(turnUsage.reasoningTokens)} reasoning)`}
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
  );
}
