const INVALID_SOURCE = /[\s\u0000-\u001f\u007f/*;\\?#@'"<>]/u;
const ORIGIN = /^https?:\/\/(?:[a-z0-9._-]+|\[[0-9a-f:]+\])(?::[0-9]+)?$/u;

export function normalizeFrameAncestors(origins: readonly string[]): string[] {
  return [...new Set(origins.map((source) => {
    const invalid = () => new Error("FRAME_ANCESTORS must contain exact HTTP(S) origins without paths, credentials, wildcards or CSP directives.");
    if (typeof source !== "string" || !/^https?:\/\//iu.test(source)
      || INVALID_SOURCE.test(source.replace(/^https?:\/\//iu, ""))) throw invalid();
    let url: URL;
    try { url = new URL(source); } catch { throw invalid(); }
    // Recheck normalized hosts so encoded wildcards cannot broaden the policy.
    if (!ORIGIN.test(url.origin)) throw invalid();
    return url.origin;
  }))];
}
