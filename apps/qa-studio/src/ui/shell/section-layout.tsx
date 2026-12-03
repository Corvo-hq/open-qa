import { SettingsSubnav } from "../kit/settings-subnav";

export function SectionLayout({
  label,
  items,
  children,
}: React.ComponentProps<typeof SettingsSubnav> & { children: React.ReactNode }) {
  return (
    <div className="flex flex-col gap-x-8 md:flex-row md:items-start">
      <SettingsSubnav label={label} items={items} className="py-4 md:pt-6" />
      <div className="max-w-180 min-w-0 flex-1">{children}</div>
    </div>
  );
}
