// stands in for SvelteKit's $app/paths in the catalog browser test
export const resolve = (path: string, params: Record<string, string> = {}) =>
  path.replace(/\[\[?(\w+)\]?\]/g, (_, name: string) => params[name] ?? "");
export const asset = (path: string) => path;
