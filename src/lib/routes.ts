// #119 B2(D2): 화면 주소는 경로형이다. 예전 쿼리 주소(`?id=`)는 같은 화면의 새 주소로 넘긴다(LegacyIdRedirect).
// next/link·router에 넘기는 값이다(basePath는 Next가 붙인다). 서버가 만드는 공개 주소(publicUrl)는 예전 형식일 수 있다.

const enc = encodeURIComponent;

export const materialPath = (id: string) => `/research/material/${enc(id)}/`;
export const documentPath = (id: string) => `/research/document/${enc(id)}/`;
export const writePostPath = (id: string) => `/write/${enc(id)}/`;
export const publicDocumentPath = (id: string) => `/public/document/${enc(id)}/`;

export const researchTabPath = (tab: "materials" | "documents") => `/research/?tab=${tab}`;

export type DetailRoute = "material" | "document" | "post" | "public_document";

export const DETAIL_PATH: Record<DetailRoute, (id: string) => string> = {
  material: materialPath,
  document: documentPath,
  post: writePostPath,
  public_document: publicDocumentPath,
};
