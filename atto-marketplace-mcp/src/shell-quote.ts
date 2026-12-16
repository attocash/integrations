import { fileURLToPath } from 'node:url';

export const marketplaceCommand = `${process.platform === 'win32' ? '& ' : ''}${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(new URL('./main.js', import.meta.url)))}`;

/** Commands shown by the local terminal use PowerShell literals on Windows.
 * PowerShell also ends a single-quoted string at U+2018..U+201B, so those are doubled like an apostrophe. */
export function shellQuote(value: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `'${value.replace(/['\u2018-\u201b]/g, '$&$&')}'` : `'${value.replace(/'/g, "'\\''")}'`;
}
