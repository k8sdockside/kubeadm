// The upgrade, node by node, as kubernetes.io describes it for kubeadm:
//   https://kubernetes.io/docs/tasks/administer-cluster/kubeadm/kubeadm-upgrade/
//
// A step's state is read from the cluster rather than ticked by hand: the API
// server's version says `kubeadm upgrade` ran, the kubelet's that it was
// replaced, and `unschedulable` whether the node still has to be let back in.

import type { Cluster, Machine, PodObject } from './cluster.js';
import { VERSIONED, clusterVersion, controlPlanes, workers } from './cluster.js';
import { compare, minorOf, type Version } from './version.js';

export type Packager = 'apt' | 'dnf' | 'dnf5' | 'other';

/** Which package manager a node has, by the name its system gives itself. */
export function packagerOf(osImage: string): Packager {
    if (/debian|ubuntu|mint|raspbian/i.test(osImage)) return 'apt';
    const major = Number(/(\d+)/.exec(osImage)?.[1] ?? 0);
    if (/fedora/i.test(osImage)) return major >= 41 ? 'dnf5' : 'dnf';
    if (/red hat|centos|rocky|alma|oracle/i.test(osImage)) return major >= 10 ? 'dnf5' : 'dnf';
    return 'other';
}

export type StepId = 'kubeadm' | 'apply' | 'drain' | 'kubelet' | 'uncordon';

export interface Step {
    id: StepId;
    title: string;
    /** Whether the commands run on the node, or anywhere kubectl reaches the cluster. */
    where: 'node' | 'kubectl';
    commands: string;
    note: string;
    done: boolean;
}

export interface NodePlan {
    machine: Machine;
    role: 'first' | 'control plane' | 'worker';
    steps: Step[];
    done: boolean;
    /** The first node that is not finished: the one to work on. */
    current: boolean;
    drain: DrainCheck;
}

function repository(p: Packager, to: string): string {
    // The repositories are per minor version, and only the number in the address changes.
    if (p === 'apt') return `sudo sed -i -E 's#/v1\\.[0-9]+/#/v${to}/#' /etc/apt/sources.list.d/kubernetes.list\n`;
    if (p === 'dnf' || p === 'dnf5') return `sudo sed -i -E 's#/v1\\.[0-9]+/#/v${to}/#' /etc/yum.repos.d/kubernetes.repo\n`;
    return '';
}

function install(p: Packager, names: string[], v: string): string {
    const list = names.join(' ');
    if (p === 'apt') return `sudo apt-mark unhold ${list}\nsudo apt-get update && sudo apt-get install -y ${names.map((n) => `${n}='${v}-*'`).join(' ')}\nsudo apt-mark hold ${list}`;
    if (p === 'dnf') return `sudo dnf install -y ${names.map((n) => `${n}-'${v}-*'`).join(' ')} --disableexcludes=kubernetes`;
    if (p === 'dnf5') return `sudo dnf install -y ${names.map((n) => `${n}-'${v}-*'`).join(' ')} --setopt=disable_excludes=kubernetes`;
    return `# Install ${names.join(' and ')} ${v} the way this node got ${names.length > 1 ? 'them' : 'it'}`;
}

const at = (v: Version | null | undefined, target: Version) => !!v && compare(v, target) >= 0;

export function plan(c: Cluster, target: Version, checks: Map<string, DrainCheck> = new Map()): NodePlan[] {
    const from = clusterVersion(c);
    const upgraded = (m: Machine) => VERSIONED.every((p) => !m.parts[p] || at(m.parts[p]?.version, target)) && VERSIONED.some((p) => m.parts[p]);
    // Whichever control plane already has it was the first; otherwise the first by name.
    const cps = [...controlPlanes(c)].sort((a, b) => Number(upgraded(b)) - Number(upgraded(a)));
    const ordered = [...cps, ...workers(c)];
    const plans = ordered.map((m, i): NodePlan => {
        const role = !m.controlPlane ? 'worker' : i === 0 ? 'first' : 'control plane';
        const p = packagerOf(m.osImage);
        const drain = checks.get(m.name) ?? NO_CHECK;
        const v = target.text;
        const kubelet = at(m.kubelet, target);
        // On a worker nothing shows that `kubeadm upgrade node` ran until its kubelet is new.
        const applied = m.controlPlane ? upgraded(m) : kubelet;
        // A node's repository is on the minor version its kubelet came from, whatever the control plane has reached.
        const switchRepo = m.kubelet && minorOf(m.kubelet) !== minorOf(target) ? repository(p, minorOf(target)) : '';
        const steps: Step[] = [
            { id: 'kubeadm', title: 'Upgrade kubeadm', where: 'node', commands: switchRepo + install(p, m.controlPlane ? ['kubeadm'] : ['kubeadm', 'kubectl'], v), note: switchRepo ? 'The first line points the package repository at the new minor version.' : '', done: applied },
            role === 'first'
                ? { id: 'apply', title: 'Upgrade the control plane', where: 'node', commands: `sudo kubeadm upgrade plan v${v}\nsudo kubeadm upgrade apply v${v}`, note: 'Read what plan prints before running apply. This also renews the certificates kubeadm manages on this node.', done: applied }
                : { id: 'apply', title: m.controlPlane ? 'Upgrade the control plane' : 'Upgrade the kubelet’s configuration', where: 'node', commands: 'sudo kubeadm upgrade node', note: m.controlPlane ? 'This also renews the certificates kubeadm manages on this node.' : 'Nothing in the cluster shows that this has run, so it ticks together with the kubelet below.', done: applied },
            { id: 'drain', title: 'Drain the node', where: 'kubectl', commands: `kubectl drain ${m.name} --ignore-daemonsets${drain.emptyDir.length ? ' --delete-emptydir-data' : ''}`, note: drain.emptyDir.length ? 'Pods here keep scratch data in an emptyDir, which is deleted when they move.' : '', done: kubelet },
            { id: 'kubelet', title: 'Upgrade the kubelet', where: 'node', commands: `${install(p, m.controlPlane ? ['kubelet', 'kubectl'] : ['kubelet'], v)}\nsudo systemctl daemon-reload\nsudo systemctl restart kubelet`, note: '', done: kubelet },
            { id: 'uncordon', title: 'Let pods back in', where: 'kubectl', commands: `kubectl uncordon ${m.name}`, note: '', done: kubelet && !m.cordoned },
        ];
        // Drained but not yet upgraded: that step is behind us, and the kubelet is next.
        if (m.cordoned && steps[2]) steps[2].done = true;
        return { machine: m, role, steps, done: applied && kubelet && !m.cordoned, current: false, drain };
    });
    const next = plans.find((x) => !x.done);
    if (next) next.current = true;
    return from ? plans : [];
}

// ----- what a drain runs into --------------------------------------------------------

export interface Blocker {
    budget: string;
    namespace: string;
    pods: string[];
    /** Longhorn keeps a budget per node and lifts it itself once the node is cordoned and its volumes are safe elsewhere. */
    liftsItself: boolean;
}

export interface DrainCheck {
    /** Pods that would be evicted. */
    moves: number;
    blockers: Blocker[];
    /** Pods nothing would start again. kubectl refuses to drain them without --force. */
    alone: string[];
    emptyDir: string[];
}

export const NO_CHECK: DrainCheck = { moves: 0, blockers: [], alone: [], emptyDir: [] };

interface Selector {
    matchLabels?: Record<string, string>;
    matchExpressions?: { key: string; operator: string; values?: string[] }[];
}
interface BudgetObject extends K8sDockside.KubeObject {
    spec?: { selector?: Selector };
    status?: { disruptionsAllowed?: number };
}

/** An empty selector matches every pod in the namespace, a missing one matches none. */
export function selects(s: Selector | undefined, labels: Record<string, string> = {}): boolean {
    if (!s) return false;
    if (!Object.entries(s.matchLabels ?? {}).every(([k, v]) => labels[k] === v)) return false;
    return (s.matchExpressions ?? []).every(({ key, operator, values = [] }) => {
        const has = key in labels;
        if (operator === 'Exists') return has;
        if (operator === 'DoesNotExist') return !has;
        const listed = has && values.includes(labels[key] ?? '');
        return operator === 'In' ? listed : operator === 'NotIn' ? !listed : false;
    });
}

export function drainChecks(pods: K8sDockside.KubeObject[], budgets: K8sDockside.KubeObject[]): Map<string, DrainCheck> {
    const out = new Map<string, DrainCheck>();
    const full = (budgets as BudgetObject[]).filter((b) => (b.status?.disruptionsAllowed ?? 0) <= 0);
    for (const pod of pods as PodObject[]) {
        const node = pod.spec?.nodeName;
        if (!node) continue;
        const check = out.get(node) ?? { moves: 0, blockers: [], alone: [], emptyDir: [] };
        out.set(node, check);
        const owner = pod.metadata.ownerReferences?.find((o) => o.controller);
        // A drain leaves static pods and DaemonSet pods alone, and does not wait for finished ones.
        if (pod.metadata.annotations?.['kubernetes.io/config.mirror'] || owner?.kind === 'DaemonSet') continue;
        if (pod.status?.phase === 'Succeeded' || pod.status?.phase === 'Failed') continue;
        const name = `${pod.metadata.namespace}/${pod.metadata.name}`;
        check.moves++;
        if (!owner) check.alone.push(name);
        if (pod.spec?.volumes?.some((v) => v.emptyDir)) check.emptyDir.push(name);
        for (const b of full) {
            if (b.metadata.namespace !== pod.metadata.namespace || !selects(b.spec?.selector, pod.metadata.labels)) continue;
            const known = check.blockers.find((x) => x.budget === b.metadata.name && x.namespace === b.metadata.namespace);
            if (known) known.pods.push(name);
            else check.blockers.push({ budget: b.metadata.name, namespace: b.metadata.namespace ?? '', pods: [name], liftsItself: b.metadata.namespace === 'longhorn-system' && b.metadata.name.startsWith('instance-manager') });
        }
    }
    return out;
}

/** A snapshot, taken inside a member's own pod, where etcdctl and the certificates are. */
export function snapshotCommand(c: Cluster): string {
    const m = controlPlanes(c).find((x) => x.parts.etcd?.ready);
    if (!m?.parts.etcd) return '';
    const dir = `${c.config?.certificatesDir ?? '/etc/kubernetes/pki'}/etcd`;
    return `kubectl -n kube-system exec ${m.parts.etcd.pod} -- etcdctl --endpoints=https://127.0.0.1:2379 \\\n  --cacert=${dir}/ca.crt --cert=${dir}/server.crt --key=${dir}/server.key \\\n  snapshot save /var/lib/etcd/before-upgrade.db`;
}
