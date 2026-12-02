import { createContext, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';

type AgyApiConnectionState = {
  usingApiConnection: boolean;
  setUsingApiConnection: (value: boolean) => void;
};

const AgyApiConnectionContext = createContext<AgyApiConnectionState | null>(null);

/** Mounted by project-workspace to share the chat's AGY connection mode with plugin settings. */
export function AgyApiConnectionProvider({ children }: { children: ReactNode }) {
  // The active chat reports its connection mode so both chat and settings can enforce native-only options.
  const [usingApiConnection, setUsingApiConnection] = useState(false);
  const value = useMemo(() => ({ usingApiConnection, setUsingApiConnection }), [usingApiConnection]);

  return <AgyApiConnectionContext.Provider value={value}>{children}</AgyApiConnectionContext.Provider>;
}

export function useAgyApiConnection() {
  const context = useContext(AgyApiConnectionContext);
  if (!context) {
    throw new Error('useAgyApiConnection must be used within an AgyApiConnectionProvider');
  }
  return context;
}
