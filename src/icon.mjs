// Reuse the installed App's startup blossom, without copying the App bundle or
// carrying through scripts, links or arbitrary markup from its HTML.
export function extractStartupIcon(html) {
  const svg = [...html.matchAll(/<svg\b([^>]*)>([\s\S]*?)<\/svg>/gi)]
    .find(match => /\bclass=["'][^"']*\bstartup-loader__base\b[^"']*["']/i.test(match[1]));
  if (!svg) return null;
  const viewBox = /\bviewBox=["']([\d.\s-]+)["']/i.exec(svg[1])?.[1];
  const paths = [...svg[2].matchAll(/<path\b[^>]*\bd=["']([MmZzLlHhVvCcSsQqTtAa\d.,\s+-]+)["'][^>]*\/?\s*>/gi)].map(match => match[1]);
  if (!viewBox || !paths.length || paths.join('').length > 65536) return null;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBox}"><style>path{fill:#202b25}@media(prefers-color-scheme:dark){path{fill:#ecf3e9}}</style>${paths.map(d => `<path d="${d}"/>`).join('')}</svg>`);
}

// An original terminal mark for split builds without a startup SVG.
export const fallbackIcon = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><style>path{fill:#20684e}@media(prefers-color-scheme:dark){path{fill:#ecf3e9}}</style><path d="M8 8 16 16 8 24 6 22 12 16 6 10ZM17 20H26V23H17Z"/></svg>');
