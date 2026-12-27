"use client";

import { createContext, Fragment, useContext, useMemo, type CSSProperties, type ReactNode } from "react";
import { parseBlockDocument } from "@/lib/blocks/document";
import { clampImageWidth, ptToPx, type Align, type Block, type CodeBlock, type FlowBlock, type HeadingBlock, type ListBlock, type Mark, type Run, type TableBlock } from "@/lib/blocks/types";
import { CELL_BG_CLASS, CELL_TEXT_COLOR_CLASS, cellBackgroundStyle, cellTextColorStyle, textColorStyle, TEXT_COLOR_CLASS } from "@/lib/blocks/userColor";
import { ownImageUrl } from "@/lib/posts/api";
import { headingAnchor } from "@/lib/blocks/toc";
import { leaves, segmentsByLeaf, splitText, type AnchoredComment, type Segment } from "@/lib/comments/anchor";
import { LEAF_ATTR } from "@/lib/comments/selection";
import ScrollBox from "@/components/research/ScrollBox";
import YouTubeCard from "./YouTubeCard";

// #32 공개·미리보기 renderer(post-blocks v1). 서버가 준 문서도 같은 검사(parseBlockDocument)를 거친 뒤에만 그린다.
// - 모든 글자는 React 텍스트 노드다(HTML 문자열을 넣지 않는다). run의 LF는 <br>.
// - DOM 속성은 검증된 값으로 직접 만든다: 색·배경은 #RRGGBB, 정렬은 enum, 이미지 주소는 imageId로 만든 자체 주소뿐.
// - 링크는 계약 정책을 통과한 값만 있고, 외부 링크는 새 창 + noopener noreferrer nofollow ugc.
// - YouTube는 누르기 전에는 외부 요청이 없는 카드다.
// - #36: 글자 크기는 pt*4/3 px(10..36pt로 제한), 이미지 폭은 부모 폭의 10..100%, 표 열 폭 가중치는 고정 표 배치의 열 %.
// - 검사에 실패하거나 모르는 schemaVersion이면 내용을 그리지 않고 오류를 보인다.
// - #137: 댓글 표시는 comments를 넘긴 화면(글 주인의 글 화면)에서만 켠다. 넘기지 않으면(공개 글·발행 미리보기) DOM이 전과 같다.

/** 본문에 표시할 댓글. 겹치는 곳을 누르면 그 자리의 댓글 id를 모두 알려 준다. */
export interface CommentMarks {
  items: readonly AnchoredComment[];
  /** 지금 열려 있는 댓글 */
  activeIds?: readonly string[];
  onOpen: (ids: string[]) => void;
}
interface MarkContext {
  segments: Map<string, Segment[]>;
  activeIds: readonly string[];
  onOpen: (ids: string[]) => void;
}
const CommentContext = createContext<MarkContext | null>(null);

const NO_SEGMENTS: Segment[] = [];
const NO_IDS: readonly string[] = [];
/** 표시된 글자 안에서 드래그해 고르면 마우스를 놓을 때도 click이 온다. 고르는 중이면 기존 댓글을 열지 않는다. */
const isDragEnd = () => window.getSelection()?.isCollapsed === false;

/** 글자 노드(leaf) 요소에 붙일 속성과 표시 구간. 댓글이 꺼진 화면에서는 아무것도 붙이지 않는다. */
function useLeaf(id: string) {
  const ctx = useContext(CommentContext);
  return { attrs: ctx ? { [LEAF_ATTR]: id } : undefined, segments: ctx?.segments.get(id) ?? NO_SEGMENTS };
}

/**
 * 댓글 범위 끝에 두는 버튼: 키보드·스크린 리더로 댓글을 열고, 댓글 모음에서 본문으로 올 때 초점을 받는다.
 * 글자를 넣지 않는다(selection.ts가 세는 본문 글자 수가 달라지지 않게).
 */
function CommentButton({ ids }: { ids: string[] }) {
  const ctx = useContext(CommentContext);
  if (!ctx || ids.length === 0) return null;
  return (
    <button
      type="button"
      className="comment-button"
      data-comment-end={ids.join(" ")}
      aria-label={ids.length > 1 ? `댓글 ${ids.length}개 열기` : "댓글 열기"}
      onClick={() => ctx.onOpen(ids)}
    >
      <svg viewBox="0 0 16 16" aria-hidden="true">
        <path d="M3 2h10a2 2 0 0 1 2 2v5a2 2 0 0 1-2 2H8l-4 3.5V11H3a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2z" fill="currentColor" />
      </svg>
    </button>
  );
}

/**
 * 글자 조각. 표시 구간이 있으면 그 경계로 나눠 <mark>로 감싼다(글자색·크기 span의 안쪽이라 서식은 그대로다).
 * 링크 안에서는 눌러도 링크만 열린다. 댓글은 링크 뒤의 버튼으로 연다(Runs가 <a> 밖에 둔다).
 */
function Marked({ text, base, segments, render, inLink = false }: { text: string; base: number; segments: Segment[]; render: (text: string) => ReactNode; inLink?: boolean }) {
  const ctx = useContext(CommentContext);
  if (!ctx || segments.length === 0) return render(text);
  return splitText(text, base, segments).map((part, i) =>
    part.ids.length === 0 ? (
      <Fragment key={i}>{render(part.text)}</Fragment>
    ) : (
      <Fragment key={i}>
        <mark
          className="comment-mark"
          data-comments={part.ids.join(" ")}
          data-active={part.ids.some((id) => ctx.activeIds.includes(id)) || undefined}
          onClick={inLink ? undefined : () => isDragEnd() || ctx.onOpen(part.ids)}
        >
          {render(part.text)}
        </mark>
        {!inLink && <CommentButton ids={part.ends} />}
      </Fragment>
    ),
  );
}

const TEXT_ALIGN: Record<Align, CSSProperties["textAlign"]> = { left: "left", center: "center", right: "right" };
const FIGURE_ALIGN: Record<Align, string> = { left: "mr-auto", center: "mx-auto", right: "ml-auto" };

function lines(text: string) {
  return text.split("\n").map((part, i) => (
    <Fragment key={i}>
      {i > 0 && <br />}
      {part}
    </Fragment>
  ));
}

function wrap(node: ReactNode, mark: Mark, key: number, cellBg?: string): ReactNode {
  if (typeof mark !== "string") {
    // #38 D-38-1: 글자색은 다크 모드에서 밝기만 올린 색으로 그린다(userColor). 배경 칸 안에서는 그 배경 위 AA 값.
    if ("color" in mark)
      return cellBg ? (
        <span key={key} className={`${TEXT_COLOR_CLASS} ${CELL_TEXT_COLOR_CLASS}`} style={{ ...textColorStyle(mark.color), ...cellTextColorStyle(mark.color, cellBg) }}>
          {node}
        </span>
      ) : (
        <span key={key} className={TEXT_COLOR_CLASS} style={textColorStyle(mark.color)}>
          {node}
        </span>
      );
    return (
      <span key={key} style={{ fontSize: `${ptToPx(mark.fontSize)}px` }}>
        {node}
      </span>
    );
  }
  switch (mark) {
    case "bold":
      return <strong key={key}>{node}</strong>;
    case "italic":
      return <em key={key}>{node}</em>;
    case "underline":
      return <u key={key}>{node}</u>;
    case "strike":
      return <s key={key}>{node}</s>;
    case "code":
      return <code key={key}>{node}</code>;
  }
}

function Runs({ runs, cellBg, segments }: { runs: Run[]; cellBg?: string; segments: Segment[] }) {
  // run마다 leaf 안에서 시작하는 위치(UTF-16)
  const bases: number[] = [];
  let length = 0;
  for (const run of runs) {
    bases.push(length);
    length += run.text.length;
  }
  return (
    <>
      {runs.map((run, i) => {
        // 바깥부터 bold → … → color → fontSize 순으로 감싼다(mark 순서는 canonical로 고정)
        let node: ReactNode = <Marked text={run.text} base={bases[i]} segments={segments} render={lines} inLink={run.link !== undefined} />;
        for (let m = run.marks.length - 1; m >= 0; m--) node = wrap(node, run.marks[m], m, cellBg);
        if (run.link) {
          const external = !run.link.startsWith("#");
          const ends = splitText(run.text, bases[i], segments).flatMap((part) => part.ends);
          node = (
            <>
              {external ? (
                <a href={run.link} target="_blank" rel="noopener noreferrer nofollow ugc">
                  {node}
                </a>
              ) : (
                <a href={run.link}>{node}</a>
              )}
              <CommentButton ids={ends} />
            </>
          );
        }
        return <Fragment key={i}>{node}</Fragment>;
      })}
    </>
  );
}

function Paragraph({ id, runs, className, style, cellBg }: { id: string; runs: Run[]; className?: string; style?: CSSProperties; cellBg?: string }) {
  const { attrs, segments } = useLeaf(id);
  return (
    <p className={className} style={style} {...attrs}>
      <Runs runs={runs} cellBg={cellBg} segments={segments} />
    </p>
  );
}

function Heading({ block }: { block: HeadingBlock }) {
  const { attrs, segments } = useLeaf(block.id);
  const H = HEADINGS[block.level - 1];
  return (
    <H id={headingAnchor(block.id)} style={{ textAlign: TEXT_ALIGN[block.align] }} {...attrs}>
      <Runs runs={block.runs} segments={segments} />
    </H>
  );
}

function Code({ block }: { block: CodeBlock }) {
  const { attrs, segments } = useLeaf(block.id);
  return (
    <ScrollBox as="pre" label={`코드 (${block.language})`}>
      <code data-language={block.language} {...attrs}>
        <Marked text={block.text} base={0} segments={segments} render={(text) => text} />
      </code>
    </ScrollBox>
  );
}

function Caption({ id, runs }: { id: string; runs: Run[] }) {
  const { attrs, segments } = useLeaf(id);
  if (runs.length === 0) return null;
  return (
    <figcaption className="mt-1 text-center text-sm text-stone-500" {...attrs}>
      <Runs runs={runs} segments={segments} />
    </figcaption>
  );
}

function List({ list }: { list: ListBlock }) {
  const items = list.items.map((item) => (
    <li key={item.id}>
      <Paragraph id={item.blocks[0].id} runs={item.blocks[0].runs} />
      {item.blocks[1] && <List list={item.blocks[1]} />}
    </li>
  ));
  return list.ordered ? <ol start={list.start}>{items}</ol> : <ul>{items}</ul>;
}

const HEADINGS = ["h1", "h2", "h3", "h4", "h5", "h6"] as const;

/** 열 폭 가중치 → 고정 배치의 열 %(100*w/합). 가중치가 없는 표는 지금까지처럼 내용에 맞춘 배치를 쓴다. */
export const columnPercents = (weights: number[]) => {
  const sum = weights.reduce((a, b) => a + b, 0);
  return weights.map((w) => (100 * w) / sum);
};
function ColumnWidths({ table }: { table: TableBlock }) {
  if (!table.columnWidths) return null;
  return (
    <colgroup>
      {columnPercents(table.columnWidths).map((p, i) => (
        <col key={i} style={{ width: `${p}%` }} />
      ))}
    </colgroup>
  );
}

function BlockView({ block }: { block: Block }) {
  switch (block.type) {
    case "paragraph":
      return <Paragraph id={block.id} runs={block.runs} style={{ textAlign: TEXT_ALIGN[block.align ?? "left"] }} />;
    case "heading":
      return <Heading block={block} />;
    case "quote":
      return (
        <blockquote>
          {block.blocks.map((b) => (
            <BlockView key={b.id} block={b} />
          ))}
        </blockquote>
      );
    case "list":
      return <List list={block} />;
    case "divider":
      return <hr />;
    case "code":
      return <Code block={block} />;
    case "image":
      return (
        <figure className={`my-6 ${FIGURE_ALIGN[block.align]}`} style={{ width: `${clampImageWidth(block.widthPercent)}%`, maxWidth: "100%" }}>
          {/* eslint-disable-next-line @next/next/no-img-element -- 서버 권한 검사를 거치는 원본(최적화 서버 없음) */}
          <img src={ownImageUrl(block.imageId)} alt={block.alt} loading="lazy" className="w-full rounded-lg ring-1 ring-stone-200" />
          <Caption id={block.id} runs={block.caption} />
        </figure>
      );
    case "embed":
      return (
        <figure className="my-6">
          <YouTubeCard resourceId={block.resourceId} />
          <Caption id={block.id} runs={block.caption} />
        </figure>
      );
    case "table":
      return (
        <ScrollBox label="표" className="table-scroll">
          <table className={block.columnWidths ? "pb-weighted" : undefined}>
            <ColumnWidths table={block} />
            <tbody>
              {block.rows.map((row) => (
                <tr key={row.id}>
                  {row.cells.map((cell) => {
                    const Cell = row.header ? "th" : "td";
                    return (
                      <Cell
                        key={cell.id}
                        className={cell.background ? CELL_BG_CLASS : undefined}
                        style={{ textAlign: TEXT_ALIGN[cell.align], ...(cell.background ? cellBackgroundStyle(cell.background) : {}) }}
                      >
                        <span className="cell">
                          {cell.blocks.map((p) => (
                            <Paragraph key={p.id} id={p.id} runs={p.runs} className="my-0" cellBg={cell.background} />
                          ))}
                        </span>
                      </Cell>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </ScrollBox>
      );
    case "columns":
      return (
        <div className="pb-columns">
          {block.columns.map((col) => (
            <div key={col.id} className="pb-column" style={{ flexGrow: col.width }}>
              {col.blocks.map((b: FlowBlock) => (
                <BlockView key={b.id} block={b} />
              ))}
            </div>
          ))}
        </div>
      );
  }
}

/** 블록 문서 본문. content는 서버가 준 그대로(검사 전) 넘긴다. */
export default function BlockRenderer({ content, comments }: { content: unknown; comments?: CommentMarks }) {
  const parsed = useMemo(() => parseBlockDocument(content), [content]);
  const items = comments?.items;
  const segments = useMemo(() => (items && parsed.ok ? segmentsByLeaf(leaves(parsed.doc), items) : null), [items, parsed]);
  if (!parsed.ok) {
    return (
      <p role="alert" className="rounded-lg bg-red-50 p-4 text-sm text-red-800 ring-1 ring-red-200">
        {parsed.error.code === "unsupported_schema_version"
          ? "이 글은 지금 화면이 알지 못하는 형식으로 저장되어 있어 표시하지 않았습니다. 새로고침해 보세요."
          : "본문 형식이 올바르지 않아 표시하지 않았습니다."}
      </p>
    );
  }
  const context = comments && segments ? { segments, activeIds: comments.activeIds ?? NO_IDS, onOpen: comments.onOpen } : null;
  return (
    <CommentContext.Provider value={context}>
      <div className="prose post-body max-w-none">
        {parsed.doc.blocks.map((b) => (
          <BlockView key={b.id} block={b} />
        ))}
      </div>
    </CommentContext.Provider>
  );
}
