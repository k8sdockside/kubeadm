// The flags the control plane runs with, compared two ways: one control plane
// against another, and what runs against what kubeadm would write.
//
// The second matters because `kubeadm upgrade` writes the manifests again from
// the kubeadm-config ConfigMap. A flag somebody added to a manifest by hand is
// gone after it, usually noticed when sign-in or audit logging stops.

import { dump } from 'js-yaml';
import type { Cluster, ExtraArg, Machine, PartName } from './cluster.js';
import { controlPlanes } from './cluster.js';

/** What kubeadm itself sets, by any version since 1.25. */
const OWN: Record<PartName, string[]> = {
    'kube-apiserver': ['advertise-address', 'allow-privileged', 'authorization-mode', 'client-ca-file', 'enable-admission-plugins', 'enable-bootstrap-token-auth', 'etcd-cafile', 'etcd-certfile', 'etcd-keyfile', 'etcd-servers', 'kubelet-client-certificate', 'kubelet-client-key', 'kubelet-preferred-address-types', 'proxy-client-cert-file', 'proxy-client-key-file', 'requestheader-allowed-names', 'requestheader-client-ca-file', 'requestheader-extra-headers-prefix', 'requestheader-group-headers', 'requestheader-username-headers', 'secure-port', 'service-account-issuer', 'service-account-key-file', 'service-account-signing-key-file', 'service-cluster-ip-range', 'tls-cert-file', 'tls-private-key-file'],
    'kube-controller-manager': ['allocate-node-cidrs', 'authentication-kubeconfig', 'authorization-kubeconfig', 'bind-address', 'client-ca-file', 'cluster-cidr', 'cluster-name', 'cluster-signing-cert-file', 'cluster-signing-key-file', 'controllers', 'kubeconfig', 'leader-elect', 'requestheader-client-ca-file', 'root-ca-file', 'service-account-private-key-file', 'service-cluster-ip-range', 'use-service-account-credentials'],
    'kube-scheduler': ['authentication-kubeconfig', 'authorization-kubeconfig', 'bind-address', 'kubeconfig', 'leader-elect'],
    etcd: ['advertise-client-urls', 'cert-file', 'client-cert-auth', 'data-dir', 'experimental-initial-corrupt-check', 'experimental-watch-progress-notify-interval', 'feature-gates', 'initial-advertise-peer-urls', 'initial-cluster', 'initial-cluster-state', 'key-file', 'listen-client-urls', 'listen-metrics-urls', 'listen-peer-urls', 'name', 'peer-cert-file', 'peer-client-cert-auth', 'peer-key-file', 'peer-trusted-ca-file', 'snapshot-count', 'trusted-ca-file', 'watch-progress-notify-interval'],
};

/**
 * Flags kubeadm always writes with the same value, so that a different one was
 * put there by hand. An upgrade writes kubeadm's value again.
 */
const FIXED: Partial<Record<PartName, Record<string, { is: RegExp; writes: string }>>> = {
    'kube-apiserver': { 'authorization-mode': { is: /^Node,RBAC$/, writes: 'Node,RBAC' }, 'enable-admission-plugins': { is: /^NodeRestriction$/, writes: 'NodeRestriction' } },
    'kube-controller-manager': { 'bind-address': { is: /^(127\.0\.0\.1|::1)$/, writes: '127.0.0.1' } },
    'kube-scheduler': { 'bind-address': { is: /^(127\.0\.0\.1|::1)$/, writes: '127.0.0.1' } },
    etcd: { 'listen-metrics-urls': { is: /^http:\/\/(127\.0\.0\.1|\[::1\]):2381$/, writes: 'http://127.0.0.1:2381' } },
};

/** Written when a member joins, from who was there at the time; never the same twice, and not read again. */
const PER_MEMBER = new Set(['initial-cluster', 'initial-cluster-state']);

export function parseFlags(args: string[]): Map<string, string> {
    const out = new Map<string, string>();
    for (const arg of args) {
        const m = /^--([^=]+)(?:=([\s\S]*))?$/.exec(arg);
        if (!m?.[1]) continue;
        const value = m[2] ?? 'true';
        const before = out.get(m[1]);
        out.set(m[1], before === undefined ? value : `${before},${value}`);
    }
    return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A value with the node's own address and name taken out, so that nodes compare. */
export function withoutNode(value: string, m: Pick<Machine, 'ip' | 'name'>): string {
    let v = value;
    if (m.ip) v = v.replace(new RegExp(`(?<![\\d.])${escape(m.ip)}(?![\\d.])`, 'g'), '<node address>');
    return v === m.name ? '<node name>' : v;
}

export interface FlagRow {
    flag: string;
    /** Per control plane, in order; null where it is not set. */
    values: { node: string; value: string | null }[];
    differs: boolean;
    /** Differs, and is meant to. */
    perMember: boolean;
    /**
     * kubeadm sets it, or the configuration does. `changed` is a flag kubeadm
     * sets, with a value it would not; `unknown` one that neither has.
     */
    origin: 'kubeadm' | 'config' | 'changed' | 'unknown';
    /** What kubeadm writes, for `changed`. */
    writes: string;
}

export function flagRows(c: Cluster, part: PartName): FlagRow[] {
    const nodes = controlPlanes(c).filter((m) => m.parts[part]);
    const flags = nodes.map((m) => parseFlags(m.parts[part]?.args ?? []));
    const names = [...new Set(flags.flatMap((f) => [...f.keys()]))].sort();
    const extra = new Set((c.config?.extraArgs[part] ?? []).map((a) => a.name));
    return names.map((flag) => {
        const values = nodes.map((m, i) => ({ node: m.name, value: flags[i]?.get(flag) ?? null }));
        const seen = new Set(nodes.map((m, i) => (values[i]?.value === null || values[i]?.value === undefined ? null : withoutNode(values[i]?.value ?? '', m))));
        const fixed = FIXED[part]?.[flag];
        const changed = fixed && values.some((v) => v.value !== null && !fixed.is.test(v.value));
        const origin = extra.has(flag) ? 'config' : changed ? 'changed' : OWN[part].includes(flag) ? 'kubeadm' : 'unknown';
        return { flag, values, differs: seen.size > 1, perMember: PER_MEMBER.has(flag), origin, writes: origin === 'changed' ? (fixed?.writes ?? '') : '' };
    });
}

export interface Drift {
    part: PartName;
    kind: 'lost' | 'not-applied' | 'uneven';
    flag: string;
    detail: string;
}

/**
 * Everything the next upgrade would change without being asked, and every
 * place the control planes disagree. Without the configuration, nothing can
 * be said about what would be lost, so nothing is.
 */
export function drift(c: Cluster, parts: readonly PartName[]): Drift[] {
    const out: Drift[] = [];
    for (const part of parts) {
        const rows = flagRows(c, part);
        if (!rows.length) continue;
        for (const row of rows) {
            const on = row.values.filter((v) => v.value !== null).map((v) => v.node);
            if (c.config && row.origin === 'unknown') out.push({ part, kind: 'lost', flag: row.flag, detail: `Set on ${on.join(', ')}, but not in kubeadm-config.` });
            else if (c.config && row.origin === 'changed') out.push({ part, kind: 'lost', flag: row.flag, detail: `kubeadm writes ${row.writes}, and kubeadm-config says nothing else.` });
            else if (row.differs && !row.perMember) out.push({ part, kind: 'uneven', flag: row.flag, detail: on.length < row.values.length ? `Set on ${on.join(', ')} only.` : 'The control planes have different values.' });
        }
        for (const arg of c.config?.extraArgs[part] ?? []) {
            const without = rows.find((r) => r.flag === arg.name)?.values.filter((v) => !holds(v.value, arg, c.config?.extraArgs[part] ?? [])) ?? null;
            if (without === null) out.push({ part, kind: 'not-applied', flag: arg.name, detail: `kubeadm-config has ${arg.value || 'it'}, but no control plane runs with it.` });
            else if (without.length) out.push({ part, kind: 'not-applied', flag: arg.name, detail: `kubeadm-config has ${arg.value}, which ${without.map((v) => v.node).join(', ')} ${without.length === 1 ? 'does' : 'do'} not run with.` });
        }
    }
    return out;
}

/** A flag given more than once in the configuration is joined here, as `parseFlags` joins it. */
function holds(value: string | null, arg: ExtraArg, all: ExtraArg[]): boolean {
    if (value === null) return false;
    return value === all.filter((a) => a.name === arg.name).map((a) => a.value).join(',') || value.split(',').includes(arg.value);
}

const SECTION: Record<PartName, [string, string?]> = { 'kube-apiserver': ['apiServer'], 'kube-controller-manager': ['controllerManager'], 'kube-scheduler': ['scheduler'], etcd: ['etcd', 'local'] };

/**
 * The part of ClusterConfiguration that would keep the flags an upgrade
 * drops: what the configuration has already, and those. Empty when none are.
 */
export function keepingConfig(c: Cluster, all: Drift[]): string {
    const out: Record<string, unknown> = {};
    // v1beta3 and older have a map; a list came with v1beta4.
    const asMap = /v1beta[123]$/.test(c.config?.apiVersion ?? '');
    for (const part of Object.keys(SECTION) as PartName[]) {
        const lost = all.filter((d) => d.part === part && d.kind === 'lost');
        if (!lost.length) continue;
        const rows = flagRows(c, part);
        const args: ExtraArg[] = [...(c.config?.extraArgs[part] ?? [])];
        for (const d of lost) args.push({ name: d.flag, value: rows.find((r) => r.flag === d.flag)?.values.find((v) => v.value !== null)?.value ?? '' });
        const body = { extraArgs: asMap ? Object.fromEntries(args.map((a) => [a.name, a.value])) : args };
        const [section, inner] = SECTION[part];
        out[section] = inner ? { [inner]: body } : body;
    }
    return Object.keys(out).length ? dump(out, { lineWidth: -1 }).trimEnd() : '';
}

export interface Feature {
    label: string;
    /** The control planes that have it on. */
    on: string[];
    everywhere: boolean;
    detail: string;
    url: string;
}

/** Things kubeadm leaves off that a cluster people depend on usually wants. */
export function features(c: Cluster): Feature[] {
    const nodes = controlPlanes(c).filter((m) => m.parts['kube-apiserver']);
    if (!nodes.length) return [];
    const has = (m: Machine, part: PartName, flag: string, ok: (v: string) => boolean = Boolean) => ok(parseFlags(m.parts[part]?.args ?? []).get(flag) ?? '');
    const where = (test: (m: Machine) => boolean) => {
        const on = nodes.filter(test).map((m) => m.name);
        return { on, everywhere: on.length === nodes.length };
    };
    const reachable = (v: string) => v !== '' && v.split(',').some((a) => !/127\.0\.0\.1|localhost|\[::1\]/.test(a));
    const docs = 'https://kubernetes.io/docs/tasks/';
    const out: Feature[] = [
        { label: 'Encryption of Secrets in etcd', ...where((m) => has(m, 'kube-apiserver', 'encryption-provider-config')), detail: 'Without it, a copy of etcd’s disk or of a snapshot holds every Secret readable.', url: `${docs}administer-cluster/encrypt-data/` },
        { label: 'Audit log', ...where((m) => has(m, 'kube-apiserver', 'audit-policy-file')), detail: 'Without it, nothing records who changed or read what.', url: `${docs}debug/debug-cluster/audit/` },
        { label: 'Controller manager and scheduler metrics', ...where((m) => has(m, 'kube-controller-manager', 'bind-address', reachable) && has(m, 'kube-scheduler', 'bind-address', reachable)), detail: 'Unless both listen beyond 127.0.0.1, a Prometheus cannot scrape them.', url: 'https://kubernetes.io/docs/concepts/cluster-administration/system-metrics/' },
    ];
    if (nodes.some((m) => m.parts.etcd)) out.push({ label: 'etcd metrics', ...where((m) => has(m, 'etcd', 'listen-metrics-urls', reachable)), detail: 'etcd listens for them on 127.0.0.1 only, so a Prometheus cannot scrape it.', url: 'https://etcd.io/docs/latest/op-guide/monitoring/' });
    return out;
}
