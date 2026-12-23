import type { PostComment, PostCommentList } from "./types";

/**
 * 쓰기 응답 하나를 목록에 반영한다. 더 새로운 내용을 이미 읽었으면 늦게 온 응답으로 되돌리지 않는다.
 * 이미 있던 댓글이 목록에 없으면 그 사이 삭제된 것이므로 다시 넣지 않는다. 새로 만든 댓글(created)만 추가한다.
 */
export function putComment(list: PostCommentList, comment: PostComment, created = false): PostCommentList {
  const { versionId: id, versionNumber: number } = comment.position;
  const known = list.items.find((c) => c.id === comment.id);
  let items = list.items;
  if (!known) items = created ? [...items, comment] : items;
  else if (known.version <= comment.version) items = items.map((c) => (c === known ? comment : c));
  // 그 사이 새 버전이 저장됐으면 화면이 알 수 있게 한다
  return { latestVersion: number > list.latestVersion.number ? { id, number } : list.latestVersion, items };
}

/**
 * 목록 다시 읽기. read는 읽는 사이 쓰기 응답이 반영돼 결과를 버렸으면 null을 돌려준다. 그 결과에는 다른 곳의 변경이
 * 들어 있었을 수 있으므로, 버리지 않은 결과를 얻을 때까지 다시 읽는다(#139). 읽는 중에 또 부르면 이어서 한 번 더 읽는다.
 * mark는 읽기를 시작하거나 끝낼 때마다 달라진다. 쓰는 사이 목록을 읽었는지 아는 데 쓴다.
 */
export function createReread(read: () => Promise<unknown>): { reread: () => Promise<void>; mark: () => number } {
  let count = 0;
  let wanted = false;
  let running: Promise<void> | null = null;
  const run = async () => {
    try {
      while (wanted) {
        wanted = false;
        count++;
        const kept = await read();
        count++;
        if (kept === null) wanted = true;
      }
    } finally {
      running = null;
    }
  };
  const reread = () => {
    wanted = true;
    return (running ??= run());
  };
  return { reread, mark: () => count };
}
