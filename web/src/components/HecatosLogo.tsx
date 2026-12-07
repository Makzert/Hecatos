export function HecatosLogo({ size = 28, rounded = false }: { size?: number; rounded?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox={rounded ? "0 0 1024 1024" : "96 144 832 736"}
      role="img"
      aria-label="Hecatos"
      style={{ display: "block", flexShrink: 0 }}
    >
      {rounded && <rect x="0" y="0" width="1024" height="1024" rx="200" fill="#171c25" />}
      <g fill="#35434e">
        <rect x="121" y="169" width="283" height="686" rx="28" />
        <rect x="620" y="169" width="283" height="686" rx="28" />
        <rect x="376" y="434" width="272" height="156" />
      </g>
      <g fill="#ecece4">
        <rect x="147" y="196" width="94" height="97" rx="4" />
        <rect x="147" y="330" width="94" height="98" rx="4" />
        <rect x="147" y="597" width="94" height="97" rx="4" />
        <rect x="147" y="731" width="94" height="98" rx="4" />
        <rect x="279" y="196" width="101" height="232" rx="4" />
        <rect x="279" y="597" width="101" height="232" rx="4" />
        <rect x="644" y="196" width="100" height="232" rx="4" />
        <rect x="644" y="597" width="100" height="232" rx="4" />
        <rect x="783" y="196" width="94" height="97" rx="4" />
        <rect x="783" y="330" width="94" height="98" rx="4" />
        <rect x="783" y="597" width="94" height="97" rx="4" />
        <rect x="783" y="731" width="94" height="98" rx="4" />
      </g>
      <g fill="#f59a00">
        <rect x="147" y="463" width="94" height="97" rx="4" />
        <rect x="279" y="463" width="465" height="97" rx="4" />
        <rect x="783" y="463" width="94" height="97" rx="4" />
      </g>
    </svg>
  );
}
