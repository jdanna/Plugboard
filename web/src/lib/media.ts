import { useSyncExternalStore } from "react";

/** Whether a media query matches, following changes (window resizes, rotation). */
export function useMediaQuery(query: string): boolean {
  return useSyncExternalStore(
    (onChange) => {
      const m = matchMedia(query);
      m.addEventListener("change", onChange);
      return () => m.removeEventListener("change", onChange);
    },
    () => matchMedia(query).matches,
  );
}

/** Phone-sized screens, where tables become trees (styles use the same width). */
export const PHONE = "(max-width: 640px)";
