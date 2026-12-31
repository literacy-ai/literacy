import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api";

export const REPO_URL = "https://github.com/literacy-ai/literacy";

type Cfg = {
  oidc: { label: string; google: boolean } | null;
  desktopSignIn?: boolean;
  mobileSignIn?: boolean;
  devLogin: boolean;
  autoLogin: boolean;
  demo: boolean;
  /** The demo: how long a visitor's sandbox lasts. */
  demoHours?: number;
};

export function useAuthConfig() {
  return useQuery({ queryKey: ["auth-config"], queryFn: () => api<Cfg>("/auth/config"), staleTime: 60_000 });
}

export function DemoBanner() {
  const { data } = useAuthConfig();
  if (!data?.demo) return null;
  return (
    <div className="lit-demo-banner">
      <span>
        Your private demo. Only you can see it, and it's deleted {data.demoHours} hours after you started.
      </span>
      <a href={REPO_URL} target="_blank" rel="noreferrer">
        Run your own →
      </a>
    </div>
  );
}
