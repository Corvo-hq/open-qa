import { EmptyState } from "@/ui/kit/empty-state";
export default function NotFound() {
  return (
    <main id="main">
      <EmptyState
        headingLevel={1}
        title="Page not available."
        hint="Open Studio from the CLI to return to your project."
      />
    </main>
  );
}
