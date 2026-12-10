/** Bar sparkline of event counts (no chart library, PLAN §3.2). */
export function Sparkline({
  points,
  label,
  width: W = 96,
  height: H = 24,
}: {
  points: readonly number[];
  label: string;
  width?: number;
  height?: number;
}) {
  const max = Math.max(1, ...points);
  const n = Math.max(1, points.length);
  const bw = W / n;
  return (
    <svg
      className="sparkline"
      width={W}
      height={H}
      viewBox={`0 0 ${String(W)} ${String(H)}`}
      role="img"
      aria-label={label}
    >
      <line className="sparkline-base" x1={0} x2={W} y1={H - 0.5} y2={H - 0.5} />
      {points.map((v, i) => {
        if (v <= 0) return null;
        // At least 2px so a single event is visible next to a big spike.
        const h = Math.max(2, (v / max) * (H - 1));
        return (
          <rect
            key={i}
            x={i * bw + 0.5}
            y={H - 1 - h}
            width={Math.max(1, bw - 1)}
            height={h}
            rx={0.5}
          />
        );
      })}
    </svg>
  );
}
