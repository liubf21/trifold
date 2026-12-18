/** The way terminals show a path: the home folder as ~, and the end that tells folders apart. */
export function shortPath(path: string): string {
  const separator = path.includes('\\') ? '\\' : '/';
  const short = path.replace(/^(\/(Users|home)\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/, '~');
  const home = short.startsWith('~');
  const parts = short.split(/[\\/]/).filter(Boolean);
  if (parts.length <= (home ? 4 : 3)) return short;
  return [...(home ? ['~'] : []), '…', ...parts.slice(-2)].join(separator);
}
