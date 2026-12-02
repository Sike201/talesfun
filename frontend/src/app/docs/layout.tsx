import type { Metadata } from "next";

export const metadata: Metadata = {
  title: "Docs — Tales",
  description:
    "How Tales works: bonding-curve launches that graduate into Omnipair Dusk markets with spot, leverage, and borrow on the same pool.",
};

export default function DocsLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
