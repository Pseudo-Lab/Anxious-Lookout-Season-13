import { Extension, type Editor } from "@tiptap/core";
import { Plugin, PluginKey, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import { ReplaceAroundStep } from "@tiptap/pm/transform";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { IMAGE_MAX_BYTES, IMAGE_TYPES } from "@/lib/posts/api";
import { afterCaption, afterFigure } from "./schema";

// #32 이미지 올리기(고르기·붙여넣기·끌어놓기). 올리는 동안은 문서에 노드를 넣지 않고 그 자리에 표시(decoration)만 둔다.
// 업로드가 끝나면 표시가 옮겨 간 위치에 imageId로 블록을 넣는다(blob/data URL은 저장되지 않는다).
// #142 여러 장이 같은 자리에서 기다리면 올린 순서(order)대로 놓는다. 어느 것이 먼저 끝나도 같다.
// 커서는 올린 뒤 그대로 두었을 때만 새 이미지로 옮긴다(이어 올리면 그 뒤에 놓이게). 사용자가 옮겼거나, 더 나중에 올린 이미지가
// 먼저 들어가 커서를 가져갔으면 건드리지 않는다.

interface Upload {
  id: string;
  order: number;
  pos: number;
  /** 다 올라가면 커서를 이 이미지로 옮길지 */
  follow: boolean;
}
interface Action {
  add?: Upload[];
  remove?: string[];
  /** 커서가 이 순서의 업로드로 갔다. 그보다 먼저 올린 것은 더는 커서를 옮기지 않는다. */
  cursor?: number;
}

export const uploadKey = new PluginKey<Upload[]>("pb-uploads");
let lastOrder = 0;

function placeholder() {
  const el = document.createElement("div");
  el.className = "my-2 rounded-lg bg-stone-100 px-3 py-6 text-center text-sm text-stone-500";
  el.textContent = "이미지를 올리는 중...";
  el.setAttribute("role", "status");
  return el;
}

/** 편집 뒤의 자리. 앞쪽 내용이 지워졌으면 null. 블록 속성만 바뀐 것(폭·대체 텍스트, 새 블록의 id)은 지운 것으로 보지 않는다. */
function track(tr: Transaction, start: number): number | null {
  let pos = start;
  for (const [i, map] of tr.mapping.maps.entries()) {
    const r = map.mapResult(pos, -1);
    if (r.deleted && !(tr.steps[i] instanceof ReplaceAroundStep)) return null;
    pos = r.pos;
  }
  return pos;
}

const uploadsIn = (state: EditorState) => uploadKey.getState(state) ?? [];

/** 진행 중 업로드 표시가 지금 문서의 어디에 있는지(그 사이 지워졌으면 null). */
export const uploadPosition = (state: EditorState, id: string) => uploadsIn(state).find((u) => u.id === id)?.pos ?? null;
export const pendingUploads = (state: EditorState) => uploadsIn(state).length;

/** 지금 선택에서 이미지를 올릴 자리. 설명 칸이거나 이미지·영상을 선택했으면 그 블록 뒤다(#142). */
export const uploadPlace = (state: EditorState) => afterFigure(state.selection) ?? state.selection.from;

/** 한 번에 올리는 이미지들의 자리를 순서대로 잡아 둔다. */
export function startUploads(view: EditorView, ids: string[], at: number) {
  const pos = afterCaption(view.state.doc.resolve(at)) ?? at;
  // 커서와 다른 곳에 끌어놓으면 커서도 그 이미지로 갈 것이므로, 앞서 올리던 것은 커서를 옮기지 않는다
  const cursor = pos === uploadPlace(view.state) ? undefined : lastOrder + 1;
  const add = ids.map((id) => ({ id, order: ++lastOrder, pos, follow: true }));
  view.dispatch(view.state.tr.setMeta(uploadKey, { add, cursor } satisfies Action));
}
export const endUpload = (view: EditorView, id: string) => view.dispatch(view.state.tr.setMeta(uploadKey, { remove: [id] } satisfies Action));

/** 다 올린 이미지를 잡아 둔 자리에 넣는다. 자리가 없어졌으면 false. */
export function insertUpload(editor: Editor, id: string, attrs: { imageId: string; alt: string }): boolean {
  const { doc, selection } = editor.state;
  const uploads = uploadsIn(editor.state);
  const mine = uploads.find((u) => u.id === id);
  if (!mine) return false;
  // 같은 자리에서 기다리던 다른 이미지는 순서에 따라 이 이미지의 앞이나 뒤로 옮긴다.
  // 빈 문단은 이미지로 바뀌므로 문단 안쪽과 바로 양옆을 같은 자리로 본다.
  const $pos = doc.resolve(mine.pos);
  const empty = $pos.parent.isTextblock && $pos.parent.content.size === 0;
  const reach = empty ? 1 : 0;
  const beside = uploads.filter((u) => u !== mine && Math.abs(u.pos - mine.pos) <= reach);
  // 사용자가 그 빈 문단에 돌아와 있으면 문단을 남기고 그 앞에 넣는다
  const at = !mine.follow && empty && selection.$from.parent === $pos.parent ? $pos.before() : mine.pos;
  return editor
    .chain()
    .insertPostImage(attrs, at, mine.follow)
    .command(({ tr }) => {
      if (!mine.follow && selection instanceof TextSelection) {
        // 커서나 선택의 끝이 넣은 자리에 닿아 있어도 이미지 쪽으로 넘어가지 않게 한다
        const from = tr.mapping.map(selection.from, selection.empty ? -1 : 1);
        const to = tr.mapping.map(selection.to, -1);
        const forward = selection.anchor <= selection.head;
        tr.setSelection(TextSelection.between(tr.doc.resolve(forward ? from : to), tr.doc.resolve(forward ? to : from)));
      }
      let image: { start: number; end: number } | null = null;
      tr.mapping.maps.at(-1)?.forEach((_from, _to, start, end) =>
        tr.doc.nodesBetween(start, end, (node, pos) => {
          if (node.type.name === "postImage" && node.attrs.imageId === attrs.imageId && pos >= start) image ??= { start: pos, end: pos + node.nodeSize };
        })
      );
      const { start, end } = image ?? { start: mine.pos, end: mine.pos };
      const add = beside.map((u) => ({ ...u, pos: (u.pos - mine.pos || u.order - mine.order) < 0 ? start : end }));
      const cursor = mine.follow ? mine.order : undefined;
      tr.setMeta(uploadKey, { remove: [id, ...beside.map((u) => u.id)], add, cursor } satisfies Action);
      return true;
    })
    .run();
}

/** 파일 형식·크기 사전 검사(서버도 다시 검사한다). 문제가 없으면 null. */
export function imageFileProblem(f: File): string | null {
  if (!(IMAGE_TYPES as readonly string[]).includes(f.type)) return "PNG, JPEG, WebP 이미지만 올릴 수 있습니다.";
  if (f.size > IMAGE_MAX_BYTES) return "5 MiB 이하 이미지만 올릴 수 있습니다.";
  return null;
}

type OnFiles = (files: File[], pos: number) => void;

// 업로드 처리기는 편집기를 만든 뒤 storage에 연결한다(편집기 생성 시점의 콜백에 묶이지 않게).
export const ImageUploads = Extension.create<object, { onFiles: OnFiles | null }>({
  name: "imageUploads",
  addStorage: () => ({ onFiles: null }),
  addProseMirrorPlugins() {
    const storage = this.storage;
    const onFiles: OnFiles = (files, pos) => storage.onFiles?.(files, pos);
    const images = (list: FileList | null | undefined) => Array.from(list ?? []).filter((f) => f.type.startsWith("image/"));
    return [
      new Plugin<Upload[]>({
        key: uploadKey,
        state: {
          init: () => [],
          apply(tr, uploads, old) {
            const action = tr.getMeta(uploadKey) as Action | undefined;
            if (!action && (uploads.length === 0 || !(tr.docChanged || tr.selectionSet))) return uploads;
            const moved = !action && !tr.selection.eq(old.selection);
            const kept = uploads.flatMap((u) => {
              const pos = action?.remove?.includes(u.id) ? null : track(tr, u.pos);
              return pos === null ? [] : [{ ...u, pos }];
            });
            return [...kept, ...(action?.add ?? [])].map((u) => ({ ...u, follow: u.follow && !moved && u.order >= (action?.cursor ?? 0) }));
          },
        },
        props: {
          decorations: (state) =>
            DecorationSet.create(
              state.doc,
              uploadsIn(state).map((u) => Decoration.widget(u.pos, placeholder, { key: u.id, side: -1 }))
            ),
          handlePaste(view, event) {
            const files = images(event.clipboardData?.files);
            if (files.length === 0) return false;
            onFiles(files, uploadPlace(view.state));
            return true;
          },
          handleDrop(view, event) {
            const files = images(event.dataTransfer?.files);
            if (files.length === 0) return false;
            const at = view.posAtCoords({ left: event.clientX, top: event.clientY });
            onFiles(files, at?.pos ?? uploadPlace(view.state));
            event.preventDefault();
            return true;
          },
        },
      }),
    ];
  },
});

export function setUploadHandler(editor: Editor, onFiles: OnFiles) {
  editor.storage.imageUploads.onFiles = onFiles;
}

declare module "@tiptap/core" {
  interface Storage {
    imageUploads: { onFiles: OnFiles | null };
  }
}
