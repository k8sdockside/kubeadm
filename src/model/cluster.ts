// The cluster as kubeadm made it: its nodes, the control plane running as
// static pods on some of them, and the configuration kubeadm keeps in the
// kube-system namespace for its next run.

import { load } from 'js-yaml';
import { compare, most, parse, type Version } from './version.js';

export const PARTS = ['kube-apiserver', 'kube-controller-manager', 'kube-scheduler', 'etcd'] as const;
export type PartName = (typeof PARTS)[number];
export const PART_LABEL: Record<PartName, string> = { 'kube-apiserver': 'API server', 'kube-controller-manager': 'Controller manager', 'kube-scheduler': 'Scheduler', etcd: 'etcd' };

export interface Part {
    name: PartName;
    pod: string;
    node: string;
    version: Version | null;
    ready: boolean;
    restarts: number;
    /** Everything after the program's name, as the manifest has it. */
    args: string[];
}

export interface Machine {
    name: string;
    ip: string;
    controlPlane: boolean;
    ready: boolean;
    cordoned: boolean;
    kubelet: Version | null;
    osImage: string;
    os: string;
    runtime: string;
    parts: Partial<Record<PartName, Part>>;
}

export interface ExtraArg {
    name: string;
    value: string;
}

export interface KubeadmConfig {
    /** `kubeadm.k8s.io/v1beta4`: how extraArgs are written depends on it. */
    apiVersion: string;
    version: Version | null;
    endpoint: string;
    clusterName: string;
    podSubnet: string;
    serviceSubnet: string;
    dnsDomain: string;
    imageRepository: string;
    certificatesDir: string;
    /** As kubeadm writes it, `8760h0m0s`; empty before v1beta4, where it was always a year. */
    certificateValidity: string;
    caValidity: string;
    externalEtcd: string[];
    proxyDisabled: boolean;
    extraArgs: Record<PartName, ExtraArg[]>;
}

export interface Addon {
    name: string;
    kind: string;
    object: string;
    version: string;
    ready: number;
    want: number;
}

export interface Cluster {
    machines: Machine[];
    /** Null when kubeadm-config is not there, or may not be read (`configError`). */
    config: KubeadmConfig | null;
    configError: string;
    /** Which node holds each lock, where that could be read. */
    leaders: Partial<Record<PartName, string>>;
    /** The node kube-vip has the shared address on, when it is used. */
    vip: string;
    addons: Addon[];
    network: string;
    /** kubeadm left its mark on the pods, whether or not the configuration can be read. */
    kubeadm: boolean;
}

// ----- the shapes read --------------------------------------------------------

type Obj = K8sDockside.KubeObject;
interface Container {
    name?: string;
    image?: string;
    command?: string[];
    args?: string[];
}
export interface PodObject extends Obj {
    spec?: { nodeName?: string; containers?: Container[]; volumes?: { emptyDir?: unknown }[] };
    status?: { phase?: string; containerStatuses?: { ready?: boolean; restartCount?: number }[] };
}
interface NodeObject extends Obj {
    spec?: { unschedulable?: boolean };
    status?: { conditions?: { type: string; status: string }[]; addresses?: { type: string; address: string }[]; nodeInfo?: { kubeletVersion?: string; osImage?: string; operatingSystem?: string; containerRuntimeVersion?: string } };
}
interface WorkloadObject extends Obj {
    spec?: { replicas?: number; template?: { spec?: { containers?: Container[] } } };
    status?: { readyReplicas?: number; numberReady?: number; desiredNumberScheduled?: number };
}

function machine(node: NodeObject): Machine {
    const labels = node.metadata.labels ?? {};
    const info = node.status?.nodeInfo ?? {};
    return {
        name: node.metadata.name,
        ip: node.status?.addresses?.find((a) => a.type === 'InternalIP')?.address ?? '',
        // `master` is what kubeadm set before 1.24.
        controlPlane: 'node-role.kubernetes.io/control-plane' in labels || 'node-role.kubernetes.io/master' in labels,
        ready: node.status?.conditions?.find((c) => c.type === 'Ready')?.status === 'True',
        cordoned: node.spec?.unschedulable === true,
        kubelet: parse(info.kubeletVersion),
        osImage: info.osImage ?? '',
        os: info.operatingSystem ?? 'linux',
        runtime: info.containerRuntimeVersion ?? '',
        parts: {},
    };
}

function part(pod: PodObject): Part | null {
    const name = pod.metadata.labels?.component as PartName;
    if (!PARTS.includes(name)) return null;
    const main = pod.spec?.containers?.find((c) => c.name === name) ?? pod.spec?.containers?.[0];
    const status = pod.status?.containerStatuses ?? [];
    return {
        name,
        pod: pod.metadata.name,
        node: pod.spec?.nodeName ?? '',
        version: parse(main?.image),
        ready: status.length > 0 && status.every((s) => s.ready),
        restarts: status.reduce((n, s) => n + (s.restartCount ?? 0), 0),
        args: [...(main?.command ?? []), ...(main?.args ?? [])].filter((a) => a.startsWith('--')),
    };
}

type Tree = Record<string, unknown>;
const tree = (v: unknown): Tree => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Tree) : {});
const text = (v: unknown): string => (typeof v === 'string' || typeof v === 'number' ? String(v) : '');

/** v1beta4 has a list of names and values, everything before it a map. */
function extraArgs(v: unknown): ExtraArg[] {
    if (Array.isArray(v)) return v.map(tree).map((a) => ({ name: text(a.name), value: text(a.value) })).filter((a) => a.name);
    return Object.entries(tree(v)).map(([name, value]) => ({ name, value: String(value) }));
}

export function readConfig(yaml: string): KubeadmConfig | null {
    let c: Tree;
    try {
        c = tree(load(yaml));
    } catch {
        return null;
    }
    if (!Object.keys(c).length) return null;
    const net = tree(c.networking);
    const etcd = tree(c.etcd);
    const external = tree(etcd.external).endpoints;
    return {
        apiVersion: text(c.apiVersion),
        version: parse(text(c.kubernetesVersion)),
        endpoint: text(c.controlPlaneEndpoint),
        clusterName: text(c.clusterName),
        podSubnet: text(net.podSubnet),
        serviceSubnet: text(net.serviceSubnet),
        dnsDomain: text(net.dnsDomain),
        imageRepository: text(c.imageRepository),
        certificatesDir: text(c.certificatesDir) || '/etc/kubernetes/pki',
        certificateValidity: text(c.certificateValidityPeriod),
        caValidity: text(c.caCertificateValidityPeriod),
        externalEtcd: Array.isArray(external) ? external.map(text).filter(Boolean) : [],
        proxyDisabled: tree(c.proxy).disabled === true,
        extraArgs: {
            'kube-apiserver': extraArgs(tree(c.apiServer).extraArgs),
            'kube-controller-manager': extraArgs(tree(c.controllerManager).extraArgs),
            'kube-scheduler': extraArgs(tree(c.scheduler).extraArgs),
            etcd: extraArgs(tree(etcd.local).extraArgs),
        },
    };
}

/** What gives pods their network, by the DaemonSet each is known for. */
const NETWORKS: [RegExp, string][] = [
    [/^cilium$/, 'Cilium'],
    [/^calico-node$/, 'Calico'],
    [/^kube-flannel/, 'Flannel'],
    [/^kube-ovn-cni$/, 'Kube-OVN'],
    [/^weave-net$/, 'Weave Net'],
    [/^antrea-agent$/, 'Antrea'],
    [/^kube-router$/, 'kube-router'],
];

const tagOf = (image = '') => /:([^:@/]+)(?:@|$)/.exec(image)?.[1] ?? '';

function addonsFrom(daemonsets: WorkloadObject[], deployments: WorkloadObject[]): { addons: Addon[]; network: string } {
    const addons: Addon[] = [];
    let network = '';
    const add = (w: WorkloadObject, kind: string, name: string) => {
        const want = kind === 'daemonsets' ? (w.status?.desiredNumberScheduled ?? 0) : (w.spec?.replicas ?? 1);
        const ready = (kind === 'daemonsets' ? w.status?.numberReady : w.status?.readyReplicas) ?? 0;
        addons.push({ name, kind, object: `${w.metadata.namespace}/${w.metadata.name}`, version: tagOf(w.spec?.template?.spec?.containers?.[0]?.image), ready, want });
    };
    for (const d of deployments) if (d.metadata.namespace === 'kube-system' && d.metadata.name === 'coredns') add(d, 'deployments', 'CoreDNS');
    for (const d of daemonsets) {
        if (d.metadata.namespace === 'kube-system' && d.metadata.name === 'kube-proxy') add(d, 'daemonsets', 'kube-proxy');
        const known = NETWORKS.find(([re]) => re.test(d.metadata.name));
        if (known && !network) {
            network = known[1];
            add(d, 'daemonsets', network);
        }
    }
    return { addons, network };
}

export interface Reading {
    nodes: Obj[];
    /** At least the static pods in kube-system. */
    pods: Obj[];
    daemonsets: Obj[];
    deployments: Obj[];
    leases: Obj[];
    /** `ClusterConfiguration` out of the kubeadm-config ConfigMap; empty when there is none. */
    config: string;
    configError: string;
}

export function clusterFrom(r: Reading): Cluster {
    const machines = r.nodes.map((n) => machine(n as NodeObject));
    let kubeadm = r.config !== '';
    for (const pod of r.pods as PodObject[]) {
        if (pod.metadata.namespace !== 'kube-system' || pod.metadata.labels?.tier !== 'control-plane') continue;
        if (Object.keys(pod.metadata.annotations ?? {}).some((k) => k.startsWith('kubeadm.kubernetes.io/'))) kubeadm = true;
        const p = part(pod);
        const on = machines.find((m) => m.name === p?.node);
        if (p && on) {
            on.parts[p.name] = p;
            on.controlPlane = true;
        }
    }
    machines.sort((a, b) => Number(b.controlPlane) - Number(a.controlPlane) || a.name.localeCompare(b.name, undefined, { numeric: true }));
    // A holder is `cp2_<uuid>`; the node names are known, so match those rather than guess where one ends.
    const holder = (lease: string) => {
        const o = r.leases.find((l) => l.metadata.namespace === 'kube-system' && l.metadata.name === lease);
        const id = text(tree(o?.spec).holderIdentity);
        return machines.find((m) => id === m.name || id.startsWith(`${m.name}_`))?.name ?? '';
    };
    const leaders: Cluster['leaders'] = {};
    for (const name of ['kube-controller-manager', 'kube-scheduler'] as const) {
        const node = holder(name);
        if (node) leaders[name] = node;
    }
    return { machines, config: r.config ? readConfig(r.config) : null, configError: r.configError, leaders, vip: holder('plndr-cp-lock'), kubeadm, ...addonsFrom(r.daemonsets as WorkloadObject[], r.deployments as WorkloadObject[]) };
}

// ----- questions about it --------------------------------------------------------

export const controlPlanes = (c: Cluster) => c.machines.filter((m) => m.controlPlane);
export const workers = (c: Cluster) => c.machines.filter((m) => !m.controlPlane);
/** The parts that carry Kubernetes' own version; etcd has one of its own. */
export const VERSIONED = PARTS.filter((p) => p !== 'etcd');

export function runningVersions(c: Cluster): Version[] {
    return c.machines.flatMap((m) => [m.kubelet, ...VERSIONED.map((p) => m.parts[p]?.version ?? null)]).filter((v): v is Version => v !== null);
}

/** The version the cluster is on: the newest API server's. */
export function clusterVersion(c: Cluster): Version | null {
    return most(controlPlanes(c).flatMap((m) => m.parts['kube-apiserver']?.version ?? [])) ?? c.config?.version ?? null;
}

export interface Quorum {
    external: boolean;
    members: number;
    ready: number;
    /** How many more members can be lost before etcd stops taking writes. */
    spare: number;
}

export function quorum(c: Cluster): Quorum {
    if (c.config?.externalEtcd.length) return { external: true, members: c.config.externalEtcd.length, ready: 0, spare: 0 };
    const all = c.machines.flatMap((m) => m.parts.etcd ?? []);
    const ready = all.filter((p) => p.ready).length;
    return { external: false, members: all.length, ready, spare: Math.max(-1, ready - (Math.floor(all.length / 2) + 1)) };
}

export interface Issue {
    tone: 'error' | 'warn';
    title: string;
    detail: string;
    view?: string;
    ref?: K8sDockside.ObjectRef;
}

/** What is wrong, worst first. Upgrades that are merely available are not problems. */
export function issues(c: Cluster): Issue[] {
    const out: Issue[] = [];
    const q = quorum(c);
    if (!q.external && q.members > 0) {
        if (q.spare < 0) out.push({ tone: 'error', title: 'etcd has lost its majority', detail: `${q.ready} of ${q.members} members are ready. The cluster cannot be changed until a majority is back.` });
        else if (q.members > 1 && q.members % 2 === 0) out.push({ tone: 'warn', title: `etcd has ${q.members} members`, detail: `An even number survives no more losses than ${q.members - 1} would, and needs one more member to agree on every write.` });
        if (q.spare === 0 && q.ready < q.members) out.push({ tone: 'error', title: 'etcd cannot lose another member', detail: `${q.ready} of ${q.members} members are ready, which is exactly a majority.` });
    }
    for (const m of c.machines) {
        if (!m.ready) out.push({ tone: m.controlPlane ? 'error' : 'warn', title: `${m.name} is not ready`, detail: m.controlPlane ? 'A control plane is down.' : 'Its pods are moved to other nodes after five minutes.', ref: { kind: 'nodes', name: m.name } });
        if (m.controlPlane) {
            for (const name of PARTS) {
                const p = m.parts[name];
                if (p && !p.ready) out.push({ tone: 'error', title: `${PART_LABEL[name]} on ${m.name} is not ready`, detail: 'It is a static pod: the kubelet on that node starts it from /etc/kubernetes/manifests.', ref: { kind: 'pods', namespace: 'kube-system', name: p.pod } });
            }
        }
        if (m.ready && m.cordoned) out.push({ tone: 'warn', title: `${m.name} is cordoned`, detail: 'No new pods are placed on it. After an upgrade, uncordon it.', view: 'upgrade', ref: { kind: 'nodes', name: m.name } });
    }
    out.push(...skew(c));
    return out.sort((a, b) => (a.tone === b.tone ? 0 : a.tone === 'error' ? -1 : 1));
}

/** The pairings Kubernetes does not support (kubernetes.io/releases/version-skew-policy). */
export function skew(c: Cluster): Issue[] {
    const out: Issue[] = [];
    const servers = controlPlanes(c).flatMap((m) => m.parts['kube-apiserver']?.version ?? []);
    const [oldest, newest] = [[...servers].sort(compare)[0], most(servers)];
    if (!oldest || !newest) return out;
    if (newest.minor - oldest.minor > 1) out.push({ tone: 'error', title: 'The API servers are too far apart', detail: `They run ${oldest.text} to ${newest.text}. One minor version is the most they may differ.`, view: 'upgrade' });
    for (const m of c.machines) {
        if (!m.kubelet) continue;
        if (m.kubelet.minor > oldest.minor) out.push({ tone: 'error', title: `The kubelet on ${m.name} is newer than an API server`, detail: `It runs ${m.kubelet.text}, and the oldest API server ${oldest.text}. Upgrade the control planes before any kubelet.`, view: 'upgrade' });
        else if (newest.minor - m.kubelet.minor > 3) out.push({ tone: 'error', title: `The kubelet on ${m.name} is too old`, detail: `It runs ${m.kubelet.text}, more than three minor versions behind ${newest.text}.`, view: 'upgrade' });
    }
    return out;
}

/** `8760h0m0s` as people say it. */
export function validity(go: string, fallback: string): string {
    const hours = Number(/^(\d+)h/.exec(go)?.[1] ?? 0);
    if (!hours) return fallback;
    const days = hours / 24;
    if (days % 365 === 0) return days === 365 ? '1 year' : `${days / 365} years`;
    return `${Math.round(days)} days`;
}
