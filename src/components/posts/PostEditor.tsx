"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import type { FetchFailure } from "@/lib/api/client";
import { useAuth } from "@/hooks/useAuth";
import { commitPostDraft, discardPostDraft, getPost, getPostDraft, resolvePostMaterials } from "@/lib/posts/api";
import { postErrorMessage } from "@/lib/posts/errors";
import { ignoreHeldEnter, pressOnce } from "@/lib/press";
import type { PublishOutcome } from "@/lib/posts/publish";
import type { Post, PostDraft, PostMaterialSource, PostText } from "@/lib/posts/types";
import { usePublish } from "@/lib/posts/usePublish";
import { EMPTY_TEXT, sameText, textOf, usePostDraft } from "@/lib/posts/usePostDraft";
import { useMutation } from "@/lib/research/hooks";
import { formatDateTime } from "@/lib/research/format";
import { LIMITS } from "@/lib/research/types";
import { isUnchanged, UNCHANGED_NOTE } from "@/lib/research/unchanged";
import { StatusLine, isReason } from "@/components/research/DocumentEditor";
import ErrorNotice from "@/components/research/ErrorNotice";
import { hasVisibleContent } from "@/lib/blocks/projection";
import BodyDiff from "@/components/blocks/BodyDiff";
import PostBodyEditor, { blockProblemText, type BodyProblem } from "@/components/blocks/PostBodyEditor";
import { bufferTarget, clearBodyBuffer, loadBodyBuffer, saveBodyBuffer } from "@/lib/posts/bodyBuffer";
import { Field, inputClass } from "@/components/research/ItemForms";
import Notice from "@/components/research/Notice";
import ArchivedRefs from "./ArchivedRefs";
import DocumentLinks from "./DocumentLinks";
import DraftPreview, { usePreviewRefs } from "./DraftPreview";
import MaterialLinks, { MATERIAL_MAX } from "./MaterialLinks";
import PostMetaDiff from "./PostMetaDiff";
import PublishFailure from "./PublishFailure";
import { PUBLISH_COLORS } from "./publishButton";
import TagInput from "./TagInput";

// #28 글 편집기: 서버 초안 자동 저장 + 명시 저장(새 버전). 초안·버전은 발행본을 바꾸지 않는다.
// #153: 임시저장은 버전으로 저장하고, 발행은 화면의 내용을 저장한 뒤 그 버전을 바로 발행한다. 둘 다 편집기를 연 채로 둔다.
// #31: 주소(slug)는 입력하지 않는다(서버가 첫 저장 때 정함). 바탕이 된 자료를 함께 고른다.
// #44: 요약 입력과 이미지·표지 패널은 없다. 이미지는 본문 도구 막대(이미지 올리기)·붙여넣기·끌어놓기로 넣는다.
//      저장된 요약·표지 값은 화면에 없고 데이터로만 이어진다(편집기가 바꾸지 않는다, 새 글은 빈 요약·표지 없음).
// #32: 본문은 블록 편집기(post-blocks v1)다. 이미지는 imageId로 넣고, 비교는 글자(projection)와 서식·배치를 따로 보인다.

/** 저장 전에 화면에서 확인할 것(서버가 최종 검증). 문제가 없으면 null. */
export function textProblem(v: PostText): string | null {
  if (!v.title.trim() || !hasVisibleContent(v.content)) return "제목과 본문을 모두 입력해야 저장할 수 있습니다.";
  return null;
}

const rejected = (f: FetchFailure | null) => f?.kind === "http" && f.code === "validation_error";

const MOVED_NOTE = "편집을 시작한 뒤 글이 바뀌어 저장하지 않았습니다. 아래 비교를 확인한 뒤 다시 누르세요.";

const sourceMap = (list: PostMaterialSource[]) => Object.fromEntries(list.map((s) => [s.materialId, s.documentIds]));


export default function PostEditor({
  post,
  draft: resumeDraft,
  seed,
  onDraft,
  onSaved,
  onClose,
  onDiscarded,
  onReloadPost,
}: {
  // 기존 글(새 글이면 첫 저장 전까지 null)
  post: Post | null;
  draft: PostDraft | null;
  // 편집기를 열며 넣을 내용(이전 버전으로 되돌리기 등). 초안으로 자동 저장된다.
  seed?: PostText;
  onDraft?: (draft: PostDraft) => void;
  // 저장한 글. 받은 쪽은 post로 다시 넘긴다(편집은 이어진다).
  onSaved: (post: Post) => void;
  onClose?: () => void;
  onDiscarded: () => void;
  // 글을 다시 읽어 post로 넘기고 그 글을 돌려준다. 읽지 못했으면 null
  onReloadPost: () => Promise<Post | null>;
}) {
  const head = post ? textOf(post.latestVersion) : EMPTY_TEXT;
  // 화면의 본문이 계약을 넘어(상한 등) 마지막 유효 본문만 저장된 상태(리뷰 M1), 또는 서버가 새 문서 계약을 요구해 저장을
  // 거절한 상태(#36 리뷰 M1)에서는 저장하지 못한 입력을 이 탭의 메모리에 보관해 두고(bodyBuffer), 화면 이동·뒤로가기 뒤
  // 같은 초안을 다시 열면 되살린다. 새로고침·탭 닫기는 떠날 때 확인으로 막는다(브라우저 저장소에 남기지 않는다).
  const { user, csrfToken } = useAuth();
  const accountId = user?.accountId ?? null;
  const [restored] = useState(() => {
    if (!accountId) return null;
    const target = bufferTarget(resumeDraft?.id, post?.id);
    const b = loadBodyBuffer(accountId, target);
    if (!b) return null;
    // 그 뒤 서버 초안이 바뀌었으면(다른 탭·기기) 오래된 버퍼로 덮지 않는다
    if (b.revision !== (resumeDraft?.revision ?? null)) {
      clearBodyBuffer(accountId, target);
      return null;
    }
    return { target, body: b.editor, input: b.input ?? null };
  });
  const editor = usePostDraft({
    initial: head,
    draft: resumeDraft,
    base: post ? { postId: post.id, basePostVersion: post.version, baseVersionId: post.latestVersion.id } : null,
    onDraft,
    start: restored?.input,
    // 보관한 입력이 실제로 저장되면(화면을 떠난 뒤 늦게 끝난 응답 포함) 같은 내용을 담은 버퍼를 지운다
    onSaved: (d, saved, base) => onSavedRef.current(d, saved, base),
  });
  const { values, status } = editor;
  const stopped = status.kind === "stopped" ? status.failure : null;
  // 모든 변경은 최신 입력에 덧붙인다(렌더 시점 값을 캡처하지 않는다).
  const set = (patch: Partial<PostText>) => editor.update((v) => ({ ...v, ...patch }));
  // 이미지 업로드 중에는 저장·닫기·버리기를 잠근다(완료 결과가 닫힌 편집기나 저장된 버전 밖에 남지 않게).
  const [uploading, setUploading] = useState(false);
  // 본문 문제가 있는 동안 새 버전 저장·닫기를 막는다(리뷰 M1).
  // 이어 쓰던 초안이 닫혔으면(#141) 다시 열 때 찾는 대상과 같게 지금 초안만 본다(처음에는 resumeDraft).
  const buffer = bufferTarget(editor.draft?.id, post?.id);
  const [bodyProblemState, setBodyProblemState] = useState<BodyProblem | null>(null);
  const bodyProblem = bodyProblemState?.error ?? null;
  // #36: 서버가 이 화면보다 새 문서 계약을 요구해 저장을 거절했다. 저장·닫기를 막고 새로고침을 안내한다(입력은 화면과 버퍼에 남는다).
  const upgradeRequired = stopped?.kind === "http" && stopped.code === "post_contract_upgrade_required";
  // 입력 전체를 보관하는 중인지(리뷰 round2 M1). 거절되었거나 되살려 연 입력은 본문 유효성과 상관없이, 그 내용이 실제로
  // 저장된 것을 확인하거나(onSaved) 초안을 명시적으로 버릴 때까지 보관한다. 다시 저장하는 중에 고친 입력도 버퍼에 반영한다.
  const [holdingInput, setHoldingInput] = useState(!!restored?.input);
  if (upgradeRequired && !holdingInput) setHoldingInput(true);
  function onBodyProblem(p: BodyProblem | null) {
    setBodyProblemState(p);
    // 본문만 보관하던 경우에만 본문이 다시 유효해질 때 지운다(입력 전체를 보관 중이면 저장 확인까지 둔다)
    if (!p && accountId && !holdingInput) clearBodyBuffer(accountId, buffer);
  }
  // 문제가 있는 동안 버퍼를 지금 초안(마지막 유효 본문의 자동 저장이 늦게 끝나 revision·ID가 바뀌어도 그 기준)과 지금 입력에 맞춰 둔다
  const draftRevision = editor.draft?.revision ?? null;
  // 이 화면이 버퍼를 둔 대상. 되살려 열었으면 그 대상이다.
  const savedTarget = useRef<string | null>(restored?.target ?? null);
  useEffect(() => {
    if (!accountId || (!bodyProblemState && !holdingInput)) return;
    if (savedTarget.current && savedTarget.current !== buffer) clearBodyBuffer(accountId, savedTarget.current);
    savedTarget.current = buffer;
    saveBodyBuffer(accountId, buffer, { revision: draftRevision, editor: bodyProblemState?.editor ?? null, ...(holdingInput ? { input: values } : {}) });
  }, [accountId, buffer, bodyProblemState, draftRevision, holdingInput, values]);
  // 보관할 것이 없어졌으면(본문 문제 해소, 입력 저장 확인) 이 화면이 둔 버퍼를 지운다
  useEffect(() => {
    if (!accountId || bodyProblemState || holdingInput || !savedTarget.current) return;
    clearBodyBuffer(accountId, savedTarget.current);
    savedTarget.current = null;
  }, [accountId, bodyProblemState, holdingInput]);
  // 저장 성공(늦은 응답 포함): 그 내용과 같은 입력을 담은 버퍼만 지운다. 본문 문제가 있는 버퍼나 그 뒤에 더 고친 입력은 남긴다.
  // 남기는 버퍼가 바로 그 요청의 기준 revision이면(같은 편집기가 보낸 저장) 기준을 저장 결과 revision·초안으로 옮긴다(리뷰 round3 M1).
  // 그래야 다시 열 때 "다른 탭이 바꾼 초안" 검사에 걸려 버려지지 않는다. 기준이 다른 버퍼(다른 탭·기기 변경)는 건드리지 않는다.
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const onSavedRef = useRef<(d: PostDraft, saved: PostText, base: PostDraft | null) => void>(() => {});
  useEffect(() => {
    onSavedRef.current = (d, saved, base) => {
      if (!accountId) return;
      const next = bufferTarget(d.id, post?.id);
      for (const t of new Set([savedTarget.current, bufferTarget(base?.id, post?.id), next])) {
        if (!t) continue;
        const b = loadBodyBuffer(accountId, t);
        if (!b) continue;
        if (b.input && !b.editor && sameText(b.input, saved)) {
          clearBodyBuffer(accountId, t);
          continue;
        }
        if (b.revision !== (base?.revision ?? null)) continue;
        if (t !== next) clearBodyBuffer(accountId, t);
        saveBodyBuffer(accountId, next, { ...b, revision: d.revision });
        if (savedTarget.current === t) savedTarget.current = next;
      }
      if (mounted.current && sameText(saved, editor.values)) setHoldingInput(false);
    };
  });
  useEffect(() => {
    if (!bodyProblem && !upgradeRequired) return;
    // 떠나면 화면의 입력(저장되지 않은 본문)을 잃으므로 브라우저 확인을 띄운다
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [bodyProblem, upgradeRequired]);

  // 바탕이 된 자료(#31 W3). 문서를 연결하면 그 문서가 가리키는 자료를 서버에 물어 선택에 더한다(선택은 언제나 명시 materialIds).
  // 자료를 찾는 동안에도 저장·닫기·버리기를 잠근다(결과가 저장된 버전 밖에 남지 않게).
  const [sources, setSources] = useState<Record<string, string[]>>(() =>
    sourceMap(resumeDraft?.materialSources ?? post?.latestVersion.materialSources ?? [])
  );
  const [resolving, setResolving] = useState(0);
  const [materialNote, setMaterialNote] = useState<React.ReactNode>(null);
  const alive = useRef(true);
  // 자료 찾기 요청 번호와, 자료마다 '뺄 때 이미 보낸 마지막 요청 번호'. 그 요청(과 그 전 요청)의 늦은 응답은 뺀 자료를 다시 넣지 않는다.
  // 뺀 뒤에 새로 연결한 문서의 요청은 번호가 더 커서 그 자료를 다시 담을 수 있다(리뷰 F1).
  const resolveSeq = useRef(0);
  const removedAt = useRef(new Map<string, number>());
  function removeMaterial(id: string) {
    removedAt.current.set(id, resolveSeq.current);
    editor.update((v) => ({ ...v, materialIds: v.materialIds.filter((x) => x !== id) }));
  }
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  async function linkDocuments(next: string[]) {
    const added = next.filter((id) => !values.documentIds.includes(id));
    set({ documentIds: next });
    if (added.length === 0) return;
    setMaterialNote(null);
    if (!csrfToken) {
      setMaterialNote(<p className="text-xs text-amber-800">로그인 상태를 확인하지 못해 연결 문서의 자료를 담지 못했습니다. 필요하면 자료를 직접 추가하세요.</p>);
      return;
    }
    const seq = ++resolveSeq.current;
    setResolving((n) => n + 1);
    const res = await resolvePostMaterials(added, csrfToken);
    if (!alive.current) return;
    setResolving((n) => n - 1);
    if (!res.ok) {
      setMaterialNote(<ErrorNotice failure={res.failure} prefix="연결 문서의 자료를 담지 못했습니다. 필요하면 자료를 직접 추가하세요." describe={postErrorMessage} />);
      return;
    }
    setSources((prev) => {
      const out = { ...prev };
      for (const m of res.data.items) out[m.id] = [...new Set([...(out[m.id] ?? []), ...m.documentIds])];
      return out;
    });
    let full = 0;
    editor.update((v) => {
      const ids = [...v.materialIds];
      // 기다리는 사이 연결을 해제한 문서의 자료와, 이 요청을 보낸 뒤 사람이 뺀 자료는 담지 않는다
      for (const m of res.data.items) {
        if (ids.includes(m.id) || !m.documentIds.some((d) => v.documentIds.includes(d))) continue;
        if ((removedAt.current.get(m.id) ?? 0) >= seq) continue;
        if (ids.length >= MATERIAL_MAX) full++;
        else ids.push(m.id);
      }
      return { ...v, materialIds: ids };
    });
    const notes: string[] = [];
    if (full > 0) notes.push(`자료가 ${MATERIAL_MAX}개를 넘어 ${full}개는 담지 못했습니다. 다른 자료를 뺀 뒤 직접 추가하세요.`);
    if (res.data.excludedArchivedIds.length > 0) notes.push(`보관한 자료 ${res.data.excludedArchivedIds.length}개는 담지 않았습니다.`);
    if (notes.length) setMaterialNote(<p className="text-xs text-amber-800">{notes.join(" ")}</p>);
  }
  const pending = uploading || resolving > 0;
  const { run, busy } = useMutation();
  const publishVersion = usePublish(onReloadPost);
  const [failure, setFailure] = useState<FetchFailure | null>(null);
  const [note, setNote] = useState<string | null>(null);
  // 마지막 임시저장·발행의 결과
  const [done, setDone] = useState<{ number: number; slug?: string } | null>(null);
  const [trouble, setTrouble] = useState<{ outcome: Exclude<PublishOutcome, { kind: "published" }>; savedNumber?: number } | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const previewRefs = usePreviewRefs(previewing && !bodyProblem, values);
  const [comparing, setComparing] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [showServerDiff, setShowServerDiff] = useState(false);

  // 글이 바뀌어 멈춘 자동 저장은 최신 글이 실제로 도착한 뒤(새 base) 다시 시작한다(#22 R16과 같은 규칙).
  const resumeOnReload = useRef(false);
  const postKey = post ? `${post.version}:${post.latestVersion.id}` : "";
  useEffect(() => {
    if (!resumeOnReload.current) return;
    resumeOnReload.current = false;
    editor.resume();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [postKey]);

  const seeded = useRef(false);
  useEffect(() => {
    if (seed && !seeded.current) {
      seeded.current = true;
      editor.setValues(seed);
    }
  }, [seed, editor, post]);

  // 편집을 시작한 기준. 글 version은 발행·발행 취소에도 오르므로(계약) 내용 기준(snapshot ID)과 version을 함께 본다.
  const [startBase, setStartBase] = useState(() =>
    resumeDraft
      ? { version: resumeDraft.basePostVersion, id: resumeDraft.baseVersionId }
      : post
        ? { version: post.version, id: post.latestVersion.id }
        : null
  );
  // 내용 기준이 바뀌었는지(다른 곳의 저장). 발행만 바뀐 경우는 비교 없이 저장한다(commit은 expectedVersion으로 현재 version을 보낸다).
  const contentMoved = !!post && !!startBase && startBase.id !== post.latestVersion.id;
  const baseChanged = !!post && !!startBase && (contentMoved || startBase.version !== post.version);

  const [finishing, setFinishing] = useState<null | "commit" | "publish" | "close" | "discard">(null);
  // action이 true면 편집기가 닫히므로 잠근 채로 둔다
  async function finish(kind: "commit" | "publish" | "close" | "discard", action: () => Promise<boolean>) {
    if (finishing || pending) return;
    setFinishing(kind);
    let closed = false;
    try {
      closed = await action();
    } finally {
      if (!closed) setFinishing(null);
    }
  }

  function clearResult() {
    setFailure(null);
    setNote(null);
    setDone(null);
    setTrouble(null);
  }

  /** 저장된 글을 새 기준으로 삼아 이어 쓴다. */
  function settle(saved: Post) {
    editor.restart(textOf(saved.latestVersion));
    setStartBase({ version: saved.version, id: saved.latestVersion.id });
    setComparing(false);
    onSaved(saved);
  }

  /** 화면의 내용을 버전으로 저장한다(임시저장·발행 공통). 저장하지 않았으면 이유를 알리고 null. */
  async function store(): Promise<{ post: Post; created: boolean } | null> {
    clearResult();
    if (bodyProblem) {
      setNote(`본문을 고친 뒤 저장하세요. ${blockProblemText(bodyProblem)}`);
      return null;
    }
    const problem = textProblem(values);
    if (problem) {
      setNote(problem);
      return null;
    }
    // 고치지 않고 연 이전 내용을 비교한 뒤 저장하는 경우에도 최신 버전과 다른 내용으로 저장되게 한다
    if (contentMoved && comparing && !editor.draft) editor.rebase(head);
    // 입력값 때문에 거절된 자동 저장은 고친 입력으로 다시 보낸다(보관한 자료를 뺀 경우 등)
    if (rejected(stopped)) editor.resume();
    const flushed = await editor.flush();
    if (!flushed.ok) {
      if (post && isReason(flushed.failure ?? null, "base_changed", "post_version")) {
        // 첫 자동 저장 전에 글이 바뀌었다. 최신 글이 오면 입력을 그 위의 초안으로 저장하고 비교를 보인다
        resumeOnReload.current = true;
        const now = await onReloadPost();
        if (now && now.latestVersion.id !== startBase?.id) {
          setComparing(true);
          setNote(MOVED_NOTE);
          return null;
        }
      }
      setNote("초안을 먼저 저장하지 못해 새 버전을 만들지 않았습니다. 위 안내를 확인한 뒤 다시 시도하세요.");
      return null;
    }
    if (contentMoved && !comparing) {
      setComparing(true);
      setNote(MOVED_NOTE);
      return null;
    }
    const d = flushed.draft;
    if (!d) {
      // 최신 버전과 같은 내용이다
      if (!post) return null;
      setStartBase({ version: post.version, id: post.latestVersion.id });
      setComparing(false);
      return { post, created: false };
    }
    const body = post
      ? { expectedDraftRevision: d.revision, expectedVersion: post.version, ...(baseChanged ? { resolvedBaseVersionId: post.latestVersion.id } : {}) }
      : { expectedDraftRevision: d.revision };
    const res = await run(`post-draft:commit:${d.id}:${JSON.stringify(body)}`, (ctx) => commitPostDraft(d.id, body, ctx));
    if (res.ok) {
      const saved = res.data.post;
      settle(saved);
      return { post: saved, created: !isUnchanged(post, saved) };
    }
    // 앞선 저장 요청이 실제로는 반영됐는데 응답만 잃은 경우: 초안이 저장 완료로 닫혀 있으면 그 글에서 이어 간다.
    if (isReason(res.failure, "draft_closed")) {
      const closed = await getPostDraft(d.id);
      if (closed.ok && closed.data.state === "committed" && closed.data.postId) {
        const saved = await getPost(closed.data.postId);
        if (saved.ok) {
          const text = textOf(saved.data.latestVersion);
          if (sameText(text, textOf(d))) {
            settle(saved.data);
            return { post: saved.data, created: true };
          }
          // 다른 탭이 이 초안에 다른 내용을 저장했거나 그 뒤에 또 저장했다. 화면의 내용은 비교한 뒤에만 저장한다
          editor.rebase(text);
          setStartBase((base) => base ?? { version: 0, id: "" });
          onSaved(saved.data);
          setComparing(true);
          setNote(MOVED_NOTE);
          return null;
        }
      }
    }
    setFailure(res.failure);
    if (isReason(res.failure, "base_changed", "post_version", "resource_version")) {
      await onReloadPost();
      setComparing(true);
    }
    return null;
  }

  async function commit(): Promise<boolean> {
    const stored = await store();
    if (stored?.created) setDone({ number: stored.post.latestVersion.number });
    else if (stored) setNote(UNCHANGED_NOTE);
    return false;
  }

  async function publish(): Promise<boolean> {
    const stored = await store();
    if (!stored) return false;
    const version = stored.post.latestVersion;
    const outcome = await publishVersion(stored.post, version.id, { refs: previewRefs.shown });
    if (outcome.kind === "published") {
      setDone({ number: version.number, slug: outcome.slug });
      return false;
    }
    // 펼쳐 둔 미리보기를 지금 상태로 바꿔 보인다. 발행은 사용자가 다시 누른다
    if (outcome.kind === "moved" && previewRefs.shown) {
      if (outcome.refs) previewRefs.show(outcome.refs);
      else await previewRefs.reload();
    }
    setTrouble({ outcome, ...(stored.created ? { savedNumber: version.number } : {}) });
    if (outcome.kind === "moved" && outcome.now && outcome.now.latestVersion.id !== version.id) setComparing(true);
    return false;
  }

  async function discard(): Promise<boolean> {
    clearResult();
    const flushed = await editor.flush();
    const d = flushed.draft;
    // 초안을 버리면 이 탭에 보관한 저장 못 한 본문도 함께 버린다(명시적 폐기)
    if (!d) {
      if (accountId) clearBodyBuffer(accountId, buffer);
      onDiscarded();
      return true;
    }
    const res = await run(`post-draft:discard:${d.id}:${d.revision}`, (ctx) => discardPostDraft(d.id, d.revision, ctx));
    if (res.ok || isReason(res.failure, "draft_closed")) {
      if (accountId) clearBodyBuffer(accountId, buffer);
      onDiscarded();
      return true;
    }
    setFailure(res.failure);
    return false;
  }

  async function close(): Promise<boolean> {
    if (bodyProblem) {
      setNote("저장할 수 없는 본문이 화면에 있어 닫지 않았습니다. 본문을 고치거나 초안을 버리세요.");
      return false;
    }
    const flushed = await editor.flush();
    if (flushed.ok) {
      onClose?.();
      return true;
    }
    setNote("저장되지 않은 입력이 있어 닫지 않았습니다. 자동 저장 안내를 확인하세요.");
    return false;
  }

  const locked = finishing !== null;
  const blocked = busy || locked || pending || !!bodyProblem || upgradeRequired || status.kind === "conflict";
  const confirming = contentMoved && comparing;
  // 연결이 남아 있는 문서만 출처로 보인다(문서를 해제해도 담긴 자료는 직접 빼기 전까지 남는다)
  const linkedSources = Object.fromEntries(
    values.materialIds.map((id) => [id, (sources[id] ?? []).filter((d) => values.documentIds.includes(d))])
  );
  return (
    <div className="space-y-4">
      {/* #119 O1·R1: 안내 문구 없이 버튼 이름(임시저장·발행, #153)과 자동 저장 상태 줄로 드러낸다 */}
      <Field label="제목">
        <input value={values.title} onChange={(e) => set({ title: e.target.value })} maxLength={LIMITS.title} readOnly={locked} className={`${inputClass} read-only:bg-stone-50`} />
      </Field>
      <TagInput tags={values.tags} onChange={(tags) => set({ tags })} readOnly={locked} />
      <PostBodyEditor
        value={values.content}
        onChange={(content) => set({ content })}
        onUploading={setUploading}
        onProblem={onBodyProblem}
        restore={restored?.body ?? null}
        readOnly={locked}
      />
      {/* #119 O6: 바탕이 된 문서·자료는 본문 편집기 아래에 둔다(본문이 화면 위쪽에 오게) */}
      <DocumentLinks ids={values.documentIds} onChange={(documentIds) => void linkDocuments(documentIds)} readOnly={locked} />
      <MaterialLinks
        ids={values.materialIds}
        sources={linkedSources}
        onAdd={(id) => editor.update((v) => (v.materialIds.includes(id) || v.materialIds.length >= MATERIAL_MAX ? v : { ...v, materialIds: [...v.materialIds, id] }))}
        onRemove={removeMaterial}
        notice={
          <>
            {resolving > 0 && (
              <p role="status" className="text-xs text-stone-900">
                연결한 문서의 자료를 찾는 중입니다.
              </p>
            )}
            {materialNote}
          </>
        }
        readOnly={locked}
      />
      {locked && (
        <p role="status" className="text-xs text-stone-900">
          {finishing === "commit" ? "저장하는 중에는 입력을 고칠 수 없습니다." : finishing === "publish" ? "발행하는 중에는 입력을 고칠 수 없습니다." : finishing === "discard" ? "초안을 버리는 중입니다." : "초안을 저장하고 닫는 중입니다."}
        </p>
      )}
      <StatusLine status={status} onRetry={() => void editor.flush()} />
      {restored?.input && status.kind !== "saved" && status.kind !== "clean" && (
        <Notice tone="info">저장하지 못하고 떠났던 입력을 되살렸습니다.</Notice>
      )}
      {uploading && (
        <p role="status" className="text-xs text-stone-900">
          이미지를 올리는 중입니다.
        </p>
      )}

      {status.kind === "conflict" && (
        <Notice tone="warn">
          다른 탭이나 기기에서 이 글의 초안이 바뀌었습니다
          {status.server ? `(서버 초안 ${formatDateTime(status.server.updatedAt)})` : ""}. 자동 저장을 멈췄습니다. 어느 쪽으로 이어 쓸지 고르세요.
          {status.server ? (
            <span className="mt-2 flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => {
                  const server = status.server!;
                  setStartBase({ version: server.basePostVersion, id: server.baseVersionId });
                  editor.takeServer(server);
                }}
                className="font-medium underline hover:no-underline"
              >
                서버 초안 불러오기(지금 입력 버림)
              </button>
              <button type="button" onClick={() => editor.keepMine(status.server!)} className="font-medium underline hover:no-underline">
                지금 입력으로 계속(서버 초안 위에 저장)
              </button>
              <button type="button" onClick={() => setShowServerDiff(!showServerDiff)} className="underline hover:no-underline">
                {showServerDiff ? "차이 닫기" : "차이 보기"}
              </button>
            </span>
          ) : (
            <span className="mt-1 block">서버 초안을 다시 읽지 못했습니다. 새로고침한 뒤 다시 확인하세요. 지금 입력은 화면에 그대로 있습니다.</span>
          )}
        </Notice>
      )}
      {status.kind === "conflict" && status.server && showServerDiff && (
        <div className="space-y-2">
          <PostMetaDiff before={textOf(status.server)} after={values} />
          <BodyDiff before={textOf(status.server).content} after={values.content} beforeTitle={status.server.title} afterTitle={values.title} />
        </div>
      )}

      {stopped && (
        <Notice tone="warn">
          자동 저장을 멈췄습니다. {postErrorMessage(stopped) ?? "초안을 저장하지 못했습니다."} 입력은 이 화면에 그대로 있습니다.{" "}
          {isReason(stopped, "base_changed", "post_version", "resource_version") && (
            <button
              type="button"
              onClick={() => {
                resumeOnReload.current = true;
                void onReloadPost();
              }}
              className="font-medium underline hover:no-underline"
            >
              최신 글을 불러와 계속
            </button>
          )}
          {isReason(stopped, "draft_closed") && (
            <button type="button" onClick={() => editor.resume({ draft: null })} className="font-medium underline hover:no-underline">
              새 초안으로 계속
            </button>
          )}
          {upgradeRequired ? (
            <button type="button" onClick={() => window.location.reload()} className="font-medium underline hover:no-underline">
              새로고침
            </button>
          ) : (
            !isReason(stopped, "base_changed", "post_version", "resource_version", "draft_closed", "archived") && (
              <button type="button" onClick={() => editor.resume()} className="font-medium underline hover:no-underline">
                다시 시도
              </button>
            )
          )}
        </Notice>
      )}

      {(rejected(stopped) || rejected(failure)) && <ArchivedRefs documentIds={values.documentIds} materialIds={values.materialIds} stopped="저장" />}

      {post && contentMoved && (
        <Notice tone="info">
          이 초안을 시작한 뒤 글이 바뀌었습니다(현재 v{post.latestVersion.number}). 저장하기 전에 현재 버전과 비교하세요.{" "}
          <button type="button" onClick={() => setComparing(!comparing)} className="font-medium underline hover:no-underline">
            {comparing ? "비교 닫기" : "현재 버전과 비교"}
          </button>
        </Notice>
      )}
      {post && comparing && (
        <div className="space-y-2 rounded-lg p-3 ring-1 ring-indigo-200">
          <p className="text-xs text-stone-900">현재 글(v{post.latestVersion.number})에서 내 초안으로 바뀌는 내용입니다.</p>
          <PostMetaDiff before={head} after={values} />
          <BodyDiff before={head.content} after={values.content} beforeTitle={head.title} afterTitle={values.title} />
        </div>
      )}

      {note && <p role="alert" className="text-sm text-amber-800">{note}</p>}
      {failure && <ErrorNotice failure={failure} prefix="저장하지 못했습니다." describe={postErrorMessage} />}
      {trouble &&
        (trouble.outcome.kind === "blocked" ? (
          <ArchivedRefs
            documentIds={trouble.outcome.preview.documentIds}
            materialIds={trouble.outcome.preview.materialIds}
            stopped="발행"
            savedNumber={trouble.savedNumber}
            always
          />
        ) : (
          <PublishFailure outcome={trouble.outcome} savedNumber={trouble.savedNumber} />
        ))}
      {done && (
        <Notice tone="success">
          {done.slug === undefined ? "저장했습니다" : "발행했습니다"} · v{done.number}
          {done.slug !== undefined && (
            <>
              {" "}·{" "}
              <Link href={`/posts/${encodeURIComponent(done.slug)}/`} className="font-medium underline hover:no-underline">
                공개 글 보기
              </Link>
            </>
          )}
        </Notice>
      )}

      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={(e) => pressOnce(e, () => void finish("commit", commit))}
          onKeyDown={ignoreHeldEnter}
          disabled={blocked}
          className="rounded-lg border border-indigo-600 px-4 py-2 text-sm font-medium text-indigo-700 hover:bg-indigo-50 disabled:opacity-50"
        >
          {finishing === "commit" ? "저장 중..." : confirming ? "비교했고 이 내용으로 저장" : "임시저장"}
        </button>
        <button
          type="button"
          onClick={(e) => pressOnce(e, () => void finish("publish", publish))}
          onKeyDown={ignoreHeldEnter}
          // 펼친 미리보기에 공개될 문서·자료가 보인 뒤에만 발행한다(DraftPreview도 같은 값으로 그린다)
          disabled={blocked || (previewing && !previewRefs.shown)}
          className={`rounded-lg px-4 py-2 text-sm font-medium disabled:opacity-50 ${PUBLISH_COLORS}`}
        >
          {finishing === "publish" ? "발행 중..." : confirming ? "비교했고 이 내용으로 발행" : post?.publication ? "다시 발행" : "발행"}
        </button>
        <button
          type="button"
          onClick={() => setPreviewing(!previewing)}
          disabled={!!bodyProblem}
          aria-expanded={previewing}
          className="rounded-lg px-3 py-2 text-sm font-medium text-indigo-600 hover:text-indigo-800 disabled:opacity-50"
        >
          {previewing ? "미리보기 닫기" : "미리보기"}
        </button>
        {onClose && (
          <button type="button" onClick={() => void finish("close", close)} disabled={busy || locked || pending || !!bodyProblem || upgradeRequired} className="rounded-lg px-4 py-2 text-sm text-stone-900 hover:bg-stone-100">
            편집 닫기(초안 유지)
          </button>
        )}
        {confirmDiscard ? (
          <span className="ml-auto flex items-center gap-2 rounded-lg bg-red-50 px-3 py-1.5 text-sm ring-1 ring-red-200">
            <span className="text-stone-900">{post ? "초안을 버리고 저장된 글로 돌아갈까요?" : "이 초안을 버릴까요?"}</span>
            <button type="button" onClick={() => void finish("discard", discard)} disabled={busy || locked || pending} className="font-medium text-red-700 underline hover:no-underline">
              초안 버리기
            </button>
            <button type="button" onClick={() => setConfirmDiscard(false)} className="text-stone-900 underline hover:no-underline">
              취소
            </button>
          </span>
        ) : (
          // #119 O5: 버리기는 저장과 떨어뜨리고(오른쪽 끝) 붉은 테두리로 구분한다
          <button
            type="button"
            onClick={() => setConfirmDiscard(true)}
            disabled={busy || locked || pending}
            className="ml-auto rounded-lg border border-red-200 px-3 py-1.5 text-sm text-red-700 hover:bg-red-50 disabled:opacity-50"
          >
            초안 버리기…
          </button>
        )}
      </div>
      {previewing && !bodyProblem && <DraftPreview values={values} refs={previewRefs.shown} post={post} author={user?.login ?? ""} />}
    </div>
  );
}
