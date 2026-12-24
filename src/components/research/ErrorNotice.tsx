import Link from "next/link";
import { usePathname } from "next/navigation";
import { describeFailure, type FetchFailure } from "@/lib/api/client";
import { researchErrorMessage } from "@/lib/research/api";
import { DETAIL_PATH } from "@/lib/routes";
import Notice from "@/components/research/Notice";

const ITEM_LABELS = { document: "문서", post: "글", material: "자료" } as const;

// 계약 오류 코드는 안내 문구로, 그 밖의 실패(네트워크·비JSON 등)는 일반 설명으로 표시한다.
// describe: 화면 고유 문구(예: #28 글). null이면 공통 문구를 쓴다.
export default function ErrorNotice({
  failure,
  prefix,
  describe = researchErrorMessage,
}: {
  failure: FetchFailure;
  prefix?: string;
  describe?: (failure: FetchFailure) => string | null;
}) {
  const message = describe(failure) ?? describeFailure(failure);
  const tone = failure.kind === "http" && failure.code === "policy_pending" ? "warn" : "error";
  const path = usePathname();
  // 고칠 항목이 지금 보고 있는 화면이면 링크를 붙이지 않는다.
  const item = failure.kind === "http" && failure.item && !path?.split("/").includes(failure.item.id) ? failure.item : null;
  const fields = failure.kind === "http" ? failure.fields : undefined;
  return (
    <Notice tone={tone}>
      {prefix && <span className="font-medium">{prefix} </span>}
      {message}
      {item && (
        <>
          {" "}
          <Link href={DETAIL_PATH[item.type](item.id)} className="font-medium underline hover:no-underline">
            고칠 {ITEM_LABELS[item.type]} 열기
          </Link>
        </>
      )}
      {fields && (
        <span className="mt-1 block">
          {fields.map((f) => (
            <span key={f.path} className="block text-xs">
              {f.path}: {f.message}
            </span>
          ))}
        </span>
      )}
    </Notice>
  );
}
