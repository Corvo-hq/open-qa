import { QA_STATUS } from "@corvo/qa-inspect/vocabulary";

// The report is a standalone DOM renderer; these fixed SVG paths match the
// status vocabulary without bringing React or a network resource into the export.
const paths = {
  clock: '<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',
  dot: '<circle cx="12" cy="12" r="2" fill="currentColor"/>',
  check: '<path d="m5 12 4 4L19 6"/>',
  "circle-x": '<circle cx="12" cy="12" r="10"/><path d="m9 9 6 6m0-6-6 6"/>',
  "circle-help":
    '<circle cx="12" cy="12" r="10"/><path d="M9.1 9a3 3 0 0 1 5.8 1c0 2-3 3-3 3m.1 4h.01"/>',
  "circle-stop": '<circle cx="12" cy="12" r="10"/><rect x="9" y="9" width="6" height="6" rx="1"/>',
  circle: '<circle cx="12" cy="12" r="10"/>',
  "circle-alert": '<circle cx="12" cy="12" r="10"/><path d="M12 8v4m0 4h.01"/>',
} satisfies Record<(typeof QA_STATUS)[keyof typeof QA_STATUS]["icon"], string>;

export function statusIcon(status: (typeof QA_STATUS)[keyof typeof QA_STATUS]) {
  const icon = document.createElement("span");
  icon.className = `status-icon ${status.tone}`;
  icon.setAttribute("aria-hidden", "true");
  icon.innerHTML = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${paths[status.icon]}</svg>`;
  return icon;
}
