/** Monochrome, geometric workspace navigation. Every route has an explicit glyph. */
const glyphs = {
  feedback: '<path d="M4 4h16v13H9l-5 4zM12 7v4m0 2v1"/>',
  inbox: '<path d="M3 13 6.5 5h11l3.5 8v5.5H3z"/><path d="M3.5 13H8l1.5 3h5l1.5-3h4.5"/>',
  bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/>',
  smartIssues: '<path d="M11 4H5a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2h13a2 2 0 0 0 2-2v-6M7 12h6m-6 4h9M17 2l1.4 4.5L23 8l-4.6 1.5L17 14l-1.5-4.5L11 8l4.5-1.5z"/>',
  myIssues: '<rect x="5" y="4" width="14" height="16" rx="2"/><path d="m8 12 2.5 2.5L16 9"/>',
  workbench: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M9 4v16M15 4v16"/>',
  studio: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M11 4v16M6.5 9.5 5 11l1.5 1.5M8.5 9.5 10 11l-1.5 1.5M14.5 9.5h4M14.5 13h3"/>',
  issues: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9h8m-8 5h5"/>',
  projects: '<path d="m12 3 8 4.5v9L12 21l-8-4.5v-9z"/><path d="m4.5 7.8 7.5 4.3 7.5-4.3M12 12v8"/>',
  views: '<rect x="3.5" y="4" width="17" height="16" rx="2"/><path d="M10 4v16m0-8h10"/>',
  home: '<path d="m3.5 10 8.5-7 8.5 7M6 9v11h12V9"/><path d="M10 20v-6h4v6"/>',
  triage: '<path d="M4 6h16l-4 6h-4l-3 5H4z"/><path d="m15 17 2 2 4-4"/>',
  initiatives: '<path d="M5 21V4m0 1c4-3 8 3 14 0v9c-6 3-10-3-14 0"/>',
  roadmap: '<path d="M4 5v15h17M8 7h6m-3 5h8m-5 5h6"/>',
  automation: '<path d="m13.5 2.5-9 11h6l-1 8 10-12h-6z"/>',
  agents: '<rect x="4" y="7" width="16" height="12" rx="3"/><path d="M12 4v3M8 12v2m8-2v2m-6 3h4"/>',
  kb: '<path d="M12 6c-3-2-6-2-9-1v14c3-1 6-1 9 1 3-2 6-2 9-1V5c-3-1-6-1-9 1zm0 0v14"/>',
  chat: '<path d="M4 5h16v11H10l-5 4v-4H4z"/><path d="M8 9h8m-8 3h5"/>',
  run: '<rect x="3.5" y="4.5" width="17" height="15" rx="2"/><path d="m10 8.5 5 3.5-5 3.5z"/>',
  search: '<circle cx="10.5" cy="10.5" r="6.5"/><path d="m15.5 15.5 4.8 4.8"/>',
  approval: '<path d="m12 3 8 3v6c0 4-3 7.5-8 9-5-1.5-8-5-8-9V6z"/><path d="m8.5 12 2.2 2.2 4.6-4.7"/>',
  connect: '<path d="m8 6 2.5-2.5a3.5 3.5 0 0 1 5 5l-3 3m3.5 6L13.5 20.5a3.5 3.5 0 0 1-5-5l3-3M8.5 15.5l7-7"/>',
  settings: '<path d="M4 7h8m4 0h4M4 17h3m4 0h9"/><circle cx="14" cy="7" r="2"/><circle cx="9" cy="17" r="2"/>',
  usage: '<path d="M4 4v16h16M8 16v-4m5 4V7m5 9v-6"/>',
  route: '<rect x="3" y="9" width="5" height="6" rx="1"/><rect x="16" y="3" width="5" height="5" rx="1"/><rect x="16" y="16" width="5" height="5" rx="1"/><path d="M8 12h4m0 0V5.5h4m-4 6.5v6.5h4"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  close: '<path d="m6 6 12 12M18 6 6 18"/>',
  panel: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M9 4.5v15"/>',
  activity: '<path d="M2.5 12h4l3-7 4.5 14 3-7h4.5"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M19 5l-1.5 1.5m-11 11L5 19"/>',
  moon: '<path d="M19.8 14.4A8 8 0 0 1 9.6 4.2a8.3 8.3 0 1 0 10.2 10.2Z"/>',
} as const;

export type ShellIcon = keyof typeof glyphs;

export function shellIcon(name: ShellIcon, classes = ''): string {
  return `<svg class="shell-icon ${classes}" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${glyphs[name]}</svg>`;
}
