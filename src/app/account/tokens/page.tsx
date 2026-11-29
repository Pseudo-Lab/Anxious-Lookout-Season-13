import AuthGate from "@/components/research/AuthGate";
import PatManagement from "@/components/auth/PatManagement";
import PatSetup from "@/components/auth/PatSetup";

export default function TokensPage() {
  return (
    <div className="mx-auto max-w-3xl space-y-6">
      <h1 className="text-2xl font-bold text-stone-900">API 토큰</h1>
      <AuthGate><div className="space-y-6"><PatSetup /><PatManagement /></div></AuthGate>
    </div>
  );
}
