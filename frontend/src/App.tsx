import { useEffect } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

import { LoginScreen } from "./components/LoginScreen";
import { PosLayout } from "./components/PosLayout";
import { initOfflineSyncRuntime } from "./lib/offline/syncEngine";
import { usePosStore } from "./store/usePosStore";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 10_000,
      refetchOnWindowFocus: false,
    },
  },
});

function PosRoot() {
  const token = usePosStore((s) => s.token);
  const user = usePosStore((s) => s.user);
  const darkMode = usePosStore((s) => s.darkMode);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", darkMode);
  }, [darkMode]);

  useEffect(() => {
    return initOfflineSyncRuntime(queryClient);
  }, []);

  if (!token || !user) {
    return <LoginScreen />;
  }
  return <PosLayout />;
}

export default function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <PosRoot />
    </QueryClientProvider>
  );
}
