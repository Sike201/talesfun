"use client";

import { FC, ReactNode, useMemo } from "react";
import {
  ConnectionProvider,
  WalletProvider,
} from "@solana/wallet-adapter-react";
import { WalletModalProvider } from "@solana/wallet-adapter-react-ui";

interface Props {
  children: ReactNode;
  /** Same-origin `/api/rpc`. Must not be an upstream URL that contains an API key. */
  endpoint: string;
}

const WalletContextProvider: FC<Props> = ({ children, endpoint }) => {
  const wallets = useMemo(() => [], []);
  const config = useMemo(
    () => ({
      commitment: "confirmed" as const,
      // A 429 must not immediately fire another request. The public cluster
      // websocket is not used; log subscriptions cannot carry the server RPC key.
      disableRetryOnRateLimit: true,
    }),
    []
  );

  return (
    <ConnectionProvider endpoint={endpoint} config={config}>
      <WalletProvider wallets={wallets} autoConnect>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
};

export default WalletContextProvider;
