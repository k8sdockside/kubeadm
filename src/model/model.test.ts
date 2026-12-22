import { load } from 'js-yaml';
import { describe, expect, it } from 'vitest';
import { CONFIG, RELEASES, budget, calm, foreign, lone, makeCluster, midway, pod, reading, wide, type NodeSpec } from '../fixtures.js';
import { PARTS, clusterFrom, clusterVersion, issues, quorum, readConfig, runningVersions, validity } from './cluster.js';
import { drift, features, flagRows, keepingConfig, parseFlags, withoutNode } from './flags.js';
import { drainChecks, packagerOf, plan, selects, snapshotCommand } from './upgrade.js';
import { DEFAULTS, parseDestination, readChoice, sshArgs, written, type SshChoice } from './ssh.js';
import { compare, lines, parse, releasesFrom, targets, type Version } from './version.js';

const v = (t: string): Version => {
    const x = parse(t);
    if (!x) throw new Error(t);
    return x;
};
const releases = releasesFrom(RELEASES);
const build = (nodes: NodeSpec[], config: string | null = CONFIG()) => clusterFrom(reading(makeCluster(nodes, config)));
const planes = (...versions: string[]): NodeSpec[] => versions.map((x, i) => ({ name: `cp${i + 1}`, ip: `10.0.0.1${i + 1}`, plane: x, kubelet: x }));

describe('versions', () => {
    it('reads them from a tag, an image and a kubelet', () => {
        expect(parse('v1.37.4')?.text).toBe('1.37.4');
        expect(parse('registry.k8s.io/kube-apiserver:v1.37.4')?.text).toBe('1.37.4');
        expect(parse('registry.local:5000/kube-apiserver:v1.37.4@sha256:0a')?.text).toBe('1.37.4');
        expect(parse('v1.37.4+k3s1')?.text).toBe('1.37.4');
        expect(parse('registry.k8s.io/etcd:3.7.0-0')?.text).toBe('3.7.0-0');
        expect(parse('registry.local:5000/kube-apiserver')).toBeNull();
        expect(parse('latest')).toBeNull();
        expect(parse(undefined)).toBeNull();
    });
    it('orders them, a pre-release before its release', () => {
        const sorted = ['1.38.0', '1.9.3', '1.38.0-rc.1', '1.37.10', '1.38.0-alpha.2', '1.37.9'].map(v).sort(compare).map((x) => x.text);
        expect(sorted).toEqual(['1.9.3', '1.37.9', '1.37.10', '1.38.0-alpha.2', '1.38.0-rc.1', '1.38.0']);
    });
    it('knows which minors still get fixes, and leaves pre-releases out', () => {
        const at = (day: string) => lines(releases, Date.parse(day)).map((l) => [l.minor, l.newest.version.text, l.support]);
        expect(at('2026-12-22')).toEqual([['1.34', '1.34.14', 'no'], ['1.35', '1.35.12', 'ending'], ['1.36', '1.36.8', 'yes'], ['1.37', '1.37.4', 'yes'], ['1.38', '1.38.0', 'yes']]);
        expect(at('2027-03-15')[1]).toEqual(['1.35', '1.35.12', 'no']);
    });
    it('offers the newest fix and the next minor, never two up', () => {
        const at = (...x: string[]) => targets(x.map(v), releases).map((t) => `${t.kind} ${t.version.text}`);
        expect(at('1.37.2')).toEqual(['patch 1.37.4', 'minor 1.38.0']);
        expect(at('1.36.8')).toEqual(['minor 1.37.4']);
        expect(at('1.38.0')).toEqual([]);
        expect(at('1.37.2', '1.37.4')).toEqual(['finish 1.37.4', 'minor 1.38.0']);
        expect(targets([v('1.37.2'), v('1.37.4')], []).map((t) => t.kind)).toEqual(['finish']);
        expect(targets([], releases)).toEqual([]);
    });
});

describe('the cluster', () => {
    const c = clusterFrom(reading(midway));
    it('is read from nodes, static pods, leases and the configuration', () => {
        expect(c.machines.map((m) => m.name)).toEqual(['cp1', 'cp2', 'cp3', 'worker-1', 'worker-2', 'worker-3', 'worker-4']);
        expect(c.leaders).toEqual({ 'kube-controller-manager': 'cp2', 'kube-scheduler': 'cp3' });
        expect(c.vip).toBe('cp1');
        expect(c.network).toBe('Cilium');
        expect(c.addons.map((a) => `${a.name} ${a.version}`)).toEqual(['CoreDNS v1.14.6', 'kube-proxy v1.37.4', 'Cilium v1.19.2']);
        expect(clusterVersion(c)?.text).toBe('1.37.4');
        expect(new Set(runningVersions(c).map((x) => x.text))).toEqual(new Set(['1.37.2', '1.37.4']));
    });
    it('tells kubeadm from others, even without the configuration', () => {
        expect(clusterFrom(reading(lone)).kubeadm).toBe(true);
        expect(clusterFrom(reading(foreign)).kubeadm).toBe(false);
    });
    it('does not mistake one node for another whose name it starts with', () => {
        const nodes = planes('1.37.4', '1.37.4');
        const f = makeCluster([{ ...(nodes[0] as NodeSpec), name: 'cp' }, { ...(nodes[1] as NodeSpec), name: 'cp-2' }], CONFIG(), { leases: [{ metadata: { name: 'kube-scheduler', namespace: 'kube-system' }, spec: { holderIdentity: 'cp-2_ab' } } as unknown as K8sDockside.KubeObject] });
        expect(clusterFrom(reading(f)).leaders['kube-scheduler']).toBe('cp-2');
    });
    it('counts what etcd can lose', () => {
        const q = (n: number, down: number) => quorum(build(planes(...Array<string>(n).fill('1.37.4')).map((x, i) => ({ ...x, down: i < down ? ['etcd'] : [] })))).spare;
        expect([q(1, 0), q(2, 0), q(3, 0), q(3, 1), q(3, 2), q(4, 0), q(5, 0), q(5, 1)]).toEqual([0, 0, 1, 0, -1, 1, 2, 1]);
        expect(quorum(clusterFrom(reading(wide)))).toMatchObject({ external: true, members: 3 });
    });
    it('puts the worst first, and says nothing of a healthy cluster', () => {
        expect(issues(clusterFrom(reading(calm)))).toEqual([]);
        const all = issues(c);
        expect(all.map((i) => i.title)).toEqual(['cp2 is cordoned', 'worker-3 is not ready']);
        const down = issues(build(planes('1.37.4', '1.37.4', '1.37.4').map((x, i) => ({ ...x, down: i ? ['etcd'] : [] }))));
        expect(down[0]?.title).toBe('etcd has lost its majority');
    });
    it('knows which versions may run together', () => {
        const titles = (nodes: NodeSpec[]) => issues(build(nodes)).map((i) => i.title);
        const w = (kubelet: string): NodeSpec => ({ name: 'w', ip: '10.0.0.9', kubelet });
        expect(titles([...planes('1.37.4'), w('1.34.0')])).toEqual([]);
        expect(titles([...planes('1.37.4'), w('1.33.0')])).toEqual(['The kubelet on w is too old']);
        expect(titles([...planes('1.37.4'), w('1.38.0')])).toEqual(['The kubelet on w is newer than an API server']);
        expect(titles([...planes('1.38.0', '1.36.8', '1.36.8')])).toContain('The API servers are too far apart');
    });
});

describe('the configuration', () => {
    it('reads extraArgs written both ways', () => {
        const list = readConfig('apiVersion: kubeadm.k8s.io/v1beta4\napiServer:\n  extraArgs:\n  - name: v\n    value: "4"\n');
        const map = readConfig('apiVersion: kubeadm.k8s.io/v1beta3\napiServer:\n  extraArgs:\n    v: "4"\n');
        expect(list?.extraArgs['kube-apiserver']).toEqual([{ name: 'v', value: '4' }]);
        expect(map?.extraArgs['kube-apiserver']).toEqual([{ name: 'v', value: '4' }]);
    });
    it('survives what it cannot read', () => {
        expect(readConfig('a: [')).toBeNull();
        expect(readConfig('')).toBeNull();
        expect(readConfig('kind: ClusterConfiguration')?.externalEtcd).toEqual([]);
    });
    it('says how long certificates last', () => {
        expect([validity('8760h0m0s', 'x'), validity('87600h0m0s', 'x'), validity('2160h', 'x'), validity('', '1 year')]).toEqual(['1 year', '10 years', '90 days', '1 year']);
    });
});

describe('flags', () => {
    const c = clusterFrom(reading(midway));
    it('are parsed as the programs do', () => {
        expect([...parseFlags(['--a=1', '--b', '--c=x=y', '--a=2'])]).toEqual([['a', '1,2'], ['b', 'true'], ['c', 'x=y']]);
    });
    it('compare without the node’s own address and name', () => {
        const m = { ip: '10.0.0.1', name: 'cp1' };
        expect(withoutNode('https://10.0.0.1:2379', m)).toBe('https://<node address>:2379');
        expect(withoutNode('https://10.0.0.11:2379', m)).toBe('https://10.0.0.11:2379');
        expect(withoutNode('cp1', m)).toBe('<node name>');
        expect(flagRows(c, 'etcd').filter((r) => r.differs).map((r) => r.flag)).toEqual(['initial-cluster']);
    });
    it('finds what the next upgrade undoes, and what never took effect', () => {
        const by = (kind: string) => drift(c, PARTS).filter((d) => d.kind === kind).map((d) => d.flag);
        expect(by('lost')).toEqual(['audit-log-path', 'audit-policy-file', 'oidc-client-id', 'oidc-issuer-url', 'bind-address']);
        expect(by('not-applied')).toEqual(['event-ttl']);
        expect(by('uneven')).toEqual([]);
    });
    it('has nothing to say about a cluster as kubeadm made it', () => {
        expect(drift(clusterFrom(reading(calm)), PARTS)).toEqual([]);
    });
    it('does not claim a loss when the configuration cannot be read', () => {
        expect(drift(clusterFrom(reading(lone)), PARTS)).toEqual([]);
    });
    it('is quiet once a flag is in the configuration', () => {
        const nodes = planes('1.37.4').map((x) => ({ ...x, flags: { 'kube-scheduler': { 'bind-address': '0.0.0.0' } } }));
        const kept = build(nodes, CONFIG().replace('scheduler: {}', 'scheduler:\n  extraArgs:\n  - name: bind-address\n    value: 0.0.0.0'));
        expect(drift(kept, PARTS)).toEqual([]);
    });
    it('writes a configuration that keeps them, beside what is there already', () => {
        const all = drift(c, PARTS);
        const out = load(keepingConfig(c, all)) as Record<string, { extraArgs: { name: string; value: string }[] }>;
        expect(out.apiServer?.extraArgs.map((a) => a.name)).toEqual(['event-ttl', 'audit-log-path', 'audit-policy-file', 'oidc-client-id', 'oidc-issuer-url']);
        expect(out.controllerManager?.extraArgs).toEqual([{ name: 'bind-address', value: '0.0.0.0' }]);
        expect(out.scheduler).toBeUndefined();
    });
    it('writes a map for the older versions, with every value a string', () => {
        const nodes = planes('1.30.1').map((x) => ({ ...x, flags: { 'kube-apiserver': { v: '4' }, etcd: { 'quota-backend-bytes': '8589934592' } } }));
        const old = build(nodes, CONFIG().replace('v1beta4', 'v1beta3'));
        expect(load(keepingConfig(old, drift(old, PARTS)))).toEqual({ apiServer: { extraArgs: { v: '4' } }, etcd: { local: { extraArgs: { 'quota-backend-bytes': '8589934592' } } } });
    });
    it('says which control planes have a feature on', () => {
        const on = Object.fromEntries(features(c).map((f) => [f.label, f.on.length]));
        expect(on).toEqual({ 'Encryption of Secrets in etcd': 0, 'Audit log': 1, 'Controller manager and scheduler metrics': 0, 'etcd metrics': 0 });
    });
});

describe('ssh', () => {
    const m = { name: 'cp1', ip: '10.0.0.11' };
    const args = (over: Partial<SshChoice>, node = m) => sshArgs(node, { ...DEFAULTS, ...over });
    it('connects by address or name, with a user or without', () => {
        expect(args({})).toEqual(['-t', '10.0.0.11']);
        expect(args({ user: 'admin', by: 'name' })).toEqual(['-t', 'admin@cp1']);
        expect(args({}, { name: 'cp1', ip: '' })).toEqual(['-t', 'cp1']);
        expect(args({ user: 'a' }, { name: 'cp1', ip: 'fd00::1' })).toEqual(['-t', 'a@fd00::1']);
    });
    it('takes a port and a jump host', () => {
        expect(args({ port: '2222' })).toEqual(['-t', '-p', '2222', '10.0.0.11']);
        expect(args({ port: '2222', jump: 'me@bastion:22,inner' })).toEqual(['-t', '-p', '2222', '-J', 'me@bastion:22,inner', '10.0.0.11']);
    });
    it('lets one node differ, and takes the rest from the cluster', () => {
        const over = { user: 'admin', port: '22', nodes: { cp1: 'root@cp1.example.com:2200', cp2: 'cp2.example.com' } };
        expect(args(over)).toEqual(['-t', '-p', '2200', 'root@cp1.example.com']);
        expect(args(over, { name: 'cp2', ip: '10.0.0.12' })).toEqual(['-t', '-p', '22', 'admin@cp2.example.com']);
        expect(args(over, { name: 'cp3', ip: '10.0.0.13' })).toEqual(['-t', '-p', '22', 'admin@10.0.0.13']);
    });
    it('reads destinations, and writes them back the same', () => {
        for (const x of ['host', 'a@host', 'a@host:22', 'fd00::1', 'a@[fd00::1]:22']) expect(written(parseDestination(x) ?? { user: '', host: '', port: '' })).toBe(x);
        for (const x of ['', '@host', 'a@', '-l', 'a@-oProxyCommand=x', 'host:', 'host:0', 'host:70000', 'a b', 'a@b@c', 'host;id', '[host]:22', '$(id)']) expect(parseDestination(x), x).toBeNull();
    });
    it('takes nothing that could be more than a host', () => {
        expect(args({}, { name: 'x', ip: '-oProxyCommand=x' })).toBeNull();
        expect(args({}, { name: 'x', ip: 'a b' })).toBeNull();
        expect(args({ user: '-l' })).toBeNull();
        expect(args({ jump: '-oProxyCommand=x' })).toBeNull();
        expect(args({ jump: 'a,`id`' })).toBeNull();
        expect(args({ nodes: { cp1: '-F/tmp/x' } })).toBeNull();
    });
    it('keeps only what still makes sense', () => {
        expect(readChoice(null)).toEqual(DEFAULTS);
        expect(readChoice({ user: 'admin', port: 'x', by: 'name', nodes: { cp1: 'root@h', cp2: '-x', cp3: 4 } })).toEqual({ user: 'admin', port: '', jump: '', by: 'name', nodes: { cp1: 'root@h' } });
    });
});

describe('the plan', () => {
    const c = clusterFrom(reading(midway));
    const checks = drainChecks(midway.kinds.pods ?? [], midway.kinds.poddisruptionbudgets ?? []);
    const plans = plan(c, v('1.37.4'), checks);
    const of = (name: string) => {
        const p = plans.find((x) => x.machine.name === name);
        if (!p) throw new Error(name);
        return p;
    };
    const commands = (name: string, id: string) => of(name).steps.find((s) => s.id === id)?.commands ?? '';

    it('picks up where the upgrade is', () => {
        expect(plans.map((p) => p.done)).toEqual([true, false, false, false, false, false, false]);
        expect(plans.find((p) => p.current)?.machine.name).toBe('cp2');
        expect(of('cp2').steps.map((s) => s.done)).toEqual([true, true, true, false, false]);
        expect(of('cp3').steps.map((s) => s.done)).toEqual([false, false, false, false, false]);
    });
    it('applies on one control plane only, and starts with one that has it', () => {
        expect(plans.map((p) => p.role)).toEqual(['first', 'control plane', 'control plane', 'worker', 'worker', 'worker', 'worker']);
        expect(commands('cp3', 'apply')).toBe('sudo kubeadm upgrade node');
        expect(plan(clusterFrom(reading(calm)), v('1.38.0'))[0]?.steps[1]?.commands).toBe('sudo kubeadm upgrade plan v1.38.0\nsudo kubeadm upgrade apply v1.38.0');
        const second = plan(build(planes('1.37.2', '1.37.4', '1.37.2')), v('1.37.4'));
        expect(second.map((p) => [p.machine.name, p.role])).toEqual([['cp2', 'first'], ['cp1', 'control plane'], ['cp3', 'control plane']]);
    });
    it('is not finished until pods are let back in', () => {
        const last = plan(build([{ ...(planes('1.37.4')[0] as NodeSpec), cordoned: true }]), v('1.37.4'))[0];
        expect(last?.done).toBe(false);
        expect(last?.steps.map((s) => s.done)).toEqual([true, true, true, true, false]);
    });
    it('writes package commands for the system each node runs', () => {
        expect(commands('worker-1', 'kubeadm')).toBe("sudo apt-mark unhold kubeadm kubectl\nsudo apt-get update && sudo apt-get install -y kubeadm='1.37.4-*' kubectl='1.37.4-*'\nsudo apt-mark hold kubeadm kubectl");
        expect(commands('worker-4', 'kubelet')).toContain("sudo dnf install -y kubelet-'1.37.4-*' --disableexcludes=kubernetes");
        expect(['Debian GNU/Linux 13 (trixie)', 'Ubuntu 24.04.3 LTS', 'Rocky Linux 9.6 (Blue Onyx)', 'Red Hat Enterprise Linux 10.1 (Coughlan)', 'Fedora Linux 40 (Server Edition)', 'Fedora Linux 43', 'Flatcar Container Linux 4230', ''].map(packagerOf)).toEqual(['apt', 'apt', 'dnf', 'dnf5', 'dnf', 'dnf5', 'other', 'other']);
    });
    it('moves the package repository only for a new minor version', () => {
        expect(commands('cp3', 'kubeadm')).not.toContain('sed');
        const first = plan(clusterFrom(reading(calm)), v('1.38.0'))[0]?.steps[0]?.commands ?? '';
        expect(first.split('\n')[0]).toBe("sudo sed -i -E 's#/v1\\.[0-9]+/#/v1.38/#' /etc/apt/sources.list.d/kubernetes.list");
    });
    it('says what stops a drain', () => {
        expect(of('worker-1').drain).toMatchObject({ moves: 2, alone: [], emptyDir: ['shop/cart-7d9c-x2k'], blockers: [{ budget: 'orders-db', liftsItself: false }] });
        expect(of('worker-2').drain).toMatchObject({ alone: ['default/debug'], blockers: [{ namespace: 'longhorn-system', liftsItself: true }] });
        expect(commands('worker-1', 'drain')).toBe('kubectl drain worker-1 --ignore-daemonsets --delete-emptydir-data');
        expect(commands('worker-4', 'drain')).toBe('kubectl drain worker-4 --ignore-daemonsets');
        expect(drainChecks([pod('a', 'x', 'n', { app: 'a' })], [budget('b', 'y', { app: 'a' }, 0)]).get('n')?.blockers).toEqual([]);
    });
    it('matches selectors as Kubernetes does', () => {
        const app = { app: 'a' };
        expect(selects(undefined, app)).toBe(false);
        expect(selects({}, app)).toBe(true);
        expect(selects({ matchExpressions: [{ key: 'app', operator: 'In', values: ['a'] }] }, app)).toBe(true);
        expect(selects({ matchExpressions: [{ key: 'tier', operator: 'NotIn', values: ['a'] }] }, app)).toBe(true);
        expect(selects({ matchExpressions: [{ key: 'app', operator: 'DoesNotExist' }] }, app)).toBe(false);
    });
    it('takes the snapshot from a member that is ready', () => {
        expect(snapshotCommand(c)).toContain('exec etcd-cp1 -- etcdctl');
        expect(snapshotCommand(clusterFrom(reading(wide)))).toBe('');
    });
});
