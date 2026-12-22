// Clusters to draw, for the tests and for `npm run preview`. The main one is
// halfway through an upgrade, with most of what a real one runs into: flags
// somebody added to the manifests, an argument in kubeadm-config that never
// took effect, a budget that stops a drain, and a worker that is down.
//
// Everything is worked out from a fixed seed, so a screenshot is repeatable.

import manifest from '../plugin.json';
import type { PartName } from './model/cluster.js';

type Obj = K8sDockside.KubeObject;
let uid = 0;
const meta = (name: string, namespace = '', labels: Record<string, string> = {}, annotations: Record<string, string> = {}) => ({ name, ...(namespace ? { namespace } : {}), uid: `u${++uid}`, resourceVersion: '1', labels, annotations });

export interface NodeSpec {
    name: string;
    ip: string;
    kubelet: string;
    /** The control plane's version; a worker has none. */
    plane?: string;
    ready?: boolean;
    cordoned?: boolean;
    os?: string;
    runtime?: string;
    /** Flags beyond kubeadm's own, or instead of them. */
    flags?: Partial<Record<PartName, Record<string, string>>>;
    down?: PartName[];
}

export function node(n: NodeSpec): Obj {
    return {
        metadata: meta(n.name, '', n.plane ? { 'node-role.kubernetes.io/control-plane': '' } : {}),
        spec: n.cordoned ? { unschedulable: true } : {},
        status: {
            conditions: [{ type: 'Ready', status: n.ready === false ? 'Unknown' : 'True' }],
            addresses: [{ type: 'InternalIP', address: n.ip }],
            nodeInfo: { kubeletVersion: `v${n.kubelet}`, osImage: n.os ?? 'Debian GNU/Linux 13 (trixie)', operatingSystem: 'linux', containerRuntimeVersion: n.runtime ?? 'containerd://2.2.1' },
        },
    };
}

const PKI = '/etc/kubernetes/pki';
function ownFlags(part: PartName, n: NodeSpec): Record<string, string> {
    switch (part) {
        case 'kube-apiserver':
            return { 'advertise-address': n.ip, 'allow-privileged': 'true', 'authorization-mode': 'Node,RBAC', 'client-ca-file': `${PKI}/ca.crt`, 'enable-admission-plugins': 'NodeRestriction', 'enable-bootstrap-token-auth': 'true', 'etcd-cafile': `${PKI}/etcd/ca.crt`, 'etcd-certfile': `${PKI}/apiserver-etcd-client.crt`, 'etcd-keyfile': `${PKI}/apiserver-etcd-client.key`, 'etcd-servers': 'https://127.0.0.1:2379', 'secure-port': '6443', 'service-account-issuer': 'https://kubernetes.default.svc.cluster.local', 'service-cluster-ip-range': '10.96.0.0/12', 'tls-cert-file': `${PKI}/apiserver.crt`, 'tls-private-key-file': `${PKI}/apiserver.key` };
        case 'kube-controller-manager':
            return { 'allocate-node-cidrs': 'true', 'bind-address': '127.0.0.1', 'cluster-cidr': '10.244.0.0/16', 'cluster-name': 'kubernetes', controllers: '*,bootstrapsigner,tokencleaner', kubeconfig: '/etc/kubernetes/controller-manager.conf', 'leader-elect': 'true' };
        case 'kube-scheduler':
            return { 'bind-address': '127.0.0.1', kubeconfig: '/etc/kubernetes/scheduler.conf', 'leader-elect': 'true' };
        case 'etcd':
            return { 'advertise-client-urls': `https://${n.ip}:2379`, 'cert-file': `${PKI}/etcd/server.crt`, 'data-dir': '/var/lib/etcd', 'initial-advertise-peer-urls': `https://${n.ip}:2380`, 'initial-cluster': `${n.name}=https://${n.ip}:2380`, 'listen-client-urls': `https://127.0.0.1:2379,https://${n.ip}:2379`, 'listen-metrics-urls': 'http://127.0.0.1:2381', name: n.name };
    }
}

export function staticPods(n: NodeSpec, etcd = true): Obj[] {
    if (!n.plane) return [];
    const parts: PartName[] = ['kube-apiserver', 'kube-controller-manager', 'kube-scheduler', ...(etcd ? (['etcd'] as const) : [])];
    return parts.map((part) => ({
        metadata: meta(`${part}-${n.name}`, 'kube-system', { component: part, tier: 'control-plane' }, { 'kubernetes.io/config.mirror': 'x', ...(part === 'kube-apiserver' ? { 'kubeadm.kubernetes.io/kube-apiserver.advertise-address.endpoint': `${n.ip}:6443` } : {}) }),
        spec: {
            nodeName: n.name,
            containers: [{ name: part, image: `registry.k8s.io/${part}:${part === 'etcd' ? '3.7.0-0' : `v${n.plane}`}`, command: [part, ...Object.entries({ ...ownFlags(part, n), ...n.flags?.[part] }).map(([k, v]) => `--${k}=${v}`)] }],
        },
        status: { phase: 'Running', containerStatuses: [{ ready: !n.down?.includes(part) && n.ready !== false, restartCount: part === 'kube-scheduler' ? 2 : 0 }] },
    }));
}

export function pod(name: string, namespace: string, on: string, labels: Record<string, string> = {}, opts: { owner?: string | null; emptyDir?: boolean } = {}): Obj {
    const owner = opts.owner === undefined ? 'ReplicaSet' : opts.owner;
    return {
        metadata: { ...meta(name, namespace, labels), ...(owner ? { ownerReferences: [{ apiVersion: 'apps/v1', kind: owner, name: 'o', uid: 'o', controller: true }] } : {}) } as Obj['metadata'],
        spec: { nodeName: on, containers: [{ name: 'app' }], volumes: opts.emptyDir ? [{ emptyDir: {} }] : [] },
        status: { phase: 'Running', containerStatuses: [{ ready: true, restartCount: 0 }] },
    };
}

export const budget = (name: string, namespace: string, labels: Record<string, string>, disruptionsAllowed: number): Obj => ({ metadata: meta(name, namespace), spec: { selector: { matchLabels: labels } }, status: { disruptionsAllowed } });
const lease = (name: string, holderIdentity: string): Obj => ({ metadata: meta(name, 'kube-system'), spec: { holderIdentity } });
const workload = (name: string, image: string, n: number): Obj => ({ metadata: meta(name, 'kube-system'), spec: { replicas: n, template: { spec: { containers: [{ name, image }] } } }, status: { readyReplicas: n, numberReady: n, desiredNumberScheduled: n } });

export const CONFIG = (extra = '') => `apiVersion: kubeadm.k8s.io/v1beta4
kind: ClusterConfiguration
kubernetesVersion: v1.37.4
clusterName: kubernetes
controlPlaneEndpoint: k8s.example.internal:6443
certificatesDir: /etc/kubernetes/pki
certificateValidityPeriod: 8760h0m0s
caCertificateValidityPeriod: 87600h0m0s
imageRepository: registry.k8s.io
networking:
  dnsDomain: cluster.local
  podSubnet: 10.244.0.0/16
  serviceSubnet: 10.96.0.0/12
proxy: {}
scheduler: {}
etcd:
  local:
    dataDir: /var/lib/etcd
${extra}`;

export interface Fixture {
    kinds: Record<string, Obj[]>;
    /** Null when there is no kubeadm-config. */
    config: string | null;
    /** Reading kubeadm-config is refused, with this. */
    configError?: string;
}

function cluster(nodes: NodeSpec[], config: string | null, opts: { pods?: Obj[]; budgets?: Obj[]; leases?: Obj[]; etcd?: boolean; configError?: string } = {}): Fixture {
    return {
        kinds: {
            nodes: nodes.map(node),
            pods: [...nodes.flatMap((n) => staticPods(n, opts.etcd ?? true)), ...(opts.pods ?? [])],
            daemonsets: [workload('kube-proxy', 'registry.k8s.io/kube-proxy:v1.37.4', nodes.length), workload('cilium', 'quay.io/cilium/cilium:v1.19.2@sha256:abc', nodes.length)],
            deployments: [workload('coredns', 'registry.k8s.io/coredns/coredns:v1.14.6', 2)],
            leases: opts.leases ?? [],
            poddisruptionbudgets: opts.budgets ?? [],
        },
        config,
        ...(opts.configError ? { configError: opts.configError } : {}),
    };
}

const OIDC = { 'oidc-issuer-url': 'https://login.example.com', 'oidc-client-id': 'kubernetes' };
const HAND = { 'kube-controller-manager': { 'bind-address': '0.0.0.0' } };
const leases = [lease('kube-controller-manager', 'cp2_5b0f'), lease('kube-scheduler', 'cp3_91aa'), lease('plndr-cp-lock', 'cp1')];

export const midway = cluster(
    [
        { name: 'cp1', ip: '10.0.0.11', plane: '1.37.4', kubelet: '1.37.4', flags: { ...HAND, 'kube-apiserver': { ...OIDC, 'audit-policy-file': '/etc/kubernetes/audit.yaml', 'audit-log-path': '/var/log/kubernetes/audit.log' } } },
        { name: 'cp2', ip: '10.0.0.12', plane: '1.37.4', kubelet: '1.37.2', cordoned: true, flags: { ...HAND, 'kube-apiserver': OIDC } },
        { name: 'cp3', ip: '10.0.0.13', plane: '1.37.2', kubelet: '1.37.2', flags: { ...HAND, 'kube-apiserver': OIDC } },
        { name: 'worker-1', ip: '10.0.0.21', kubelet: '1.37.2' },
        { name: 'worker-2', ip: '10.0.0.22', kubelet: '1.37.2' },
        { name: 'worker-3', ip: '10.0.0.23', kubelet: '1.37.2', ready: false },
        { name: 'worker-4', ip: '10.0.0.24', kubelet: '1.37.2', os: 'Rocky Linux 9.6 (Blue Onyx)' },
    ],
    CONFIG('apiServer:\n  extraArgs:\n    - name: event-ttl\n      value: 24h\n'),
    {
        leases,
        pods: [
            pod('cart-7d9c-x2k', 'shop', 'worker-1', { app: 'cart' }, { emptyDir: true }),
            pod('orders-db-0', 'shop', 'worker-1', { app: 'orders-db' }, { owner: 'StatefulSet' }),
            pod('debug', 'default', 'worker-2', {}, { owner: null }),
            pod('instance-manager-a1', 'longhorn-system', 'worker-2', { 'longhorn.io/node': 'worker-2' }, { owner: 'InstanceManager' }),
            pod('cilium-9x', 'kube-system', 'worker-1', {}, { owner: 'DaemonSet', emptyDir: true }),
        ],
        budgets: [budget('orders-db', 'shop', { app: 'orders-db' }, 0), budget('instance-manager-a1', 'longhorn-system', { 'longhorn.io/node': 'worker-2' }, 0), budget('cart', 'shop', { app: 'cart' }, 1)],
    },
);

const three = (v: string): NodeSpec[] => [1, 2, 3].map((i) => ({ name: `cp${i}`, ip: `10.0.0.1${i}`, plane: v, kubelet: v, runtime: 'cri-o://1.37.5' }));
const crew = (v: string, n: number): NodeSpec[] => Array.from({ length: n }, (_, i) => ({ name: `worker-${i + 1}`, ip: `10.0.1.${i + 1}`, kubelet: v, runtime: 'cri-o://1.37.5' }));

/** Everything well, and 1.38 is out. */
export const calm = cluster([...three('1.37.4'), ...crew('1.37.4', 5)], CONFIG(), { leases, pods: [pod('cart-7d9c-x2k', 'shop', 'worker-1', { app: 'cart' })] });
/** One machine, set up long ago, whose configuration may not be read. */
export const lone = cluster([{ name: 'box', ip: '192.0.2.5', plane: '1.36.8', kubelet: '1.36.8', os: 'Ubuntu 24.04.3 LTS', flags: { 'kube-apiserver': OIDC } }], null, { configError: 'configmaps "kubeadm-config" is forbidden: cannot get resource "configmaps"' });
/** etcd elsewhere, and more workers than fit as cards. */
export const wide = cluster([...three('1.37.4'), ...crew('1.37.4', 60)], CONFIG().replace(/etcd:[\s\S]*$/, 'etcd:\n  external:\n    endpoints: [https://10.0.9.1:2379, https://10.0.9.2:2379, https://10.0.9.3:2379]\n'), { etcd: false, leases });
/** Not kubeadm's: k3s has no static pods and no configuration. */
export const foreign = cluster([{ name: 'k3s-1', ip: '10.1.0.1', kubelet: '1.37.4', runtime: 'containerd://2.2.1-k3s1' }], null);
export const CLUSTERS = { midway, calm, lone, wide, foreign };

// ----- the releases ---------------------------------------------------------------

const release = (tag: string, publishedAt: string): K8sDockside.GitHubRelease => ({ tag, name: tag, prerelease: tag.includes('-'), draft: false, publishedAt, url: `https://github.com/kubernetes/kubernetes/releases/tag/${tag}` });
export const RELEASES = [release('v1.39.0-alpha.0', '2026-12-17T00:00:00Z'), release('v1.38.0', '2026-12-16T00:00:00Z'), release('v1.37.4', '2026-12-09T00:00:00Z'), release('v1.36.8', '2026-12-09T00:00:00Z'), release('v1.35.12', '2026-12-09T00:00:00Z'), release('v1.38.0-rc.1', '2026-12-02T00:00:00Z'), release('v1.37.3', '2026-11-11T00:00:00Z'), release('v1.37.2', '2026-10-14T00:00:00Z'), release('v1.34.14', '2026-10-14T00:00:00Z')];

// ----- the graphs --------------------------------------------------------------

function random(seed: number): () => number {
    return () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
    };
}

type Shape = [base: number, wobble: number, growth?: number];
const MiB = 1024 ** 2;
const PER_SERVER: Record<string, Shape[]> = {
    'api-rate': [[84, 0.12], [61, 0.12], [57, 0.12]],
    'api-latency': [[0.041, 0.2], [0.046, 0.25], [0.039, 0.2]],
    'api-errors': [[0, 0], [0.0008, 1.2], [0, 0]],
    'etcd-latency': [[0.0062, 0.15], [0.0071, 0.2], [0.0065, 0.15]],
    'etcd-size': [[312 * MiB, 0.002, 0.04], [314 * MiB, 0.002, 0.04], [309 * MiB, 0.002, 0.04]],
    inflight: [[4, 0.5], [3, 0.5], [3, 0.5]],
};

export interface PanelOptions {
    /** No metrics source at all. */
    none?: boolean;
    /** Days left on the first node's kubelet certificate. */
    certDays?: number;
    /** `group, version, resource, removed_release` of each deprecated API in use. */
    deprecated?: [string, string, string, string][];
}

/** The plugin's charts as the app would answer them, for the ids the manifest declares. */
export function panel(kinds: Fixture['kinds'], minutes = 360, opts: PanelOptions = {}): K8sDockside.ChartsPanel {
    const step = Math.max(15, (minutes * 60) / 120);
    const now = Date.UTC(2026, 11, 22, 14, 0) / 1000;
    const steps = 120;
    const nodes = (kinds.nodes ?? []) as { metadata: { name: string; labels?: Record<string, string> }; status?: { addresses?: { address: string }[] } }[];
    const servers = nodes.filter((n) => n.metadata.labels?.['node-role.kubernetes.io/control-plane'] !== undefined);
    const line = (name: string, [base, wobble, growth = 0]: Shape, seed: number): K8sDockside.ChartSeries => {
        const rnd = random(seed);
        let drift = 0;
        return {
            name,
            points: Array.from({ length: steps + 1 }, (_, i) => {
                drift = drift * 0.86 + (rnd() - 0.5) * wobble;
                const day = wobble > 0.02 ? Math.sin((i / steps) * 6.3 + seed) * wobble * 0.6 : 0;
                return { t: now - (steps - i) * step, v: base * (1 + growth * (i / steps - 1)) * Math.max(0, 1 + drift + day) };
            }),
        };
    };
    const series = (id: string): K8sDockside.ChartSeries[] => {
        if (id === 'kubelet-cert-days') return nodes.slice(0, 8).map((n, i) => line(n.metadata.name, [i === 0 && opts.certDays !== undefined ? opts.certDays : 214 + i * 9, 0], i));
        if (id === 'deprecated-apis') return (opts.deprecated ?? []).map(([group, version, resource, removed]) => line(`group=${group}, removed_release=${removed}, resource=${resource}, version=${version}`, [1, 0], 1));
        return servers.map((n, i) => line(`${n.status?.addresses?.[0]?.address}:6443`, PER_SERVER[id]?.[i % 3] ?? [1, 0], id.length * 7919 + i * 104729 + 1));
    };
    const service = opts.none ? '' : 'prometheus-operated';
    const namespace = opts.none ? '' : 'monitoring';
    return {
        attached: true,
        source: { endpoint: { namespace, service, port: 'http', path: '', url: '', source: 'discovered' }, configured: '', available: !opts.none, error: '', describe: opts.none ? '' : `${namespace}/${service}:http` },
        range: minutes,
        charts: opts.none ? [] : (manifest.charts as { id: string; label: string; unit: string; description: string }[]).map((c) => ({ pluginId: 'kubeadm', pluginName: 'kubeadm', id: c.id, label: c.label, unit: c.unit, description: c.description, series: series(c.id), error: '' })),
    };
}

export interface BridgeOptions extends PanelOptions {
    theme?: string;
    /** Why the releases cannot be looked up. */
    offline?: string;
    /** What the app says of ssh: there, missing, or refused as in the web version. */
    ssh?: 'missing' | 'refused';
    /** What the page has kept, by key; written to as well. */
    kept?: Record<string, unknown>;
    /** Every command the page asked to run. */
    ran?: K8sDockside.ToolRunRequest[];
    /** Why running one fails. */
    runFails?: string;
    /** Kinds whose list is refused. */
    refuse?: string[];
    say?: (text: string) => void;
    go?: (view: string) => void;
}

/** A stand-in for the app's bridge, over one of the clusters above. */
export function fakeBridge(fixture: Fixture, opts: BridgeOptions = {}): K8sDockside.Bridge {
    const say = opts.say ?? (() => undefined);
    const kept = opts.kept ?? {};
    let key = '';
    const ssh = () => ({ id: 'ssh', label: 'SSH', tool: { found: opts.ssh !== 'missing', path: '', version: '', reason: '' }, files: [{ id: 'key', label: 'SSH key', path: key, source: key ? 'configured' : '', exists: !!key }] });
    const declared = new Set(['nodes', ...manifest.ui.kinds]);
    const bridge = {
        ready: async () => ({ pluginId: 'kubeadm', contextId: 'c', contextName: 'prod-eu-west', plugin: { version: manifest.version, links: manifest.links }, theme: { base: opts.theme ?? 'dark', tokens: {} } }),
        list: async ({ kind, namespace }: { kind: string; namespace?: string }) => {
            if (!declared.has(kind)) throw new Error(`the manifest does not declare ${kind}`);
            if (opts.refuse?.includes(kind)) throw new Error(`${kind} is forbidden`);
            return (fixture.kinds[kind] ?? []).filter((o) => !namespace || o.metadata.namespace === namespace);
        },
        get: async ({ kind, name }: { kind: string; name: string }) => {
            if (!declared.has(kind)) throw new Error(`the manifest does not declare ${kind}`);
            if (fixture.configError) throw new Error(fixture.configError);
            if (name !== 'kubeadm-config' || fixture.config === null) throw new Error(`${kind} "${name}" not found`);
            return { metadata: meta(name, 'kube-system'), data: { ClusterConfiguration: fixture.config } };
        },
        charts: async ({ minutes }: { minutes?: number } = {}) => panel(fixture.kinds, minutes, opts),
        releases: async () => {
            if (opts.offline) throw new Error(opts.offline);
            return Object.assign([...RELEASES], { repo: 'kubernetes/kubernetes', fetchedAt: '', stale: false, error: '' });
        },
        tools: {
            status: async () => {
                if (opts.ssh === 'refused') throw new Error('only in the desktop app');
                return ssh();
            },
            chooseFile: async () => ((key = '/home/me/.ssh/cluster_key'), ssh()),
            forgetFile: async () => ((key = ''), ssh()),
            run: async (request: K8sDockside.ToolRunRequest) => {
                opts.ran?.push(request);
                if (opts.runFails) throw new Error(opts.runFails);
                say(`Asks to run: ssh ${request.args.join(' ')}`);
                return { command: '' };
            },
        },
        storage: { get: async (k: string) => kept[k] ?? null, set: async (k: string, v: unknown) => ((kept[k] = structuredClone(v)), null) },
        on: () => () => undefined,
        open: async (ref: { kind: string; name?: string }) => say(`Opens ${ref.kind} ${ref.name ?? ''}`),
        openView: async (id: string) => (opts.go ? opts.go(id) : undefined),
        openUrl: async (url: string) => say(`Opens ${url}`),
    };
    return bridge as unknown as K8sDockside.Bridge;
}

/** One of the clusters as `clusterFrom` takes it. */
export function reading(f: Fixture) {
    const k = f.kinds;
    return { nodes: k.nodes ?? [], pods: k.pods ?? [], daemonsets: k.daemonsets ?? [], deployments: k.deployments ?? [], leases: k.leases ?? [], config: f.config ?? '', configError: f.configError ?? '' };
}
export { cluster as makeCluster };
