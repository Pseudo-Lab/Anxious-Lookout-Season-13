// 글의 단과 제목 모양. 발행된 글(PostArticle)과 내 글의 읽는 화면이 함께 쓴다(#157: 같은 자리에 놓이고 같은 자리에서 줄이 바뀐다).

/** 읽기 폭 720px, 가운데(#119 B5) */
export const ARTICLE_COLUMN = "mx-auto max-w-[45rem]";
/** 같은 단을 가운데 열로 두고 양옆을 똑같이 비운다. 오른쪽이 댓글 자리다 */
export const ARTICLE_WITH_SIDES = "grid grid-cols-[minmax(0,1fr)_45rem_minmax(0,1fr)]";
export const ARTICLE_TITLE = "text-3xl font-bold tracking-tight text-stone-900";
