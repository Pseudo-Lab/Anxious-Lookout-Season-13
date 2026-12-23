import type { PostComment, PostCommentList } from "./types";

/** 쓰기 응답 하나를 목록에 반영한다. 더 새로운 내용을 이미 읽었으면 늦게 온 응답으로 되돌리지 않는다. */
export function putComment(list: PostCommentList, comment: PostComment): PostCommentList {
  const { versionId: id, versionNumber: number } = comment.position;
  const known = list.items.find((c) => c.id === comment.id);
  const items = !known ? [...list.items, comment] : known.version > comment.version ? list.items : list.items.map((c) => (c === known ? comment : c));
  // 그 사이 새 버전이 저장됐으면 화면이 알 수 있게 한다
  return { latestVersion: number > list.latestVersion.number ? { id, number } : list.latestVersion, items };
}

/**
 * 목록 다시 읽기. read는 읽는 사이 쓰기 응답이 반영돼 결과를 버렸으면 null을 돌려준다. 그 결과에는 다른 곳의 변경이
 * 들어 있었을 수 있으므로, 버리지 않은 결과를 얻을 때까지 다시 읽는다(#139). 읽는 중에 또 부르면 이어서 한 번 더 읽는다.
 */
export function createReread(read: () => Promise<unknown>): () => Promise<void> {
  let wanted = false;
  let running: Promise<void> | null = null;
  const run = async () => {
    try {
      while (wanted) {
        wanted = false;
        if ((await read()) === null) wanted = true;
      }
    } finally {
      running = null;
    }
  };
  return () => {
    wanted = true;
    return (running ??= run());
  };
}
