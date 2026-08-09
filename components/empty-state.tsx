import { cn } from "@/lib/utils";

// Intentionally local, matching the GitHub and Argo CD plugins: a full-region
// centered zero state, unlike vendored empty-state's inline hint or
// dashed-border box.
export function EmptyState({
  message,
  className,
}: {
  message: string;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex flex-col items-center justify-center gap-1 px-6 py-12 text-center",
        className,
      )}
    >
      <p className="max-w-md text-sm text-muted-foreground">{message}</p>
    </div>
  );
}
