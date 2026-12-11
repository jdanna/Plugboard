import { useId } from "react";

/** The Plugboard icon (brand/plugboard.svg, public/plugboard.svg) drawn inline: a patch cable between two jacks on a dark
 *  rounded square. Its ids are made unique per instance, so several marks can share a page. The favicon is the static file. */
export function BrandMark({ className = "brand-mark" }: { className?: string }) {
  const id = useId().replace(/:/g, "");
  const u = (name: string) => `url(#${id}${name})`;
  const cable = "M 332 332 C 332 660, 692 364, 692 692";
  return (
    <svg className={className} viewBox="0 0 1024 1024" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}bg`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#0d1b2a" />
          <stop offset="40%" stopColor="#0a1520" />
          <stop offset="100%" stopColor="#060e17" />
        </linearGradient>
        <radialGradient id={`${id}glowL`} cx="45%" cy="50%" r="55%">
          <stop offset="0%" stopColor="#1a4a7a" stopOpacity="0.6" />
          <stop offset="100%" stopColor="#060e17" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={`${id}glowR`} cx="80%" cy="50%" r="40%">
          <stop offset="0%" stopColor="#0a3d2e" stopOpacity="0.7" />
          <stop offset="100%" stopColor="#060e17" stopOpacity="0" />
        </radialGradient>
        <linearGradient id={`${id}gloss`} x1="30%" y1="0%" x2="70%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.08" />
          <stop offset="40%" stopColor="#ffffff" stopOpacity="0.03" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.1" />
        </linearGradient>
        <linearGradient id={`${id}border`} x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stopColor="#3a6090" stopOpacity="0.6" />
          <stop offset="50%" stopColor="#1a3050" stopOpacity="0.3" />
          <stop offset="100%" stopColor="#0a1828" stopOpacity="0.5" />
        </linearGradient>
        <linearGradient id={`${id}cable`} gradientUnits="userSpaceOnUse" x1="332" y1="332" x2="692" y2="692">
          <stop offset="0%" stopColor="#2e8fdd" />
          <stop offset="28%" stopColor="#60c8f8" />
          <stop offset="50%" stopColor="#ffffff" />
          <stop offset="72%" stopColor="#60e8c0" />
          <stop offset="100%" stopColor="#30d4a0" />
        </linearGradient>
        <filter id={`${id}wide`} x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="34" /></filter>
        <filter id={`${id}tight`} x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="12" /></filter>
        <clipPath id={`${id}clip`}><rect width="1024" height="1024" rx="230" /></clipPath>
      </defs>
      <g clipPath={u("clip")}>
        <rect width="1024" height="1024" fill={u("bg")} />
        <rect width="1024" height="1024" fill={u("glowL")} />
        <rect width="1024" height="1024" fill={u("glowR")} />
        <g fill="none" strokeWidth="40">
          <circle cx="692" cy="332" r="96" stroke="#40e8b0" opacity="0.45" filter={u("tight")} />
          <circle cx="332" cy="692" r="96" stroke="#78d8ff" opacity="0.45" filter={u("tight")} />
          <circle cx="692" cy="332" r="96" stroke="#30d4a0" />
          <circle cx="332" cy="692" r="96" stroke="#60c8f8" />
          <circle cx="332" cy="332" r="96" stroke="#2e8fdd" />
          <circle cx="692" cy="692" r="96" stroke="#30d4a0" />
        </g>
        <circle cx="692" cy="332" r="76" fill="#050b12" />
        <circle cx="332" cy="692" r="76" fill="#050b12" />
        <circle cx="332" cy="332" r="76" fill="#050b12" />
        <circle cx="692" cy="692" r="76" fill="#050b12" />
        <g fill="none" stroke={u("cable")} strokeLinecap="round">
          <path d={cable} strokeWidth="120" opacity="0.35" filter={u("wide")} />
          <path d={cable} strokeWidth="84" opacity="0.6" filter={u("tight")} />
          <path d={cable} strokeWidth="60" />
        </g>
        <circle cx="332" cy="332" r="58" fill="#60c8f8" />
        <circle cx="692" cy="692" r="58" fill="#60e8c0" />
        <path d={cable} fill="none" stroke="#ffffff" strokeWidth="10" strokeLinecap="round" opacity="0.55" />
        <circle cx="332" cy="332" r="20" fill="#ffffff" opacity="0.9" />
        <circle cx="692" cy="692" r="20" fill="#ffffff" opacity="0.9" />
        <rect width="1024" height="1024" fill={u("gloss")} />
      </g>
      <rect x="1" y="1" width="1022" height="1022" rx="229" fill="none" stroke={u("border")} strokeWidth="2" />
    </svg>
  );
}

/** The Plugboard icon in the color scheme's tokens, as the Tuesday mark was: the square follows --bg and --surface, the
 *  cable and the jacks run from a blue of the scheme (--c-blue toward --accent) to --accent, and the border is
 *  --border-strong. Same drawing as BrandMark; the sidebar shows it, other pages keep the brand's own colors. */
export function ThemedBrandMark({ className = "brand-mark" }: { className?: string }) {
  const id = useId().replace(/:/g, "");
  const u = (name: string) => `url(#${id}${name})`;
  const cable = "M 332 332 C 332 660, 692 364, 692 692";
  const from = "color-mix(in oklab, var(--accent), rgb(var(--c-blue)) 55%)";
  const to = "var(--accent)";
  const light = (c: string) => `color-mix(in oklab, ${c}, #fff 28%)`;
  const hole = "color-mix(in oklab, var(--bg), var(--accent) 6%)";
  const stop = (offset: string, color: string, opacity?: number) =>
    <stop offset={offset} style={{ stopColor: color, stopOpacity: opacity }} />;
  return (
    <svg className={className} viewBox="0 0 1024 1024" aria-hidden="true">
      <defs>
        <linearGradient id={`${id}bg`} x1="0%" y1="0%" x2="100%" y2="100%">
          {stop("0%", "color-mix(in oklab, var(--surface), var(--accent) 8%)")}
          {stop("100%", "var(--bg)")}
        </linearGradient>
        <radialGradient id={`${id}glowL`} cx="45%" cy="50%" r="55%">
          {stop("0%", from, 0.22)}
          {stop("100%", from, 0)}
        </radialGradient>
        <radialGradient id={`${id}glowR`} cx="80%" cy="50%" r="40%">
          {stop("0%", to, 0.2)}
          {stop("100%", to, 0)}
        </radialGradient>
        <linearGradient id={`${id}gloss`} x1="30%" y1="0%" x2="70%" y2="100%">
          <stop offset="0%" stopColor="#ffffff" stopOpacity="0.08" />
          <stop offset="40%" stopColor="#ffffff" stopOpacity="0.03" />
          <stop offset="100%" stopColor="#000000" stopOpacity="0.1" />
        </linearGradient>
        <linearGradient id={`${id}cable`} gradientUnits="userSpaceOnUse" x1="332" y1="332" x2="692" y2="692">
          {stop("0%", from)}
          {stop("28%", light(from))}
          {stop("50%", "color-mix(in oklab, var(--accent), #fff 70%)")}
          {stop("72%", light(to))}
          {stop("100%", to)}
        </linearGradient>
        <filter id={`${id}wide`} x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="34" /></filter>
        <filter id={`${id}tight`} x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="12" /></filter>
        <clipPath id={`${id}clip`}><rect width="1024" height="1024" rx="230" /></clipPath>
      </defs>
      <g clipPath={u("clip")}>
        <rect width="1024" height="1024" fill={u("bg")} />
        <rect width="1024" height="1024" fill={u("glowL")} />
        <rect width="1024" height="1024" fill={u("glowR")} />
        <g fill="none" strokeWidth="40">
          <circle cx="692" cy="332" r="96" style={{ stroke: light(to) }} opacity="0.45" filter={u("tight")} />
          <circle cx="332" cy="692" r="96" style={{ stroke: light(from) }} opacity="0.45" filter={u("tight")} />
          <circle cx="692" cy="332" r="96" style={{ stroke: to }} />
          <circle cx="332" cy="692" r="96" style={{ stroke: light(from) }} />
          <circle cx="332" cy="332" r="96" style={{ stroke: from }} />
          <circle cx="692" cy="692" r="96" style={{ stroke: to }} />
        </g>
        <circle cx="692" cy="332" r="76" style={{ fill: hole }} />
        <circle cx="332" cy="692" r="76" style={{ fill: hole }} />
        <circle cx="332" cy="332" r="76" style={{ fill: hole }} />
        <circle cx="692" cy="692" r="76" style={{ fill: hole }} />
        <g fill="none" stroke={u("cable")} strokeLinecap="round">
          <path d={cable} strokeWidth="120" opacity="0.35" filter={u("wide")} />
          <path d={cable} strokeWidth="84" opacity="0.6" filter={u("tight")} />
          <path d={cable} strokeWidth="60" />
        </g>
        <circle cx="332" cy="332" r="58" style={{ fill: light(from) }} />
        <circle cx="692" cy="692" r="58" style={{ fill: light(to) }} />
        <path d={cable} fill="none" stroke="#ffffff" strokeWidth="10" strokeLinecap="round" opacity="0.55" />
        <circle cx="332" cy="332" r="20" fill="#ffffff" opacity="0.9" />
        <circle cx="692" cy="692" r="20" fill="#ffffff" opacity="0.9" />
        <rect width="1024" height="1024" fill={u("gloss")} />
      </g>
      <rect x="1" y="1" width="1022" height="1022" rx="229" fill="none" style={{ stroke: "var(--border-strong)" }} strokeWidth="2" />
    </svg>
  );
}
