import { Shapes } from "lucide-react";

/** Artifacts made in sessions. The list itself comes with artifact support; until then the view is empty. */
export function Artifacts() {
  return (
    <div className="artifacts-view">
      <div className="empty-mark">
        <Shapes size={28} strokeWidth={1.4} />
      </div>
    </div>
  );
}
