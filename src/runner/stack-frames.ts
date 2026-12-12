/** Frames of slicetest and the runner say nothing a user can change about a bad config or scenario. `SLICETEST_DEBUG=1` keeps them. */
export function userFrames(ownDir: string) {
  const own = ownDir.replace(/\\/g, "/");
  return (error: { name?: string; message?: string }, frame: { file: string }): boolean | void => {
    if (process.env.SLICETEST_DEBUG) return;
    // A TypeError that isn't slicetest's own message is a bug somewhere: its frames are what finds it.
    if (/^(TypeError|ReferenceError|RangeError)$/.test(error.name ?? "") && !String(error.message).startsWith("slicetest:")) return;
    const file = frame.file.replace(/\\/g, "/");
    if (file.startsWith("node:") || file.startsWith(`${own}/`) || /\/node_modules\/(vitest|@vitest|slicetest)\//.test(file)) return false;
  };
}
