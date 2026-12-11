import { apiUrl, fetchJson, type FetchFailure } from "@/lib/api/client";

// api-contracts/m2-api-v1.md 기준. 토큰은 다루지 않고 서버 session cookie만 사용한다.

export type UserRole = "admin" | "editor" | "commenter";

export interface AuthUser {
  // 서비스 내부 계정 UUID. 서비스 데이터의 사용자 식별은 이 값을 기준으로 한다.
  accountId: string;
  // GitHub 외부 신원 식별자. 서비스 내부 사용자 ID나 소유권 키로 쓰지 않는다.
  githubId: string;
  login: string;
  role: UserRole;
  isApproved: boolean;
}

export type MeResult =
  | { state: "authenticated"; user: AuthUser; csrfToken: string }
  | { state: "unauthenticated" }
  | { state: "error"; failure: FetchFailure };

const ROLES: readonly string[] = ["admin", "editor", "commenter"];

function parseMe(body: unknown): { user: AuthUser; csrfToken: string } | null {
  const b = body as { user?: Record<string, unknown>; csrfToken?: unknown } | null;
  const u = b?.user;
  if (
    !u ||
    typeof u.accountId !== "string" ||
    u.accountId === "" ||
    typeof u.githubId !== "string" ||
    typeof u.login !== "string" ||
    typeof u.role !== "string" ||
    !ROLES.includes(u.role) ||
    typeof u.isApproved !== "boolean" ||
    typeof b.csrfToken !== "string" ||
    b.csrfToken === ""
  ) {
    return null;
  }
  return {
    user: {
      accountId: u.accountId,
      githubId: u.githubId,
      login: u.login,
      role: u.role as UserRole,
      isApproved: u.isApproved,
    },
    csrfToken: b.csrfToken,
  };
}

/** #119 B11: /auth/session은 비로그인도 200 {user:null, csrfToken:null}이다(콘솔에 401이 남지 않는다). */
function parseSession(body: unknown): { user: AuthUser; csrfToken: string } | null | undefined {
  const b = body as { user?: unknown; csrfToken?: unknown } | null;
  if (b && typeof b === "object" && b.user === null && b.csrfToken === null) return null;
  return parseMe(body) ?? undefined;
}

async function getMeLegacy(): Promise<MeResult> {
  const res = await fetchJson(apiUrl("/auth/me"), parseMe);
  if (res.ok) return { state: "authenticated", ...res.data };
  // 401만 비로그인이다. 5xx(not_ready 등)·비JSON·네트워크 실패는 확인 실패로 남긴다.
  if (res.failure.kind === "http" && res.failure.status === 401) return { state: "unauthenticated" };
  return { state: "error", failure: res.failure };
}

export async function getMe(): Promise<MeResult> {
  // parse 실패(undefined)는 형식 오류로 남기고, 비로그인(null)은 정상 응답으로 받는다.
  const res = await fetchJson(apiUrl("/auth/session"), (body) => {
    const v = parseSession(body);
    return v === undefined ? null : { session: v };
  });
  if (res.ok) return res.data.session ? { state: "authenticated", ...res.data.session } : { state: "unauthenticated" };
  // 이전 API 이미지(엔드포인트 없음)이면 /auth/me로 되돌아간다.
  if (res.failure.kind === "http" && res.failure.status === 404) return getMeLegacy();
  return { state: "error", failure: res.failure };
}

export type LogoutResult = { ok: true } | { ok: false; failure: FetchFailure };

// 로그아웃은 서버가 내 실행 환경 삭제 요청(Kubernetes 호출 여러 번)까지 동기로 처리하므로 다른 요청보다 길게 기다린다
// (api-contracts/issue13-user-runner-e2e-v1.md). 끊겨도 다시 누르면 me 재조회로 실제 로그인 상태를 따른다.
const LOGOUT_TIMEOUT_MS = 90_000;

export async function logout(csrfToken: string): Promise<LogoutResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), LOGOUT_TIMEOUT_MS);
  try {
    const res = await fetch(apiUrl("/auth/logout"), {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "X-CSRF-Token": csrfToken },
      signal: controller.signal,
    });
    if (res.status === 204) return { ok: true };
    let code: string | undefined;
    if ((res.headers.get("content-type") ?? "").includes("application/json")) {
      const body = (await res.json().catch(() => null)) as { error?: { code?: unknown } } | null;
      if (typeof body?.error?.code === "string") code = body.error.code;
    }
    return { ok: false, failure: { kind: "http", status: res.status, code } };
  } catch {
    return { ok: false, failure: { kind: controller.signal.aborted ? "timeout" : "network" } };
  } finally {
    clearTimeout(timer);
  }
}

// 로그인 시작은 전체 페이지 이동이다(next/link 클라이언트 이동·prefetch 대상이 아님).
export const GITHUB_LOGIN_URL = apiUrl("/auth/github/start");

// callback 실패 시 /auth/login/?auth_error=<code>. allowlist 밖의 값은 일반 실패로 표시한다.
const AUTH_ERROR_MESSAGES: Record<string, string> = {
  access_denied: "GitHub 로그인 동의가 취소되었습니다.",
  invalid_state: "로그인 요청을 확인할 수 없습니다. 처음부터 다시 시도해 주세요.",
  expired: "로그인 요청이 만료되었습니다. 다시 시도해 주세요.",
  github_error: "GitHub와 통신하는 중 문제가 발생했습니다. 잠시 후 다시 시도해 주세요.",
  server_error: "서버에서 로그인을 처리하지 못했습니다. 잠시 후 다시 시도해 주세요.",
};

export function authErrorMessage(code: string): string {
  return Object.hasOwn(AUTH_ERROR_MESSAGES, code)
    ? AUTH_ERROR_MESSAGES[code]
    : "로그인에 실패했습니다. 다시 시도해 주세요.";
}

/**
 * 개인 자료·문서 기능 대상(승인된 편집자·관리자). 메뉴·안내 표시용이며 실제 허용 여부는 서버가 판단한다.
 */
export function canUseResearch(user: AuthUser | null | undefined): boolean {
  return !!user && user.isApproved && (user.role === "editor" || user.role === "admin");
}

/** 승인된 관리자. 운영 상태(서비스 상태 페이지)는 관리자에게만 보인다(#94). 표시용이며 판단은 서버가 한다. */
export function isAdmin(user: AuthUser | null | undefined): boolean {
  return !!user && user.isApproved && user.role === "admin";
}

export const ROLE_LABELS: Record<UserRole, string> = {
  admin: "관리자",
  editor: "편집자",
  commenter: "일반 회원",
};
