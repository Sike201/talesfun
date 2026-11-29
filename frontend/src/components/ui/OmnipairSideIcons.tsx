/** Omnipair beta long icon: up-right arrow (pair with a colored coin). */
export function OmnipairLongIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M17.5 15V6.5H9.00003M17.0714 6.9286L6.50003 17.5"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** Omnipair beta short icon: down-right arrow (pair with a colored coin). */
export function OmnipairShortIcon({ className }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={className}
    >
      <path
        d="M17.5 9V17.5H9.00003M17.0714 17.0714L6.50003 6.5"
        stroke="currentColor"
        strokeWidth="2.25"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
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
  const isLong = direction === "long";
  return (
    <span
      aria-hidden
      className={
        className ??
        `grid size-5 shrink-0 place-items-center rounded-full ${
          isLong ? "bg-emerald-500 text-white" : "bg-red-500 text-white"
        }`
      }
    >
      {isLong ? (
        <OmnipairLongIcon className={iconClassName ?? "size-3"} />
      ) : (
        <OmnipairShortIcon className={iconClassName ?? "size-3"} />
      )}
    </span>
  );
}
