import { SectionHeader } from "../kit/section-header";
import { cn } from "../utils";

export function DesignSection({
  id,
  title,
  meta,
  children,
}: Readonly<{
  id: string;
  title: string;
  meta?: React.ReactNode;
  children: React.ReactNode;
}>) {
  return (
    <section aria-labelledby={id} className="flex flex-col gap-4">
      <SectionHeader id={id} title={title} meta={meta} />
      {children}
    </section>
  );
}

/** One component's specimens, under a hairline. */
export function SpecimenGroup({
  title,
  note,
  className,
  children,
}: Readonly<{
  title: string;
  note?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}>) {
  return (
    <div className={cn("border-hairline flex flex-col gap-4 border-t pt-4", className)}>
      <div className="flex flex-col gap-0.5">
        <h3 className="text-body text-fg font-semibold">{title}</h3>
        {note && <p className="text-small text-fg-3">{note}</p>}
      </div>
      {children}
    </div>
  );
}

export function Specimen({
  caption,
  className,
  children,
}: Readonly<{
  caption: string;
  className?: string;
  children: React.ReactNode;
}>) {
  return (
    <figure className={cn("m-0 flex min-w-0 flex-col gap-2", className)}>
      <div className="flex min-h-8 flex-wrap items-center gap-3">{children}</div>
      <figcaption className="text-caption text-fg-3">{caption}</figcaption>
    </figure>
  );
}

export function SpecimenRow({
  className,
  children,
}: Readonly<{ className?: string; children: React.ReactNode }>) {
  return (
    <div className={cn("flex flex-wrap items-start gap-x-8 gap-y-5", className)}>{children}</div>
  );
}
