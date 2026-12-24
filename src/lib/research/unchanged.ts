// #141 저장할 내용이 최신 버전과 모두 같으면 서버는 새 버전을 만들지 않고 저장 전과 같은 최신 버전을 돌려준다.

interface Versioned {
  latestVersion: { id: string };
}

export const UNCHANGED_NOTE = "바뀐 내용이 없어 새 버전을 만들지 않았습니다.";

/** 저장 응답(after)이 새 버전을 만들지 않았는지. before는 expectedVersion을 보낸 저장 전 항목(새로 만들면 null). */
export const isUnchanged = (before: Versioned | null, after: Versioned) => before?.latestVersion.id === after.latestVersion.id;
