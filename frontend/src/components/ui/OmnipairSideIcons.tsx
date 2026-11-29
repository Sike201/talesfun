import { cn } from "@/lib/utils";

/**
 * Omnipair long/short glyphs from their position badges:
 * Long = up-chevron over a dot (green). Short = down-chevron over a dot (red).
 */
export function OmnipairLongIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 2.8c-.58 0-1.15.22-1.58.65L3.7 10.17a1.85 1.85 0 0 0 2.62 2.62L12 7.1l5.68 5.69a1.85 1.85 0 0 0 2.62-2.62l-6.72-6.72A2.24 2.24 0 0 0 12 2.8Z" />
      <circle cx="12" cy="18.4" r="3.1" />
    </svg>
  );
}

export function OmnipairShortIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M12 13.9c.58 0 1.15-.22 1.58-.65l6.72-6.72a1.85 1.85 0 1 0-2.62-2.62L12 9.9 6.32 4.21a1.85 1.85 0 1 0-2.62 2.62l6.72 6.72c.43.43 1 .65 1.58.65Z" />
      <circle cx="12" cy="18.4" r="3.1" />
    </svg>
  );
}

export function OmnipairSideCoin({
  direction,
  className,
  iconClassName,
}: {
  direction: "long" | "short";
  className?: string;
  iconClassName?: string;
}) {
  const Icon = direction === "long" ? OmnipairLongIcon : OmnipairShortIcon;
  return (
    <span
      aria-hidden
      className={cn(
        "grid size-5 shrink-0 place-items-center",
        direction === "long" ? "text-emerald-400" : "text-red-400",
        className
      )}
    >
      <Icon className={cn("size-4", iconClassName)} />
    </span>
  );
}
