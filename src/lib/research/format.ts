const dateTime = new Intl.DateTimeFormat("ko-KR", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

export function formatDateTime(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : dateTime.format(d);
}

// <input type="datetime-local"> 값(로컬 시각) ↔ RFC3339 UTC
export function toLocalInput(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const local = new Date(d.getTime() - d.getTimezoneOffset() * 60_000);
  return local.toISOString().slice(0, 16);
}

/** saved: 저장된 시각. 입력 칸은 분까지만 담으므로, 칸을 바꾸지 않았으면 초까지 저장된 그대로 돌려준다(#141). */
export function fromLocalInput(value: string, saved?: string): string | null {
  if (!value) return null;
  if (saved && value === toLocalInput(saved)) return saved;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** 보이는 도메인(#119 F3): 앞의 "www."는 뺀다. */
export function displayHost(url: string): string {
  return hostOf(url).replace(/^www\./i, "");
}
