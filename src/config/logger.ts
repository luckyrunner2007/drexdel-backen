export const logger = {
  info: (...args: any[]) => console.info('[drexdel]', ...args),
  warn: (...args: any[]) => console.warn('[drexdel]', ...args),
  error: (...args: any[]) => console.error('[drexdel]', ...args),
  fatal: (...args: any[]) => console.error('[drexdel][fatal]', ...args),
};
