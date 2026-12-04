/**
 * The hosts that may be sent attack payloads. Reading traffic harms nobody; `hermes probe` sends
 * requests built to break things, and must only do so where the user said it may.
 *
 * No Electron imports.
 */
import fs from 'fs';

const LOOPBACK = /^(localhost|127(?:\.\d{1,3}){3}|\[::1\]|[\w-]+\.localhost)$/i;

/** `example.com`, `example.com:8443`, `*.example.com`; anything else is refused. */
export const normalizeScopeHost = (input: string): string | null => {
  const text = String(input || '')
    .trim()
    .toLowerCase()
    .replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    .replace(/[/?#].*$/, '');
  if (!/^(\*\.)?[a-z0-9]([a-z0-9.-]*[a-z0-9])?(:\d{1,5})?$/.test(text)) return null;
  return text;
};

/**
 * Whether `host` (with its port, when it has one) is covered by a scope line. A line without a port
 * covers every port of that host; `*.example.com` covers the subdomains, not example.com itself.
 * This computer's own services are always in scope.
 */
export const isInScope = (host: string, scope: string[]) => {
  const target = String(host || '').toLowerCase();
  const name = target.replace(/:\d+$/, '');
  if (LOOPBACK.test(name)) return true;
  return scope.some((line) => {
    const linePort = /:\d+$/.exec(line)?.[0];
    if (linePort && !target.endsWith(linePort)) return false;
    const lineName = linePort ? line.slice(0, -linePort.length) : line;
    if (lineName.startsWith('*.')) return name.endsWith(lineName.slice(1));
    return name === lineName;
  });
};

export const loadScope = (filePath: string): string[] => {
  try {
    const saved = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return Array.isArray(saved) ? saved.map((line) => (typeof line === 'string' ? normalizeScopeHost(line) : null)).filter((line): line is string => Boolean(line)) : [];
  } catch {
    return [];
  }
};

export const saveScope = (filePath: string, scope: string[]) => fs.writeFileSync(filePath, JSON.stringify(scope, null, 2), 'utf8');
