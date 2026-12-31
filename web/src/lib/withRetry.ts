/**
 * A fetch of code that fails is tried again a few times before it counts as failed: a page that
 * is being left (reload, a link elsewhere) fails its fetches on the way out, and a short network
 * drop should not break the view either.
 */
export function withRetry<T>(load: () => Promise<T>, tries = 3): Promise<T> {
  return load().catch((e) => {
    if (tries <= 0) throw e;
    return new Promise<void>((r) => setTimeout(r, 500)).then(() => withRetry(load, tries - 1));
  });
}
