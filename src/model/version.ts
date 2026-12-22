// Kubernetes versions: reading them, ordering them, and knowing which one a
// cluster may go to next. kubeadm moves one minor version at a time.

export interface Version {
    major: number;
    minor: number;
    patch: number;
    /** `rc.1`, `alpha.2`; empty for a release. */
    pre: string;
    text: string;
}

/** Reads `v1.37.4`, `1.37.4-rc.1`, or an image reference ending in a tag like either. */
export function parse(text: string | undefined): Version | null {
    const m = /(?:^|:)v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.]+))?(?:\+[\w.]+)?(?:@|$)/.exec(text ?? '');
    if (!m) return null;
    const [major, minor, patch] = [Number(m[1]), Number(m[2]), Number(m[3])];
    const pre = m[4] ?? '';
    return { major, minor, patch, pre, text: `${major}.${minor}.${patch}${pre ? `-${pre}` : ''}` };
}

export function compare(a: Version, b: Version): number {
    const d = a.major - b.major || a.minor - b.minor || a.patch - b.patch;
    if (d) return d;
    // A pre-release comes before the release it leads up to.
    if (!a.pre || !b.pre) return a.pre ? -1 : b.pre ? 1 : 0;
    return a.pre.localeCompare(b.pre, undefined, { numeric: true });
}

export const minorOf = (v: Version) => `${v.major}.${v.minor}`;
export const least = (list: Version[]) => [...list].sort(compare)[0] ?? null;
export const most = (list: Version[]) => [...list].sort(compare).at(-1) ?? null;

export interface Release {
    version: Version;
    publishedAt: string;
    url: string;
}

/** The finished releases, newest first: what a cluster can be upgraded to. */
export function releasesFrom(list: readonly K8sDockside.GitHubRelease[]): Release[] {
    return list
        .flatMap((r) => {
            const version = parse(r.tag);
            return version && !version.pre && !r.prerelease ? [{ version, publishedAt: r.publishedAt, url: r.url }] : [];
        })
        .sort((a, b) => compare(b.version, a.version));
}

/** The project patches the three newest minor versions, */
const SUPPORTED_MINORS = 3;
/** and the one before them for about two months more: fourteen months each, with a new one every four. */
const OVERLAP_DAYS = 70;

export interface Line {
    minor: string;
    newest: Release;
    support: 'yes' | 'ending' | 'no';
}

/** One line per minor version, oldest first. */
export function lines(releases: Release[], now = Date.now()): Line[] {
    const byMinor = new Map<string, Release>();
    for (const r of releases) if (!byMinor.has(minorOf(r.version))) byMinor.set(minorOf(r.version), r);
    const top = releases[0]?.version;
    // When its first release has scrolled off the list, the newest minor is not that new.
    const first = releases.find((r) => top && minorOf(r.version) === minorOf(top) && r.version.patch === 0);
    const overlap = first ? now - Date.parse(first.publishedAt) < OVERLAP_DAYS * 86_400_000 : false;
    return [...byMinor].map(([minor, newest], i): Line => ({ minor, newest, support: i < SUPPORTED_MINORS ? 'yes' : i === SUPPORTED_MINORS && overlap ? 'ending' : 'no' })).reverse();
}

export interface Target {
    kind: 'finish' | 'patch' | 'minor';
    version: Version;
    release: Release | null;
}

/**
 * Where the cluster can go. An upgrade already under way comes first: every
 * part is brought to the newest version any part runs before going further.
 */
export function targets(running: Version[], releases: Release[]): Target[] {
    const low = least(running);
    const high = most(running);
    if (!low || !high) return [];
    const releaseOf = (v: Version) => releases.find((r) => compare(r.version, v) === 0) ?? null;
    const out: Target[] = [];
    if (compare(low, high) < 0) out.push({ kind: 'finish', version: high, release: releaseOf(high) });
    const patch = releases.find((r) => minorOf(r.version) === minorOf(high) && compare(r.version, high) > 0);
    if (patch) out.push({ kind: 'patch', version: patch.version, release: patch });
    const minor = releases.find((r) => r.version.major === high.major && r.version.minor === high.minor + 1);
    if (minor) out.push({ kind: 'minor', version: minor.version, release: minor });
    return out;
}
