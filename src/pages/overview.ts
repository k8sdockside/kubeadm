// The overview: is the control plane well, how much can it lose, and is there
// anything to do -- drawn, and then over time.

import { PARTS, clusterVersion, controlPlanes, issues, quorum, runningVersions, validity, type Cluster, type Issue } from '../model/cluster.js';
import { drift, parseFlags } from '../model/flags.js';
import { latest, latestBy, latestMax, overTime, type Panel } from '../model/series.js';
import { compare, minorOf, targets, type Target } from '../model/version.js';
import { fmt, percent, plural, type Tone } from '../model/units.js';
import { sparkline } from '../ui/charts.js';
import { button, el } from '../ui/dom.js';
import { byNode, graph, graphs, noGraphs } from '../ui/graphs.js';
import { clusterMap, quorumText } from '../ui/map.js';
import { openView, start, type State } from '../ui/page.js';
import { card, clickable, facts, gauge, heading, icon, meter, open, openName, pill, stat } from '../ui/parts.js';

const GiB = 1024 ** 3;

/** etcd's own limit: 2 GiB, unless its flag says otherwise. */
function quota(c: Cluster): number {
    const set = controlPlanes(c).flatMap((m) => (m.parts.etcd ? Number(parseFlags(m.parts.etcd.args).get('quota-backend-bytes') ?? 0) : [])).filter((n) => n > 0);
    return set.length ? Math.min(...set) : 2 * GiB;
}

function metricIssues(c: Cluster, panel: Panel): Issue[] {
    const out: Issue[] = [];
    const size = latestMax(panel, 'etcd-size');
    // With etcd outside the cluster its flags are not seen, so neither is its limit.
    if (size !== null && !quorum(c).external && size > quota(c) * 0.75) out.push({ tone: size > quota(c) * 0.9 ? 'error' : 'warn', title: `etcd’s database is ${fmt(size, 'bytes')}, of the ${fmt(quota(c), 'bytes')} it allows`, detail: 'When it is full, etcd stops taking writes. Compact and defragment it, or raise quota-backend-bytes.' });
    for (const [node, days] of latestBy(panel, 'kubelet-cert-days')) if (days < 14) out.push({ tone: days < 3 ? 'error' : 'warn', title: `The kubelet certificate on ${node} expires in ${plural(Math.max(0, Math.floor(days)), 'day')}`, detail: 'The kubelet should have renewed it long ago. Its log says why it has not.', ref: { kind: 'nodes', name: node } });
    return out;
}

function hero(c: Cluster, all: Issue[]): HTMLElement {
    const errors = all.filter((i) => i.tone === 'error').length;
    const tone: Tone = errors ? 'error' : all.length ? 'warn' : 'ok';
    const version = clusterVersion(c);
    const ready = c.machines.filter((m) => m.ready).length;
    const q = quorum(c);
    const current = version ? c.machines.filter((m) => m.kubelet && compare(m.kubelet, version) >= 0).length : 0;
    const planes = controlPlanes(c).length;
    const cell = (node: HTMLElement) => el('div', { class: 'hero-cell' }, node);
    return el(
        'section',
        { class: 'hero' },
        el(
            'div',
            { class: `hero-main t-${tone}` },
            el('div', { class: 'hero-verdict' }, el('span', { class: 'hero-word' }, errors ? 'Needs help now' : all.length ? 'Working, with something to look at' : 'All is well')),
            el('p', { class: 'hero-sentence' }, all[0] ? `${all[0].title}.${all.length > 1 ? ` ${plural(all.length - 1, 'more thing')} below.` : ''}` : `${quorumText(c).text}. ${quorumText(c).note}`.trim()),
            el(
                'div',
                { class: 'hero-meta' },
                version ? pill(`Kubernetes ${version.text}`) : null,
                pill(planes === 1 ? 'one control plane' : `${planes} control planes`),
                c.network ? pill(c.network) : null,
                ...[...new Set(c.machines.map((m) => m.runtime.split(':')[0]).filter(Boolean))].map((r) => pill(r ?? '')),
            ),
        ),
        cell(gauge(percent(ready, c.machines.length), ready < c.machines.length ? 'warn' : 'ok', `${ready} / ${c.machines.length}`, 'nodes ready')),
        cell(q.external ? gauge(0, '', 'outside', 'etcd') : gauge(percent(q.ready, q.members), quorumText(c).tone, q.members ? `${q.ready} / ${q.members}` : '—', 'etcd members ready')),
        cell(gauge(percent(current, c.machines.length), current < c.machines.length ? 'warn' : 'ok', `${current} / ${c.machines.length}`, 'kubelets up to date')),
    );
}

const OFFER: Record<Target['kind'], (t: Target) => string> = {
    finish: () => 'upgrade under way',
    patch: (t) => `${t.version.text} is out`,
    minor: (t) => `${minorOf(t.version)} is out`,
};

function tiles(state: State, c: Cluster): HTMLElement {
    const p = state.panel;
    const version = clusterVersion(c);
    const next = targets(runningVersions(c), state.releases ?? []);
    const lost = c.config ? drift(c, PARTS).filter((d) => d.kind === 'lost').length : null;
    const spark = (id: string, color: number, max = false) => sparkline(overTime(p, id, undefined, max).map((x) => x.v), color);
    const size = latestMax(p, 'etcd-size');
    const days = [...latestBy(p, 'kubelet-cert-days').values()];
    const full = size === null ? 0 : percent(size, quota(c));
    return el(
        'section',
        { class: 'stats' },
        stat({ icon: 'up', label: 'Version', value: version?.text ?? '—', note: next[0] ? OFFER[next[0].kind](next[0]) : state.releases ? 'the newest there is' : 'newer ones not looked up', tone: next[0]?.kind === 'finish' ? 'warn' : '', onPick: () => openView('upgrade') }),
        stat({ icon: 'sliders', label: 'Lost at next upgrade', value: lost === null ? '—' : String(lost), note: lost === null ? 'kubeadm-config not read' : lost ? 'flags set by hand' : 'no flags set by hand', tone: lost ? 'warn' : lost === 0 ? 'ok' : '', onPick: () => openView('control-plane') }),
        stat({ icon: 'activity', label: 'API requests', value: fmt(latest(p, 'api-rate'), 'ops/s'), note: 'all API servers', color: 0, extra: spark('api-rate', 0) }),
        stat({ icon: 'clock', label: 'API latency, p99', value: fmt(latestMax(p, 'api-latency'), 'seconds'), note: 'the slowest API server', color: 1, extra: spark('api-latency', 1, true) }),
        stat({ icon: 'disk', label: 'etcd database', value: fmt(size, 'bytes'), note: size === null ? '' : quorum(c).external ? 'limit not known here' : `of ${fmt(quota(c), 'bytes')} allowed`, color: 2, extra: size === null || quorum(c).external ? null : meter(full, full > 90 ? 'error' : full > 75 ? 'warn' : 'ok', 'etcd database, of its limit') }),
        stat({ icon: 'key', label: 'Kubelet certificates', value: days.length ? plural(Math.floor(Math.min(...days)), 'day') : '—', note: days.length ? 'until the first runs out' : 'not measured', color: 3 }),
    );
}

function issuesCard(all: Issue[]): HTMLElement {
    if (!all.length) return el('section', { class: 'card' }, el('div', { class: 'all-clear' }, icon('check'), el('div', {}, el('strong', {}, 'Nothing needs attention. '), 'Every node and every part of the control plane is ready, and the versions fit together.')));
    const list = el('ul', { class: 'issues' });
    for (const i of all.slice(0, 8)) {
        const row = el('li', { class: `issue t-${i.tone}` }, icon('alert'), el('div', { class: 'issue-title' }, i.title), el('div', { class: 'issue-detail' }, i.detail));
        const go = i.ref ? () => open(i.ref ?? null) : i.view ? () => openView(i.view ?? '') : null;
        list.append(go ? clickable(row, go, i.title) : row);
    }
    return card('Needs attention', 'Worst first.', [list, all.length > 8 ? el('p', { class: 'note' }, `+ ${all.length - 8} more`) : null], { icon: 'alert' });
}

function configCard(c: Cluster): HTMLElement {
    const k = c.config;
    const open = button('Open kubeadm-config', () => void k8sdockside.open({ kind: 'configmaps', namespace: 'kube-system', name: 'kubeadm-config' }), { class: 'btn' });
    if (!k) return card('How it was set up', '', [el('p', { class: 'note' }, c.configError ? `kubeadm-config could not be read: ${c.configError}` : 'There is no kubeadm-config in kube-system. kubeadm needs it for the next upgrade.')], { icon: 'list' });
    return card(
        'How it was set up',
        'From kubeadm-config, which kubeadm reads again at every upgrade.',
        [
            facts([
                ['Address', k.endpoint || 'none shared'],
                ['Pod network', k.podSubnet],
                ['Service network', k.serviceSubnet],
                ['DNS domain', k.dnsDomain],
                ['Images from', k.imageRepository],
                ['Certificates last', validity(k.certificateValidity, '1 year')],
                ['CA certificates last', validity(k.caValidity, '10 years')],
                ['kube-proxy', k.proxyDisabled ? 'left out' : 'installed'],
            ]),
        ],
        { icon: 'list', actions: [open] },
    );
}

function addonsCard(c: Cluster): HTMLElement {
    const rows = c.addons.map((a) => {
        const [namespace, name] = a.object.split('/');
        return el('tr', {}, el('td', {}, openName(a.name, { kind: a.kind, namespace: namespace ?? '', name: name ?? '' })), el('td', {}, a.version || '—'), el('td', { class: 'num' }, pill(`${a.ready} / ${a.want}`, a.ready < a.want ? 'warn' : 'ok')));
    });
    return card(
        'What every pod leans on',
        'kubeadm upgrades CoreDNS and kube-proxy with the cluster. The pod network is upgraded on its own.',
        [rows.length ? el('table', { class: 'data' }, el('thead', {}, el('tr', {}, el('th', {}, 'Add-on'), el('th', {}, 'Version'), el('th', { class: 'num' }, 'Ready'))), el('tbody', {}, ...rows)) : el('p', { class: 'note' }, 'None that this page knows were found.')],
        { icon: 'layers' },
    );
}

start({
    range: true,
    releases: true,
    head: (state, controls) => heading('kubeadm', state.ctx.contextName, controls),
    draw: (state, c) => {
        const p = state.panel;
        const all = [...issues(c), ...metricIssues(c, p)].sort((a, b) => Number(b.tone === 'error') - Number(a.tone === 'error'));
        const none = noGraphs(p, state.errors.get('graphs'));
        const name = byNode(c);
        return [
            hero(c, all),
            card('The cluster', 'Pick any part to open it.', [clusterMap(c, (latest(p, 'api-rate') ?? 0) > 0)], { icon: 'server' }),
            issuesCard(all),
            tiles(state, c),
            none ??
                el(
                    'div',
                    {},
                    el('h2', { class: 'section-title' }, 'The control plane over time'),
                    el('p', { class: 'note section-note' }, 'As the API servers measure it, one line for each.'),
                    graphs(
                        graph(p, 'api-rate', { name, now: 'sum' }),
                        graph(p, 'api-latency', { name }),
                        graph(p, 'api-errors', { name }),
                        graph(p, 'etcd-latency', { name }),
                        graph(p, 'etcd-size', { name }),
                        graph(p, 'inflight', { name, now: 'sum' }),
                    ),
                ),
            el('div', { class: 'grid grid-2 after' }, configCard(c), addonsCard(c)),
        ];
    },
});
