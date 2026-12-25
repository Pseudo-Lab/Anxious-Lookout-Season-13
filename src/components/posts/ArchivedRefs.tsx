"use client";

import Link from "next/link";
import { getDocument, getMaterial } from "@/lib/research/api";
import { useLoad } from "@/lib/research/hooks";
import { DETAIL_PATH } from "@/lib/routes";
import Notice from "@/components/research/Notice";
import { savedText } from "./PublishFailure";

type Archived = { type: "document" | "material"; id: string; title: string };

async function findArchived(documentIds: string[], materialIds: string[]): Promise<Archived[]> {
  const docs = documentIds.map(async (id) => ({ type: "document" as const, id, r: await getDocument(id) }));
  const mats = materialIds.map(async (id) => ({ type: "material" as const, id, r: await getMaterial(id) }));
  return (await Promise.all([...docs, ...mats])).flatMap(({ type, id, r }) => (r.ok && r.data.archived ? [{ type, id, title: r.data.title }] : []));
}

/**
 * 연결된 것 가운데 보관한 문서·자료(#153 F3). 서버는 이것이 있으면 저장과 발행을 거절하지만 무엇인지는 알려 주지 않는다.
 * stopped: 하지 못한 일. savedNumber: 발행은 못 했지만 이번에 저장한 버전.
 * always: 찾는 중이거나 찾지 못해도(조회 실패 등) 이유는 알린다.
 */
export default function ArchivedRefs({
  documentIds,
  materialIds,
  stopped,
  savedNumber,
  always = false,
}: {
  documentIds: string[];
  materialIds: string[];
  stopped: "저장" | "발행";
  savedNumber?: number;
  always?: boolean;
}) {
  const { result } = useLoad(`archived-refs:${documentIds.join()}|${materialIds.join()}`, async () => ({
    ok: true as const,
    status: 200,
    data: await findArchived(documentIds, materialIds),
  }));
  const items = result?.ok ? result.data : [];
  if (items.length === 0 && !always) return null;
  return (
    <Notice tone="warn">
      {savedText(savedNumber)}보관한 문서·자료가 연결되어 있어 {stopped}하지 못했습니다. 글의 연결에서 빼고 다시 {stopped}하세요.
      {items.map((x) => (
        <span key={x.id} className="mt-1 block">
          {x.type === "document" ? "문서" : "자료"}{" "}
          <Link href={DETAIL_PATH[x.type](x.id)} className="font-medium underline hover:no-underline">
            {x.title || "(제목 없음)"}
          </Link>
        </span>
      ))}
    </Notice>
  );
}
