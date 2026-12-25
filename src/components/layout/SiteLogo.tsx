/**
 * 사이트 로고(망원경). 탭 아이콘 `src/app/icon.svg`와 같은 그림이다(SiteLogo.test.ts가 비교한다).
 * 다크 테마는 indigo 단계를 뒤집으므로(globals.css) 테마 색 대신 고정 색을 쓴다.
 * 그림을 바꾸면 `favicon.ico`(16·32·48px)와 `apple-icon.png`(180px, 모서리까지 배경색)도 다시 만든다.
 */
export default function SiteLogo({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true">
      <rect width="32" height="32" rx="7.5" fill="#4f46e5" />
      <rect x="4" y="7" width="24" height="13" rx="6.5" fill="#fff" />
      <circle cx="10.6" cy="13.5" r="4.1" fill="#312e81" />
      <circle cx="21.4" cy="13.5" r="4.1" fill="#312e81" />
      <circle cx="12.3" cy="12.3" r="1.6" fill="#fff" />
      <circle cx="23.1" cy="12.3" r="1.6" fill="#fff" />
      <path d="M16 20v6.5M10.5 26.5h11" stroke="#fff" strokeWidth="3" strokeLinecap="round" fill="none" />
    </svg>
  );
}
