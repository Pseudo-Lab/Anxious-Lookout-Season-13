import { postErrorMessage } from "@/lib/posts/errors";
import type { PublishOutcome } from "@/lib/posts/publish";
import ErrorNotice from "@/components/research/ErrorNotice";
import Notice from "@/components/research/Notice";

/** 발행은 못 했어도 저장은 됐으면 먼저 알린다. */
export const savedText = (savedNumber?: number) => (savedNumber === undefined ? "" : `저장은 했습니다(v${savedNumber}). `);

/** 발행하지 못한 이유(#153 F3). savedNumber: 이번에 누른 발행이 저장까지는 마친 버전. */
export default function PublishFailure({ outcome, savedNumber }: { outcome: Extract<PublishOutcome, { kind: "moved" | "failed" }>; savedNumber?: number }) {
  const saved = savedText(savedNumber);
  if (outcome.kind === "failed")
    return <ErrorNotice failure={outcome.failure} prefix={`${saved}${outcome.uncertain ? "발행됐는지 확인하지 못했습니다." : "발행하지 못했습니다."}`} describe={postErrorMessage} />;
  return (
    <Notice tone="warn">
      {saved}
      {outcome.now
        ? "그사이 글이나 연결한 문서·자료가 바뀌어 발행하지 않았습니다. 바뀐 상태를 확인한 뒤 다시 발행하세요."
        : "그사이 글이 바뀌어 발행하지 않았습니다. 최신 상태는 불러오지 못했습니다. 잠시 뒤 다시 시도하세요."}
    </Notice>
  );
}
