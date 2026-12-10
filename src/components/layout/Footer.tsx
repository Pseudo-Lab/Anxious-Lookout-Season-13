import { SITE_NAME } from "@/lib/constants";

export default function Footer() {
  return (
    <footer className="mt-auto border-t border-stone-200 bg-white">
      <p className="mx-auto max-w-7xl px-6 py-6 text-center text-sm text-stone-600">
        <span>&copy; {new Date().getFullYear()} {SITE_NAME}</span>
        <span aria-hidden="true" className="mx-2">&middot;</span>
        <span>Built with curiosity</span>
      </p>
    </footer>
  );
}
