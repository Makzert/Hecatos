import { useId } from "react";

/**
 * Seamless monochrome isometric triangulated mesh background for Welcome mode.
 * Matches the quiet, static aesthetic of the Dots and Grid patterns.
 */
export function WelcomeMeshBg() {
  const patternId = `welcome-mesh-${useId()}`;

  return (
    <svg className="welcome-bg-mesh" aria-hidden="true">
      <defs>
        <pattern
          id={patternId}
          width="40"
          height="69.282"
          patternUnits="userSpaceOnUse"
        >
          <path
            d="M 0 17.3205 H 40 M 0 51.9615 H 40 M 0 0 L 40 69.282 M 20 0 L 0 34.641 M 40 34.641 L 20 69.282"
            fill="none"
            stroke="currentColor"
            strokeWidth="0.85"
          />
          <circle className="welcome-mesh-dot" cx="10" cy="17.3205" r="1.35" />
          <circle className="welcome-mesh-dot" cx="30" cy="51.9615" r="1.35" />
        </pattern>
      </defs>
      <rect width="100%" height="100%" fill={`url(#${patternId})`} />
    </svg>
  );
}
