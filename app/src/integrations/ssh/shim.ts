/** ssh2's agent module reads `__dirname` when it loads (for Windows' Pageant, never used here); a Worker has none.
 *  Imported before ssh2, so it's set when the bundle evaluates ssh2. */
(globalThis as { __dirname?: string }).__dirname ??= "/";
export {};
