import { isAbsolute } from 'node:path';

function escapeRegex(character: string): string {
  return /[\\^$.*+?()[\]{}|]/.test(character) ? `\\${character}` : character;
}

export function assertRelativePolicyPattern(pattern: string): void {
  if (pattern.length === 0 || isAbsolute(pattern)) {
    throw new Error('policy path patterns must be non-empty relative paths');
  }
  const segments = pattern.replaceAll('\\', '/').split('/');
  if (segments.includes('..')) {
    throw new Error('policy path patterns must not contain parent traversal');
  }
}

export function matchGlob(path: string, pattern: string): boolean {
  assertRelativePolicyPattern(pattern);
  const normalizedPath = path.replaceAll('\\', '/');
  const normalizedPattern = pattern.replaceAll('\\', '/');
  let source = '^';
  for (let index = 0; index < normalizedPattern.length; index += 1) {
    const character = normalizedPattern[index];
    if (character === '*') {
      if (normalizedPattern[index + 1] === '*') {
        index += 1;
        if (normalizedPattern[index + 1] === '/') {
          index += 1;
          source += '(?:.*/)?';
        } else {
          source += '.*';
        }
      } else {
        source += '[^/]*';
      }
    } else if (character === '?') {
      source += '[^/]';
    } else {
      source += escapeRegex(character);
    }
  }
  source += '$';
  return new RegExp(source).test(normalizedPath);
}
