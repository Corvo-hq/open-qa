import { studioUrl } from "./urls";
export const SETTINGS_PAGES = [
  {
    id: "config",
    label: "Configuration",
    title: "Config and targets",
    description: "Current values and their sources",
  },
  {
    id: "environment",
    label: "Secrets & environment variables",
    title: "Secrets & environment variables",
    description: "Configuration presence and saved checks",
  },
  {
    id: "runtime",
    label: "Runtime",
    title: "Runtime & stage",
    description: "CLI defaults, supported capabilities and saved checks",
  },
  {
    id: "resources",
    label: "Resources",
    title: "Resources",
    description: "Test account pools, lease holders, account health and spend",
  },
] as const;
export function settingsItems(projectId: string, active?: string) {
  return SETTINGS_PAGES.map((page) => ({
    href: studioUrl(projectId, "settings", page.id),
    label: page.label,
    active: page.id === active,
  }));
}
