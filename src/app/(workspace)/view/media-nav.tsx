"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect } from "react";

// Keys go to whatever has focus when it uses arrows itself (fields, players, frames).
function ownsArrows(target: EventTarget | null) {
  if (!(target instanceof HTMLElement)) return false;
  return target.isContentEditable || /^(INPUT|TEXTAREA|SELECT|VIDEO|AUDIO|IFRAME)$/.test(target.tagName);
}

// Previous and next item of the /view grid, as arrows at the sides and on ← and →.
export function MediaNav({ prev, next }: { prev: string | null; next: string | null }) {
  const router = useRouter();

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
      if (ownsArrows(event.target)) return;
      const href = event.key === "ArrowLeft" ? prev : event.key === "ArrowRight" ? next : null;
      if (!href) return;
      event.preventDefault();
      router.push(href);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [prev, next, router]);

  if (!prev && !next) return null;

  return (
    <nav className="media-nav" aria-label="navegar">
      {prev && (
        <Link href={prev} className="cli-button media-nav-prev" aria-label="anterior" title="anterior (←)">
          ←
        </Link>
      )}
      {next && (
        <Link href={next} className="cli-button media-nav-next" aria-label="próximo" title="próximo (→)">
          →
        </Link>
      )}
    </nav>
  );
}
