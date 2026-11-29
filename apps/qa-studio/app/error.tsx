"use client";
import { LoadError } from "@/ui/kit/load-error";
export default function ErrorPage({ reset }: { reset: () => void }) {
  return (
    <main id="main" className="p-8">
      <LoadError message="Couldn't load this page. Studio is unavailable." onRetry={reset} />
    </main>
  );
}
