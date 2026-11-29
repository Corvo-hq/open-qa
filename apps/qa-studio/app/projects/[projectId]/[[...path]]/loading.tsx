import { SkeletonRows, StillLoading } from "@/ui/kit/skeleton";

export default function Loading() {
  return (
    <div className="py-8" role="status" aria-busy="true" aria-label="Loading page">
      <SkeletonRows count={3} />
      <StillLoading />
    </div>
  );
}
