// The control plane's settings: what the next upgrade would undo, where the
// control planes disagree, every flag, and the certificates.

import { PARTS, PART_LABEL, controlPlanes, validity, type Cluster, type PartName } from '../model/cluster.js';
import { drift, features, flagRows, keepingConfig, type Drift, type FlagRow } from '../model/flags.js';
import { latestBy } from '../model/series.js';
import { plural } from '../model/units.js';
import { command } from '../ui/command.js';
import { button, el } from '../ui/dom.js';
import { start, type State } from '../ui/page.js';
import { barList, card, facts, heading, icon, nothing, pill, segmented } from '../ui/parts.js';

let part: PartName = 'kube-apiserver';
let only: 'all' | 'notable' = 'notable';

function driftList(list: Drift[], tone: 'warn' | 'error'): HTMLElement {
    return el('ul', { class: 'issues' }, ...list.map((d) => el('li', { class: `issue t-${tone}` }, icon('alert'), el('div', { class: 'issue-title' }, el('span', { class: 'mono' }, `--${d.flag}`), ` on the ${PART_LABEL[d.part]}`), el('div', { class: 'issue-detail' }, d.detail))));
}

function lostCard(c: Cluster, all: Drift[]): HTMLElement {
    if (!c.config) return card('What an upgrade would undo', '', [nothing(`This needs kubeadm-config, which could not be read${c.configError ? `: ${c.configError}` : '. It is not in kube-system.'}`, 'alert')], { icon: 'alert' });
    const lost = all.filter((d) => d.kind === 'lost');
    if (!lost.length) return el('section', { class: 'card' }, el('div', { class: 'all-clear' }, icon('check'), el('div', {}, el('strong', {}, 'An upgrade would undo nothing. '), 'Every flag seen here is kubeadm’s own or is in kubeadm-config.')));
    return card(
        `The next upgrade would undo ${plural(lost.length, 'flag')}`,
        'kubeadm writes the manifests again from kubeadm-config each time it upgrades. These were put in the manifests by hand, so they go. The exception is a cluster upgraded with --patches: a flag your patch files set comes back.',
        [
            driftList(lost, 'warn'),
            el('h3', { class: 'section-title' }, 'To keep them'),
            el('p', { class: 'note' }, 'Edit ClusterConfiguration in kubeadm-config, and make these sections say this. Leave the rest as it is.'),
            command('kubectl -n kube-system edit configmap kubeadm-config', 'edit kubeadm-config'),
            command(keepingConfig(c, all), 'the configuration to add'),
            el('p', { class: 'note' }, 'A flag that names a file also needs the file’s folder in extraVolumes of the same section, unless kubeadm mounts it already. Editing changes nothing by itself: the next upgrade applies it.'),
        ],
        { icon: 'alert' },
    );
}

function unevenCard(all: Drift[]): HTMLElement | null {
    const uneven = all.filter((d) => d.kind === 'uneven');
    const waiting = all.filter((d) => d.kind === 'not-applied');
    if (!uneven.length && !waiting.length) return null;
    return card(
        'Out of step',
        'What a request meets depends on which control plane answers it, so these should agree.',
        [uneven.length ? driftList(uneven, 'warn') : null, waiting.length ? el('div', { class: uneven.length ? 'issues spaced' : '' }, driftList(waiting, 'warn')) : null, waiting.length ? el('p', { class: 'note' }, 'What is in kubeadm-config and not running is applied to a control plane when it is upgraded.') : null],
        { icon: 'sliders' },
    );
}

const ORIGIN: Record<FlagRow['origin'], [string, string, string]> = {
    kubeadm: ['kubeadm', '', 'kubeadm sets this itself'],
    config: ['your configuration', 'info', 'Set by extraArgs in kubeadm-config'],
    changed: ['changed by hand', 'warn', 'kubeadm sets this, but to something else'],
    unknown: ['set by hand', 'warn', 'Neither kubeadm nor kubeadm-config sets this'],
};

function flagsCard(state: State, c: Cluster): HTMLElement {
    const present = PARTS.filter((p) => controlPlanes(c).some((m) => m.parts[p]));
    if (!present.length) return card('Flags', '', [nothing('No control plane pods could be read in kube-system.', 'alert')], { icon: 'list' });
    if (!present.includes(part)) part = present[0] ?? 'kube-apiserver';
    const rows = flagRows(c, part);
    const notable = rows.filter((r) => (r.differs && !r.perMember) || r.origin !== 'kubeadm');
    const shown = only === 'all' ? rows : notable;
    const pick = segmented(
        present.map((p) => ({ value: p, label: PART_LABEL[p] })),
        part,
        (p) => {
            part = p;
            state.draw();
        },
        'Which part of the control plane',
    );
    const filter = segmented(
        [
            { value: 'notable' as const, label: `Yours and uneven (${notable.length})` },
            { value: 'all' as const, label: `All (${rows.length})` },
        ],
        only,
        (v) => {
            only = v;
            state.draw();
        },
        'Which flags',
    );
    const body = shown.map((r) => {
        const [word, tone, why] = c.config || r.origin === 'kubeadm' ? ORIGIN[r.origin] : ['not kubeadm’s own', '', 'kubeadm-config could not be read, so where it comes from is not known'];
        return el('tr', {}, el('td', {}, el('span', { class: 'mono' }, `--${r.flag}`)), el('td', {}, pill(word, tone, why)), el('td', { class: 'wrap' }, values(r)));
    });
    return card(
        'Flags',
        'What each part runs with, read from its pod.',
        [
            el('div', { class: 'toolbar' }, pick, el('span', { class: 'spacer' }), filter),
            shown.length ? el('div', { class: 'table-wrap' }, el('table', { class: 'data' }, el('thead', {}, el('tr', {}, el('th', {}, 'Flag'), el('th', {}, 'Set by'), el('th', {}, 'Value'))), el('tbody', {}, ...body))) : nothing(`The ${PART_LABEL[part]} runs with kubeadm’s own flags, the same on every control plane.`, 'check'),
        ],
        { icon: 'list' },
    );
}

function values(r: FlagRow): HTMLElement {
    const raw = new Set(r.values.map((v) => v.value));
    if (raw.size === 1) return el('span', { class: 'mono' }, r.values[0]?.value ?? '');
    const list = el('div', { class: 'flag-values' });
    for (const v of r.values) list.append(el('span', { class: 'faint' }, v.node), v.value === null ? el('span', { class: r.differs ? 'tone-warn' : 'faint' }, 'not set') : el('span', { class: 'mono' }, v.value));
    return list;
}

function featuresCard(c: Cluster): HTMLElement | null {
    const list = features(c);
    if (!list.length) return null;
    return card(
        'Off unless you turn it on',
        'kubeadm leaves these to you. Whether you want them is your call.',
        [
            el(
                'ul',
                { class: 'checks' },
                ...list.map((f) => el('li', { class: `check t-${f.everywhere ? 'ok' : f.on.length ? 'warn' : 'none'}` }, icon(f.everywhere ? 'check' : f.on.length ? 'alert' : 'info'), el('div', {}, el('div', { class: 'check-title' }, f.label, ' ', pill(f.everywhere ? 'on' : f.on.length ? `only on ${f.on.join(', ')}` : 'off', f.everywhere ? 'ok' : f.on.length ? 'warn' : '')), f.everywhere ? null : el('div', { class: 'check-detail' }, f.detail)), f.everywhere ? null : button('How', () => void k8sdockside.openUrl(f.url), { class: 'btn', 'aria-label': `How to: ${f.label}` }))),
            ),
        ],
        { icon: 'sliders' },
    );
}

function certificatesCard(state: State, c: Cluster): HTMLElement {
    // The soonest first; past a dozen nodes the rest are only further off.
    const kubelets = [...latestBy(state.panel, 'kubelet-cert-days')].sort((a, b) => a[1] - b[1]).slice(0, 12);
    return card(
        'Certificates',
        'The control plane’s certificates are files on its own disks, so the app cannot see when they expire. kubeadm can, on each control plane:',
        [
            command('sudo kubeadm certs check-expiration', 'when the certificates expire'),
            facts([
                ['They last', c.config ? validity(c.config.certificateValidity, '1 year') : 'not known'],
                ['CA certificates last', c.config ? validity(c.config.caValidity, '10 years') : 'not known'],
                ['Renewed by', 'every kubeadm upgrade, on the node it runs on'],
            ]),
            el('p', { class: 'note' }, 'A cluster that goes longer than that without an upgrade locks everyone out. To renew without upgrading, run this on each control plane in turn, then restart its four static pods:'),
            command('sudo kubeadm certs renew all', 'renew the certificates'),
            kubelets.length ? el('h3', { class: 'section-title' }, 'Kubelet certificates, days left') : null,
            kubelets.length ? el('p', { class: 'note section-note' }, 'Each kubelet renews its own, long before it runs out.') : null,
            kubelets.length ? barList(kubelets.map(([label, value]) => ({ label, value, tone: value < 3 ? 'error' : value < 14 ? 'warn' : 'ok' })), (n) => String(Math.floor(n))) : null,
        ],
        { icon: 'key' },
    );
}

start({
    head: (state) => heading('Control plane', state.ctx.contextName),
    draw: (state, c) => {
        const all = drift(c, PARTS);
        return [lostCard(c, all), unevenCard(all), flagsCard(state, c), el('div', { class: 'grid grid-2' }, featuresCard(c), certificatesCard(state, c))];
    },
});
