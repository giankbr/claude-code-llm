import type { CSSProperties, JSX } from "react";

type IconProps = { className?: string; style?: CSSProperties };
const P = (d: string) => (props: IconProps) => (
  <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" className={props.className} style={props.style} aria-hidden>
    <path d={d} />
  </svg>
);

export const Icon: Record<string, (p: IconProps) => JSX.Element> = {
  edit: P("M12 20h9 M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"),
  search: P("M11 19a8 8 0 1 0 0-16 8 8 0 0 0 0 16Z M21 21l-4.3-4.3"),
  folder: P("M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z"),
  chat: P("M21 15a2 2 0 0 1-2 2H8l-4 4V5a2 2 0 0 1 2-2h13a2 2 0 0 1 2 2Z"),
  plus: P("M12 5v14 M5 12h14"),
  x: P("M18 6 6 18 M6 6l12 12"),
  copy: P("M9 9h10v10H9Z M5 15V5h10"),
  retry: P("M3 12a9 9 0 1 0 3-6.7L3 8 M3 4v4h4"),
  terminal: P("M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z M7 9l3 3-3 3 M13 15h4"),
  panel: P("M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z M15 4v16"),
  bell: P("M18 8a6 6 0 1 0-12 0c0 7-3 9-3 9h18s-3-2-3-9 M13.7 21a2 2 0 0 1-3.4 0"),
  gear: P("M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1V21a2 2 0 1 1-4 0v-.1A1.6 1.6 0 0 0 6.7 19.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.6 1.6 0 0 0 5 13.6H4.9a2 2 0 1 1 0-4H5a1.6 1.6 0 0 0 1.5-2.6l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.6 1.6 0 0 0 12 4.9V5a2 2 0 1 1 4 0v.1a1.6 1.6 0 0 0 2.7 1.1l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8"),
  up: P("M12 19V5 M5 12l7-7 7 7"),
  side: P("M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z M9 4v16"),
  ext: P("M15 3h6v6 M10 14 21 3 M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5"),
  hand: P("M18 11V6a1.5 1.5 0 0 0-3 0 M15 10V4.5a1.5 1.5 0 0 0-3 0V10 M12 10V5.5a1.5 1.5 0 0 0-3 0V12 M9 11.5 7.5 10a1.6 1.6 0 0 0-2.3 2.2l3.3 4.3A5 5 0 0 0 12.5 19H15a4 4 0 0 0 4-4v-4"),
  chevron: P("M6 9l6 6 6-6"),
  branch: P("M6 3v12 M6 21a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M6 6a3 3 0 1 0 0-6 3 3 0 0 0 0 6Z M18 9a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0a9 9 0 0 1-9 9"),
  server: P("M4 4h16v6H4Z M4 14h16v6H4Z M8 7h.01 M8 17h.01"),
  file: P("M14 3v5h5 M7 3h7l5 5v11a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Z"),
  power: P("M12 4v8 M6.3 7.3a8 8 0 1 0 11.4 0"),
  spark: P("M12 3v4 M12 17v4 M3 12h4 M17 12h4 M6 6l2.5 2.5 M15.5 15.5 18 18 M18 6l-2.5 2.5 M8.5 15.5 6 18"),
  dots: P("M12 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z M19 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z M5 13a1 1 0 1 0 0-2 1 1 0 0 0 0 2Z"),
  pin: P("M9 3h6l-1 6 3 3v2H7v-2l3-3-1-6Z M12 14v7"),
  archive: P("M3 5h18v4H3Z M5 9v10h14V9 M10 13h4"),
  trash: P("M4 7h16 M9 7V5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2 M6 7l1 13h10l1-13"),
  history: P("M3 12a9 9 0 1 0 3-6.7L3 8 M3 4v4h4 M12 8v4l3 2"),
  clock: P("M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18Z M12 7v5l3 2"),
  check: P("M20 6 9 17l-5-5"),
  plan: P("M9 6h11 M9 12h11 M9 18h11 M4 5.5l1 1 2-2 M4 11.5l1 1 2-2 M4.5 18h1"),
  image: P("M4 5h16a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1Z M3 16l5-5 4 4 3-3 6 6 M15.5 9.5a1.5 1.5 0 1 0 0-.01"),
  eye: P("M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7-10-7-10-7Z M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6Z"),
  clip: P("m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48"),
  monitor: P("M3 4h18a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Z M8 21h8 M12 17v4"),
  sliders: P("M21 4h-7 M10 4H3 M21 12h-9 M8 12H3 M21 20h-5 M12 20H3 M14 2v4 M8 10v4 M16 18v4"),
  palette: P("M12 2a10 10 0 1 0 0 20c.9 0 1.6-.7 1.6-1.7 0-.4-.2-.8-.4-1.1-.3-.3-.4-.7-.4-1.1a1.6 1.6 0 0 1 1.6-1.7H16a6 6 0 0 0 6-6c0-4.9-4.5-8.4-10-8.4Z M7.5 10.5h.01 M12 7.5h.01 M16.5 10.5h.01"),
};
