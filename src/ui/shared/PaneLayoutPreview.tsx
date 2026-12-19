import type { PaneLayoutMode } from "../../contracts";

/** Shared by first run and Settings. Focus swaps the list for the reader in place. */
export function PaneLayoutPreview({ mode, zoom }: { mode: PaneLayoutMode; zoom: number }) {
  const focus = mode === "two_pane";
  return (
    <span className={`hearth-pane-layout-wireframe is-${mode}`} aria-hidden="true">
      <span className="hearth-wf-sidebar"><i /><i /><i /></span>
      <span className="hearth-wf-list">
        <i className="is-active" />
        <i />
        <i />
        {focus && <i />}
      </span>
      <span className={`hearth-wf-reader ${focus ? "is-focused" : "is-condensed"}`}>
        {focus && <span className="hearth-wf-zoom-tag tabular">{zoom}%</span>}
        <span
          className="hearth-wf-doc-head"
          style={focus ? {
            transform: `scale(${Math.min(1.24, zoom / 100)})`,
            transformOrigin: "left center",
          } : undefined}
        />
        <span className="hearth-wf-doc-line" />
        <span className="hearth-wf-doc-line is-short" />
      </span>
    </span>
  );
}
