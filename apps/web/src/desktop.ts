import { useEffect, useState } from "react";

/** Bridge the Electron preload exposes; absent when the UI runs in a browser. */
export interface DesktopBridge {
  platform: string;
  updateReady?: () => Promise<string | null>;
  onUpdateReady?: (cb: (version: string | null) => void) => () => void;
  installUpdate?: () => Promise<void>;
  setAttention?: (count: number) => void;
  focus?: () => void;
}

export const desktop = (window as unknown as { somnioDesktop?: DesktopBridge }).somnioDesktop;

/** Version of a downloaded update waiting for a restart, or null. */
export function useUpdateReady(): string | null {
  const [version, setVersion] = useState<string | null>(null);
  useEffect(() => {
    if (!desktop?.onUpdateReady) return;
    const off = desktop.onUpdateReady(setVersion);
    void desktop.updateReady?.().then((v) => v && setVersion(v), () => {});
    return off;
  }, []);
  return version;
}
