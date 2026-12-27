import type { Align } from "@/lib/blocks/types";

// 이미지·영상 블록의 모양. 발행된 글(BlockRenderer)과 편집기(nodeViews)가 함께 쓴다(#155).
export const FIGURE = "my-6";
export const FIGURE_ALIGN: Record<Align, string> = { left: "mr-auto", center: "mx-auto", right: "ml-auto" };
export const FIGURE_IMAGE = "w-full rounded-lg ring-1 ring-stone-200";
export const FIGURE_CAPTION = "mt-1 text-center text-sm text-stone-500";
