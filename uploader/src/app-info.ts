// Match the stable tag and commit formats accepted by release eligibility. A
// partial pair cannot identify a release, even if one half looks plausible.
export function resolveAppInfo(tag: string | undefined, revision: string | undefined) {
  if (tag && /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(tag) && revision && /^[a-f0-9]{40}$/.test(revision)) {
    return { version: tag, build: revision.slice(0, 10) };
  }
  return { version: 'dev', build: 'unknown' };
}
