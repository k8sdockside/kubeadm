// The upgrade: where the cluster is, where it can go, what is in the way, and
// every command for every node in order. The page polls while it is open, so a
// step ticks itself off once the cluster shows that it has taken effect.

import { PARTS, PART_LABEL, VERSIONED, clusterVersion, controlPlanes, quorum, runningVersions, type Cluster } from '../model/cluster.js';
import { drift } from '../model/flags.js';
import { chartOf, labelsIn, latestBy } from '../model/series.js';
import { percent, plural, type Tone } from '../model/units.js';
import { packagerOf, plan, snapshotCommand, type NodePlan, type Step } from '../model/upgrade.js';
import { compare, lines, minorOf, parse, targets, type Target, type Version } from '../model/version.js';
import { command } from '../ui/command.js';
import { button, el } from '../ui/dom.js';
import { openView, start, type State } from '../ui/page.js';
import { prepareSsh, sshButton, sshNode, sshSettings } from '../ui/ssh.js';
import { card, dot, heading, icon, meter, openName, pill, segmented } from '../ui/parts.js';

/** What was chosen, by version; the choice outlives a redraw. */
let chosen = '';
let typed = '';
/** Nodes somebody opened or closed themselves, against what the page would do. */
const toggled = new Map<string, boolean>();

const KIND: Record<Target['kind'], string> = { finish: 'finish this one', patch: 'fixes only', minor: 'next minor version' };

function date(rfc: string): string {
    const t = Date.parse(rfc);
    return Number.isNaN(t) ? '' : new Date(t).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
}

function road(state: State, now: Version, target: Version | null): HTMLElement | null {
    const all = lines(state.releases ?? []);
    if (!all.length) return null;
    // From a little behind the cluster to the newest there is.
    const first = Math.max(0, Math.min(all.findIndex((l) => l.minor === minorOf(now)), all.length - 4));
    const shown = all.slice(Math.max(0, first - (first > 0 && all.length - first < 5 ? 1 : 0)));
    const stops = shown.map((l) => {
        const here = l.minor === minorOf(now);
        const goal = target && !here && l.minor === minorOf(target);
        return el(
            'div',
            { class: `stop t-${{ yes: 'ok', ending: 'warn', no: 'none' }[l.support]}${here ? ' here' : ''}${goal ? ' goal' : ''}` },
            el('div', { class: 'stop-flag' }, here ? 'you are here' : goal ? 'next' : ''),
            el('span', { class: 'stop-knob' }),
            el('div', { class: 'stop-minor' }, l.minor),
            el('div', { class: 'stop-sub' }, `newest is ${l.newest.version.text}`),
            el('div', { class: 'stop-sub' }, date(l.newest.publishedAt)),
            el('div', { class: 'stop-sub' }, { yes: 'gets fixes', ending: 'fixes end soon', no: 'no more fixes' }[l.support]),
        );
    });
    const node = el('div', { class: 'road' }, ...stops);
    node.style.setProperty('--n', String(stops.length));
    return node;
}

function choice(state: State, now: Version, offers: Target[], target: Target | null): HTMLElement {
    const body: (Node | null)[] = [road(state, now, target?.version ?? null)];
    if (offers.length > 1) {
        body.push(
            el(
                'div',
                { class: 'offer' },
                el('span', {}, 'Upgrade to'),
                segmented(
                    offers.map((t) => ({ value: t.version.text, label: `${t.version.text}: ${KIND[t.kind]}` })),
                    target?.version.text ?? '',
                    (value) => {
                        chosen = value;
                        state.draw();
                    },
                    'The version to upgrade to',
                ),
            ),
        );
    }
    if (target?.release?.url) {
        const { url } = target.release;
        const changes = `https://github.com/kubernetes/kubernetes/blob/master/CHANGELOG/CHANGELOG-${minorOf(target.version)}.md`;
        body.push(el('div', { class: 'offer' }, button('What is new', () => void k8sdockside.openUrl(changes), { class: 'btn' }), button(`Release ${target.version.text}`, () => void k8sdockside.openUrl(url), { class: 'btn' })));
    }
    if (target?.kind === 'finish') body.push(el('p', { class: 'note' }, `Part of the cluster already runs ${target.version.text}. Finish that before going further: kubeadm moves the whole cluster one step at a time.`));
    if (target?.kind === 'minor' && target.version.patch === 0) body.push(el('p', { class: 'note' }, `${target.version.text} is the first release of ${minorOf(target.version)}. Many wait for ${minorOf(target.version)}.1 before they upgrade a cluster people depend on.`));
    if (!state.releases && state.errors.has('releases')) {
        const field = el('input', { type: 'text', value: typed, placeholder: '1.38.1', 'aria-label': 'The version to upgrade to', 'data-key': 'typed' });
        field.addEventListener('input', () => (typed = field.value));
        const use = () => {
            chosen = '';
            state.draw();
        };
        field.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') use();
        });
        const v = parse(typed.trim());
        const wrong = !typed ? '' : !v ? 'That is not a version, such as 1.38.1.' : allowed(now, v) ? '' : `From ${now.text}, kubeadm goes to a newer ${minorOf(now)} or to ${now.major}.${now.minor + 1}, and no further.`;
        body.push(el('p', { class: 'note' }, `The published releases could not be looked up: ${state.errors.get('releases')}. Type the version you want.`), el('div', { class: 'offer' }, field, button('Show the steps', use, { class: 'btn' }), wrong ? el('span', { class: 'tone-warn' }, wrong) : null));
    }
    return card(target?.kind === 'finish' ? `Finish the upgrade to ${target.version.text}` : target ? `From ${now.text} to ${target.version.text}` : `The cluster is on ${now.text}`, 'The three newest minor versions get fixes, and the one before them for a couple of months more. kubeadm goes up one minor version at a time.', body, { icon: 'up' });
}

const allowed = (now: Version, v: Version) => v.major === now.major && compare(v, now) > 0 && v.minor - now.minor <= 1;

// ----- before you start ----------------------------------------------------------

interface Check {
    tone: Tone;
    title: string;
    detail: string;
    action?: Node;
    code?: HTMLElement;
}

function checks(state: State, c: Cluster, now: Version, target: Version): Check[] {
    const out: Check[] = [];
    const down = c.machines.filter((m) => !m.ready);
    const stops = down.some((m) => m.controlPlane);
    out.push(down.length ? { tone: stops ? 'error' : 'warn', title: `${plural(down.length, 'node')} not ready`, detail: `${down.map((m) => m.name).join(', ')}. ${stops ? 'kubeadm refuses to start while a control plane is not ready.' : 'The control planes can go ahead, but pods drained from other nodes have less room to go to.'}` } : { tone: 'ok', title: 'Every node is ready', detail: '' });

    const q = quorum(c);
    if (q.external) out.push({ tone: 'info', title: 'etcd runs outside the cluster', detail: 'kubeadm does not upgrade it. Check that its version suits the new Kubernetes version.' });
    else if (q.members) out.push(q.ready < q.members ? { tone: 'error', title: 'etcd is missing a member', detail: `${q.ready} of ${q.members} are ready. Each control plane takes its member down for a moment, so mend this first.` } : { tone: 'ok', title: `${q.members === 1 ? 'etcd is' : `All ${q.members} etcd members are`} ready`, detail: '' });

    // The metric counts since each API server started, so an old one says nothing about yesterday.
    const used = [...latestBy(state.panel, 'deprecated-apis').keys()].map(labelsIn).filter((l) => l.removed_release);
    const gone = used.filter((l) => {
        const [major, minor] = (l.removed_release ?? '').split('.').map(Number);
        return (major ?? 0) < target.major || (major === target.major && (minor ?? 0) <= target.minor);
    });
    const known = chartOf(state.panel, 'api-rate')?.series.length;
    // Nothing is removed within a minor version.
    if (minorOf(target) === minorOf(now)) out.push({ tone: 'ok', title: `No API is removed within ${minorOf(target)}`, detail: '' });
    else if (gone.length) out.push({ tone: 'error', title: `${plural(gone.length, 'API')} in use ${gone.length === 1 ? 'is' : 'are'} gone in ${minorOf(target)}`, detail: `${gone.map((l) => `${l.resource} in ${[l.group, l.version].filter(Boolean).join('/')}`).join(', ')}. Something has asked for ${gone.length === 1 ? 'it' : 'them'} since the API servers started. The API server’s audit log can say what.` });
    else out.push(known ? { tone: 'ok', title: `Nothing uses an API that ${minorOf(target)} removes`, detail: 'Counted since each API server last started.' } : { tone: 'info', title: 'Deprecated APIs could not be checked', detail: 'That needs the API servers’ metrics. Read the changelog for what was removed.' });

    if (c.config) {
        const lost = drift(c, PARTS).filter((d) => d.kind === 'lost');
        if (lost.length) out.push({ tone: 'warn', title: `The upgrade undoes ${plural(lost.length, 'flag')} set by hand`, detail: `${lost.map((d) => `--${d.flag} (${PART_LABEL[d.part]})`).join(', ')}. Put them in kubeadm-config first.`, action: button('See them', () => openView('control-plane'), { class: 'btn' }) });
        else out.push({ tone: 'ok', title: 'No flags would be lost', detail: 'Everything the control plane runs with is in kubeadm-config or is kubeadm’s own.' });
    } else out.push({ tone: 'warn', title: 'kubeadm-config could not be read', detail: c.configError || 'It is not in kube-system, and kubeadm needs it to upgrade.' });

    if (state.drains) {
        const stuck = [...state.drains].flatMap(([node, d]) => (d.blockers.some((b) => !b.liftsItself) ? [node] : []));
        if (stuck.length) out.push({ tone: 'warn', title: `Draining would stop on ${plural(stuck.length, 'node')}`, detail: `${stuck.join(', ')}. A disruption budget there allows nothing to move. The steps below say which.` });
        else out.push({ tone: 'ok', title: 'No disruption budget stops a drain now', detail: '' });
    } else out.push({ tone: 'info', title: 'Draining could not be checked', detail: 'That needs to read every pod and disruption budget.' });

    const snapshot = snapshotCommand(c);
    if (snapshot) out.push({ tone: 'info', title: 'Take a snapshot of etcd', detail: 'It is the way back if everything else fails. The file lands in /var/lib/etcd on that node: copy it off the machine, and guard it, because it holds every Secret.', code: command(snapshot, 'a snapshot of etcd') });
    out.push({ tone: 'info', title: 'Swap, disk space and the container runtime', detail: 'Only the node itself can tell. kubeadm checks them when it runs, and changes nothing if one fails.' });
    return out;
}

const RANK: Record<string, number> = { error: 0, warn: 1, info: 2, '': 2, ok: 3 };

function checksCard(list: Check[]): HTMLElement {
    const bad = list.filter((x) => x.tone === 'error' || x.tone === 'warn').length;
    return card(
        'Before you start',
        bad ? `${plural(bad, 'thing')} to look at first.` : 'Nothing seen from here is in the way.',
        [
            el(
                'ul',
                { class: 'checks' },
                ...[...list].sort((a, b) => (RANK[a.tone] ?? 2) - (RANK[b.tone] ?? 2)).map((x) =>
                    el('li', { class: `check t-${x.tone || 'none'}` }, icon(x.tone === 'ok' ? 'check' : x.tone === 'info' ? 'info' : 'alert'), el('div', {}, el('div', { class: 'check-title' }, x.title), x.detail ? el('div', { class: 'check-detail' }, x.detail) : null), x.action ?? null, x.code ?? null),
                ),
            ),
        ],
        { icon: 'list' },
    );
}

// ----- the steps -----------------------------------------------------------------

function stepsCard(state: State, plans: NodePlan[], target: Version): HTMLElement {
    const steps = plans.flatMap((p) => p.steps);
    const done = steps.filter((s) => s.done).length;
    const finished = plans.filter((p) => p.done).length;
    return card(
        'Node by node',
        'Control planes first and one at a time, then the workers. Run the commands yourself; each step ticks when the cluster shows it has taken effect, within about ten seconds.',
        [
            el('div', { class: 'progress' }, meter(percent(done, steps.length), finished === plans.length ? 'ok' : 'info', 'Steps done'), el('strong', {}, `${finished} of ${plural(plans.length, 'node')} done`)),
            finished === plans.length ? el('div', { class: 'all-clear' }, icon('check'), el('div', {}, el('strong', {}, `Every node runs ${target.text}. `), 'The upgrade is finished.')) : null,
            finished === plans.length ? null : sshSettings(state.draw),
            ...plans.map((p) => nodePlan(state, p)),
        ],
        { icon: 'server' },
    );
}

function nodePlan(state: State, p: NodePlan): HTMLElement {
    const { machine: m } = p;
    const open = toggled.get(m.name) ?? p.current;
    const next = p.steps.find((s) => !s.done);
    const started = p.steps.some((s) => s.done);
    const summary = el(
        'summary',
        { 'data-key': `node:${m.name}` },
        dot(p.done ? 'ok' : p.current ? 'info' : ''),
        el('span', { class: 'node-name' }, m.name),
        el('span', { class: 'faint' }, p.role === 'worker' ? 'worker' : p.role === 'first' ? 'control plane, the first' : 'control plane'),
        p.done ? pill('done', 'ok') : p.current ? pill(started ? 'in progress' : 'next', 'info') : null,
        !p.done && p.drain.blockers.some((b) => !b.liftsItself) && !m.cordoned ? pill('drain would stop', 'warn') : null,
        el('span', { class: 'beads', title: `${p.steps.filter((s) => s.done).length} of ${p.steps.length} steps` }, ...p.steps.map((s) => el('span', { class: `bead${s.done ? ' done' : ''}` }))),
    );
    const box = el('details', { class: `node-plan${p.current ? ' current' : ''}` }, summary);
    if (open) {
        box.setAttribute('open', '');
        if (!p.done) box.append(sshNode(m, state.draw) ?? '');
        box.append(el('ol', { class: 'steps' }, ...p.steps.map((s, i) => step(state, p, s, i, s === next && p.current))));
    }
    // Drawn again rather than unfolded: a closed node's steps are not made until asked for.
    summary.addEventListener('click', (e) => {
        e.preventDefault();
        toggled.set(m.name, !open);
        state.draw();
    });
    return box;
}

function step(state: State, p: NodePlan, s: Step, i: number, next: boolean): HTMLElement {
    return el(
        'li',
        { class: `step${s.done ? ' done' : ''}${next ? ' next' : ''}` },
        el('span', { class: 'step-num', 'aria-label': s.done ? 'done' : `step ${i + 1}` }, s.done ? icon('tick') : String(i + 1)),
        el(
            'div',
            {},
            el('div', { class: 'step-head' }, el('span', { class: 'step-title' }, s.title), s.done ? null : pill(s.where === 'node' ? `on ${p.machine.name}` : 'where you use kubectl'), s.done || s.where !== 'node' ? null : sshButton(p.machine, state.draw)),
            s.done ? null : s.id === 'drain' ? drainNotes(p) : null,
            s.done ? null : command(s.commands, `${s.title}, ${p.machine.name}`),
            s.note && !s.done ? el('p', { class: 'note' }, s.note) : null,
        ),
    );
}

const some = (names: string[]) => `${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`;

function drainNotes(p: NodePlan): HTMLElement | null {
    const list = el('ul', { class: 'issues' });
    const add = (tone: string, title: string, detail: string, ref?: K8sDockside.ObjectRef) => list.append(el('li', { class: `issue t-${tone}` }, icon(tone === 'info' ? 'info' : 'alert'), el('div', { class: 'issue-title' }, ref ? openName(title, ref) : title), el('div', { class: 'issue-detail' }, detail)));
    for (const b of p.drain.blockers) {
        const ref = { kind: 'poddisruptionbudgets', namespace: b.namespace, name: b.budget };
        if (b.liftsItself) add('info', `${b.namespace}/${b.budget}`, 'Longhorn lifts this budget by itself once the node is cordoned and its volumes have a healthy copy elsewhere. The drain waits for that.', ref);
        else add('warn', `${b.namespace}/${b.budget} lets nothing move`, `It covers ${some(b.pods)}. The drain keeps trying until it does: add a replica, or loosen the budget for a while.`, ref);
    }
    if (p.drain.alone.length) add('warn', `${plural(p.drain.alone.length, 'pod')} nothing would start again`, `${some(p.drain.alone)}. The drain refuses them unless you add --force, which deletes them for good.`);
    return list.childElementCount ? list : null;
}

// ----- what runs where -------------------------------------------------------------

function versionsCard(c: Cluster, target: Version): HTMLElement {
    const cell = (v: Version | null | undefined) => el('td', {}, v ? el('span', { class: 'ver' }, dot(compare(v, target) >= 0 ? 'ok' : 'warn'), v.text) : el('span', { class: 'faint' }, '—'));
    const etcd = c.machines.some((m) => m.parts.etcd);
    const rows = c.machines.map((m) =>
        el(
            'tr',
            {},
            el('td', {}, openName(m.name, { kind: 'nodes', name: m.name })),
            ...VERSIONED.map((p) => cell(m.parts[p]?.version)),
            cell(m.kubelet),
            etcd ? el('td', {}, m.parts.etcd?.version?.text ?? el('span', { class: 'faint' }, '—')) : null,
            el('td', { class: 'faint' }, m.osImage),
            el('td', { class: 'faint' }, m.runtime.replace('://', ' ')),
        ),
    );
    const head = ['Node', ...VERSIONED.map((p) => PART_LABEL[p]), 'Kubelet', ...(etcd ? ['etcd'] : []), 'System', 'Runtime'];
    return card('What runs where', `Green is on ${target.text}. etcd has versions of its own, and kubeadm picks the one that belongs with the cluster’s.`, [el('div', { class: 'table-wrap' }, el('table', { class: 'data' }, el('thead', {}, el('tr', {}, ...head.map((h) => el('th', {}, h)))), el('tbody', {}, ...rows)))], { icon: 'layers' });
}

/**
 * The last step of an upgrade, once every version is in place: the plan is
 * for the next upgrade by then, and this must not be lost with the old one.
 */
function letIn(c: Cluster): HTMLElement | null {
    const shut = c.machines.filter((m) => m.ready && m.cordoned);
    if (!shut.length) return null;
    return card(`${shut.map((m) => m.name).join(', ')} ${shut.length === 1 ? 'takes' : 'take'} no new pods`, 'Cordoned, as a drain leaves a node. If the work there is done, let pods back in.', [command(shut.map((m) => `kubectl uncordon ${m.name}`).join('\n'), 'let pods back in')], { icon: 'alert' });
}

let asked = false;
start({
    drains: true,
    releases: true,
    interval: 8_000,
    head: (state) => heading('Upgrade', state.ctx.contextName),
    draw: (state, c) => {
        if (!asked) {
            asked = true;
            void prepareSsh(state.draw);
        }
        const now = clusterVersion(c);
        if (!now) return [card('Upgrade', '', [el('p', { class: 'note' }, 'No API server pod could be read in kube-system, so the cluster’s version is not known.')])];
        const offers = targets(runningVersions(c), state.releases ?? []);
        const own = !state.releases ? parse(typed.trim()) : null;
        if (own && !offers.length && allowed(now, own)) offers.push({ kind: own.minor > now.minor ? 'minor' : 'patch', version: own, release: null });
        // An upgrade started from here goes on being the target after its first node has it.
        const target = offers.find((t) => t.version.text === chosen) ?? offers[0] ?? null;
        if (!target) {
            const settled = state.releases ? el('div', { class: 'all-clear' }, icon('check'), el('div', {}, el('strong', {}, 'Nothing to upgrade to. '), `${now.text} is the newest release kubeadm can take this cluster to.`)) : null;
            return [letIn(c), choice(state, now, offers, null), settled, versionsCard(c, now)];
        }
        const plans = plan(c, target.version, state.drains ?? undefined);
        const other = controlPlanes(c).concat(c.machines).some((m) => packagerOf(m.osImage) === 'other');
        return [
            target.kind === 'finish' ? null : letIn(c),
            choice(state, now, offers, target),
            checksCard(checks(state, c, now, target.version)),
            stepsCard(state, plans, target.version),
            other ? el('p', { class: 'note' }, 'Some nodes run a system this page has no package commands for, so those steps say what to install instead.') : null,
            versionsCard(c, target.version),
        ];
    },
});
