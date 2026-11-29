import type { Metadata } from "next";
import StatusPanel from "./StatusPanel";
import StatusGate from "./StatusGate";

export const metadata: Metadata = {
  title: "서비스 상태",
};

export default function StatusPage() {
  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="mb-6 text-2xl font-bold text-stone-900">서비스 상태</h1>
      <StatusGate>
        <StatusPanel />
      </StatusGate>
    </div>
  );
}
