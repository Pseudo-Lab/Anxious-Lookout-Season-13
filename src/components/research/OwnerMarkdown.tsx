"use client";

import { AttachmentReferences } from "@/components/research/AttachmentLink";
import SafeMarkdown from "@/components/research/SafeMarkdown";

/** 소유자만 보는 자료·문서 본문. 첨부 참조(#106)를 누를 수 있다. 공개 화면은 SafeMarkdown을 그대로 쓴다. */
export default function OwnerMarkdown({ content, ownImages }: { content: string; ownImages?: boolean }) {
  return (
    <AttachmentReferences content={content}>
      <SafeMarkdown content={content} ownImages={ownImages} />
    </AttachmentReferences>
  );
}
