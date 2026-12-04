import type { Metadata } from "next";
import { headers } from "next/headers";
import "@solana/wallet-adapter-react-ui/styles.css";
import "./globals.css";
import WalletContextProvider from "@/context/WalletContextProvider";
import { publicHttpRpcEndpoint } from "@/lib/publicRpcEndpoint";
import Navbar from "@/components/layout/Navbar";
import SiteFooter from "@/components/layout/SiteFooter";
import HomeBodyClass from "@/components/landing/HomeBodyClass";
import { Analytics } from "@vercel/analytics/next";
import { Toaster } from "react-hot-toast";
import { cn } from "@/lib/utils";
import { geist, fraunces } from "@/lib/fonts";

export const metadata: Metadata = {
  title: "tales.fun: Launch tokens with leverage",
  description:
    "Bonding curve launches that graduate into Omnipair. Long or short any graduated token.",
  icons: {
    icon: "/tales-mark.png",
    shortcut: "/tales-mark.png",
    apple: "/tales-mark.png",
  },
};

export default async function RootLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const h = await headers();
  const endpoint = publicHttpRpcEndpoint(
    h.get("x-forwarded-host") ?? h.get("host"),
    h.get("x-forwarded-proto")
  );

  return (
    <html lang="en" className={cn(geist.variable, fraunces.variable, "dark")} style={{ backgroundColor: "#0a0a0a" }}>
      <body className={cn(geist.className, "antialiased bg-[#0a0a0a] text-white")} style={{ backgroundColor: "#0a0a0a" }}>
        <WalletContextProvider endpoint={endpoint}>
          <HomeBodyClass />
          <Navbar />
          <main className="flex min-h-screen flex-col">
            <div className="flex-1">{children}</div>
            <div className="mt-auto">
              <SiteFooter />
            </div>
          </main>
          <Toaster
            position="bottom-right"
            toastOptions={{
              style: {
                background: "oklch(0.21 0.004 62)",
                color: "oklch(0.985 0.002 75)",
                border: "1px solid oklch(1 0 0 / 10%)",
                borderRadius: "12px",
                fontSize: "13px",
                fontWeight: 500,
              },
              success: {
                iconTheme: { primary: "#4ade80", secondary: "#ffffff" },
              },
            }}
          />
          <Analytics />
        </WalletContextProvider>
      </body>
    </html>
  );
}
