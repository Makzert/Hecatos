import { memo } from "react";
import type { WelcomeBgPattern } from "../settings-menu.ts";
import { shouldAnimateWelcomeBg } from "../welcome-bg-motion.ts";
import { usePrefersReducedMotion } from "./useMediaQuery.ts";
import { WelcomeAnimatedBg } from "./WelcomeAnimatedBg.tsx";
import { WelcomeMeshBg } from "./WelcomeMeshBg.tsx";

export interface WelcomeBgLayerProps {
  pattern: WelcomeBgPattern;
  animated: boolean;
  theme: "dark" | "light";
}

export const WelcomeBgLayer = memo(function WelcomeBgLayer({
  pattern,
  animated,
  theme,
}: WelcomeBgLayerProps) {
  const reducedMotion = usePrefersReducedMotion();
  if (pattern === "none") return null;

  const isAnimated = shouldAnimateWelcomeBg({ pattern, animated, reducedMotion });

  return (
    <div
      className="welcome-bg-layer"
      data-bg-mode={isAnimated ? "animated" : "static"}
      aria-hidden="true"
    >
      {isAnimated ? (
        <WelcomeAnimatedBg pattern={pattern} theme={theme} />
      ) : pattern === "mesh" ? (
        <WelcomeMeshBg />
      ) : null}
    </div>
  );
});
