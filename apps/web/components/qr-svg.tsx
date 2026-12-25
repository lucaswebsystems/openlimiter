import type { QrMatrix } from "@/lib/qr";

/** Modules of light margin around the symbol. Four is the published minimum. */
const QUIET_ZONE = 4;

/** Scanners need dark modules on light in both themes. Join adjacent modules
 * so the server sends one rectangle per run in the inline path. */
export function QrSvg({ matrix, label }: { matrix: QrMatrix; label: string }) {
  const parts: string[] = [];
  matrix.modules.forEach((line, row) => {
    for (let column = 0; column < line.length; column++) {
      if (!line[column]) continue;
      const start = column;
      while (line[column + 1]) column++;
      const width = column - start + 1;
      parts.push(`M${start + QUIET_ZONE} ${row + QUIET_ZONE}h${width}v1h-${width}z`);
    }
  });
  const span = matrix.size + QUIET_ZONE * 2;
  return (
    <svg
      viewBox={`0 0 ${span} ${span}`}
      role="img"
      aria-label={label}
      shapeRendering="crispEdges"
      className="block h-auto w-full"
    >
      <rect x="0" y="0" width={span} height={span} fill="#ffffff" />
      <path d={parts.join("")} fill="#000000" />
    </svg>
  );
}
