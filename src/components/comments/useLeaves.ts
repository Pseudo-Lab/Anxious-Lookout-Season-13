import { useMemo } from "react";
import { parseBlockDocument } from "@/lib/blocks/document";
import { leaves, type Leaf } from "@/lib/comments/anchor";

const NONE: Leaf[] = [];

/** 저장된 본문의 글자 노드. 읽지 못하는 본문이면 비어 있다. */
export function useLeaves(content: unknown): Leaf[] {
  return useMemo(() => {
    const parsed = parseBlockDocument(content);
    return parsed.ok ? leaves(parsed.doc) : NONE;
  }, [content]);
}
