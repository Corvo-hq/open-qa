import { QA_HEALED } from "@corvo/qa-inspect/vocabulary";
import { Check, CircleX, CircleHelp, CircleStop, CircleAlert, Clock, Circle } from "lucide-react";
import { StatusPill, PillIcon } from "@/ui/kit/status-pill";
import type { RunRow } from "./runs-types";
const icons = {
  check: Check,
  "circle-x": CircleX,
  "circle-help": CircleHelp,
  "circle-stop": CircleStop,
  "circle-alert": CircleAlert,
  clock: Clock,
  circle: Circle,
  dot: "dot",
} as const;
export function RunStatus({
  status,
  iconOnly = false,
}: {
  status: RunRow["status"];
  iconOnly?: boolean;
}) {
  return iconOnly ? (
    <PillIcon tone={status.tone} icon={icons[status.icon]} className="size-4.5" />
  ) : (
    <StatusPill tone={status.tone} icon={icons[status.icon]} label={status.word} />
  );
}

export function HealedBadge() {
  return <StatusPill tone={QA_HEALED.tone} icon={icons[QA_HEALED.icon]} label={QA_HEALED.word} />;
}
