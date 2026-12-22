// #137 글 본문 댓글(api-contracts/issue137-post-comments-v1.md 3절). 글 주인만 읽고 쓴다. 공개 응답에는 없다.
import type { Point } from "./anchor";

export type CommentAuthor = "human" | "agent";

export interface CommentReply {
  id: string;
  author: CommentAuthor;
  body: string;
  createdAt: string;
  updatedAt: string;
}
export interface PostComment {
  id: string;
  postId: string;
  // 댓글 자체의 버전(글 버전과 무관)
  version: number;
  state: "open" | "resolved";
  body: string;
  createdAt: string;
  updatedAt: string;
  // 단 당시. 바뀌지 않는다
  anchor: { versionId: string; versionNumber: number; start: Point; end: Point; quote: string };
  // 최신 저장 버전 기준. same이면 start·end가 있고, changed면 남은 블록만 안다
  position: { versionId: string; versionNumber: number } & (
    | { state: "same"; start: Point; end: Point; blockIds: string[] }
    | { state: "changed" | "missing"; start: null; end: null; blockIds: string[] }
  );
  resolved: { at: string; by: CommentAuthor; versionId: string | null; versionNumber: number | null } | null;
  replies: CommentReply[];
}
export interface PostCommentList {
  latestVersion: { id: string; number: number };
  items: PostComment[];
}

/** 계약 5절 상한(코드 포인트) */
export const COMMENT_LIMITS = { body: 2000, quote: 5000, blocks: 200 } as const;
