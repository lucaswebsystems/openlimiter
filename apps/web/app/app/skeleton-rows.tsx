export function SkeletonRows({ count = 4 }: { count?: number }) {
  return (
    <div aria-hidden="true" className="ol-telemetry-table">
      {Array.from({ length: count }, (_unused, index) => (
        <div
          key={"row-skeleton" + String(index)}
          className="ol-row-skeleton"
        >
          <div className="ol-row-skeleton-identity">
            <span className="ol-skeleton block h-8 w-8" />
            <span className="space-y-2">
              <span className="ol-skeleton block h-3 w-24" />
              <span className="ol-skeleton block h-2 w-16" />
            </span>
          </div>
          <div className="ol-row-skeleton-windows">
            {[0, 1].map((window) => (
              <span key={"window-skeleton" + String(window)} className="space-y-2">
                <span className="ol-skeleton block h-2.5 w-20" />
                <span className="ol-skeleton block h-3 w-16" />
                <span className="ol-skeleton block h-1.5 w-full" />
              </span>
            ))}
          </div>
        </div>
      ))}
    </div>
  );
}
