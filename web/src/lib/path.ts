/** The way terminals show a path: the home folder as ~, and the end that tells folders apart. */
export function shortPath(path: string): string {
  const separator = path.includes('\\') ? '\\' : '/';
  const parts = path.replace(/^(\/(Users|home)\/[^/]+|[A-Za-z]:\\Users\\[^\\]+)(?=[\\/]|$)/, '~').split(/[\\/]/).filter(Boolean);
  const home = parts[0] === '~';
  if (parts.length <= (home ? 4 : 3)) return (home || separator === '\\' ? '' : '/') + parts.join(separator);
  return [...(home ? ['~'] : []), '…', ...parts.slice(-2)].join(separator);
}
