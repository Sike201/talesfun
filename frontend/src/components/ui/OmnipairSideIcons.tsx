import { cn } from "@/lib/utils";

/** Official Omnipair glass long/short coins from brand-guidelines (`glass/arrows.png`). */
const LONG_SRC = "/icons/omnipair/long.png";
const SHORT_SRC = "/icons/omnipair/short.png";

export function OmnipairLongIcon({ className }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- static brand asset
    <img
      src={LONG_SRC}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn("object-contain", className)}
    />
  );
}

export function OmnipairShortIcon({ className }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element -- static brand asset
    <img
      src={SHORT_SRC}
      alt=""
      aria-hidden="true"
      draggable={false}
      className={cn("object-contain", className)}
    />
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
        "grid size-6 shrink-0 place-items-center overflow-hidden rounded-full",
        className
      )}
    >
      <Icon className={cn("size-6", iconClassName)} />
    </span>
  );
}
