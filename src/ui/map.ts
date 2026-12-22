// The cluster, drawn: the address clients use, the control planes behind it
// with what runs on each, etcd as the one thing they share, and the workers.

import { PARTS, PART_LABEL, controlPlanes, quorum, workers, type Cluster, type Machine, type Part } from '../model/cluster.js';
import { plural, type Tone } from '../model/units.js';
import { el, svgEl } from './dom.js';
import { clickable, dot, icon, open, openName } from './parts.js';

const nodeTone = (m: Machine): Tone => (!m.ready ? 'error' : m.cordoned ? 'warn' : 'ok');
const nodeState = (m: Machine) => (!m.ready ? 'not ready' : m.cordoned ? 'cordoned' : 'ready');
/** Past this many, workers are squares: a wall of cards says less than a grid. */
const CARDS = 24;

export function clusterMap(c: Cluster, busy: boolean): HTMLElement {
    const planes = controlPlanes(c);
    const rest = workers(c);
    const row = el('div', { class: 'map-planes' }, ...planes.map((m) => el('div', { class: 'map-cell' }, plane(c, m))));
    row.style.setProperty('--n', String(Math.max(1, planes.length)));
    return el(
        'div',
        {},
        door(c, planes),
        wires(planes, busy),
        row,
        ring(c),
        el('div', { class: 'map-label' }, plural(rest.length, 'worker'), el('span', { class: 'faint' }, rest.length ? '' : 'Every node is a control plane.')),
        rest.length > CARDS ? squares(rest) : el('div', { class: 'map-workers' }, ...rest.map(worker)),
    );
}

function door(c: Cluster, planes: Machine[]): HTMLElement {
    const endpoint = c.config?.endpoint ?? '';
    const note = c.vip ? `kube-vip has it on ${c.vip}` : !endpoint && planes.length === 1 && c.config ? 'no shared address, so a second control plane cannot join' : '';
    return el('div', { class: 'map-door' }, icon('door'), el('strong', {}, endpoint || (planes[0]?.ip ? `${planes[0].ip}:6443` : 'API server')), note ? el('span', { class: 'faint' }, note) : null);
}

/** One wire to the middle of each control plane; the columns are equal, so percentages will do. */
function wires(planes: Machine[], busy: boolean): SVGElement {
    const drawing = svgEl('svg', { class: 'map-wires', viewBox: '0 0 100 40', preserveAspectRatio: 'none', 'aria-hidden': 'true' });
    planes.forEach((m, i) => {
        const x = ((i + 0.5) * 100) / planes.length;
        const up = m.parts['kube-apiserver']?.ready;
        const d = `M50 0C50 24 ${x} 14 ${x} 40`;
        drawing.append(svgEl('path', { d, class: `t-${up ? 'info' : 'error'}` }));
        if (up && busy) drawing.append(svgEl('path', { d, class: 'pulse-line t-info' }));
    });
    return drawing;
}

function plane(c: Cluster, m: Machine): HTMLElement {
    const parts = PARTS.flatMap((name) => m.parts[name] ?? []);
    return el(
        'article',
        { class: `plane t-${nodeTone(m)}` },
        el('div', { class: 'plane-head' }, dot(nodeTone(m)), openName(m.name, { kind: 'nodes', name: m.name }), m.ready && !m.cordoned ? null : el('span', { class: 'faint' }, nodeState(m)), el('span', { class: 'plane-ver', title: 'The kubelet’s version' }, m.kubelet?.text ?? '')),
        ...parts.map((p) => partRow(p, c.leaders[p.name] === m.name)),
        parts.length ? null : el('p', { class: 'note' }, 'Its pods could not be read.'),
    );
}

function partRow(p: Part, leads: boolean): HTMLElement {
    const title = `${PART_LABEL[p.name]}: ${p.ready ? 'ready' : 'not ready'}${p.restarts ? `, restarted ${plural(p.restarts, 'time')}` : ''}`;
    const row = el(
        'div',
        { class: `plane-part t-${p.ready ? 'ok' : 'error'}`, title },
        dot(p.ready ? 'ok' : 'error'),
        el('span', { class: 'name' }, PART_LABEL[p.name], leads ? el('span', { class: 'leads', title: 'Only one does the work at a time; the others wait to take over.' }, 'leads') : null),
        el('span', { class: 'faint' }, p.version?.text ?? ''),
    );
    return clickable(row, () => open({ kind: 'pods', namespace: 'kube-system', name: p.pod }), title);
}

/** What etcd can take, in words. */
export function quorumText(c: Cluster): { tone: Tone; text: string; note: string } {
    const q = quorum(c);
    if (q.external) return { tone: 'info', text: `etcd runs outside the cluster, at ${plural(q.members, 'address', 'addresses')}`, note: 'Its health cannot be seen from here.' };
    if (!q.members) return { tone: '', text: 'No etcd pods could be read', note: '' };
    if (q.members === 1) return { tone: q.ready ? 'warn' : 'error', text: 'One etcd member', note: 'If its disk is lost, so is the cluster. Take snapshots.' };
    const text = `etcd: ${q.ready} of ${q.members} members ready`;
    if (q.spare < 0) return { tone: 'error', text, note: 'No majority, so nothing in the cluster can be changed.' };
    if (q.spare === 0) return { tone: q.ready < q.members ? 'error' : 'warn', text, note: 'It cannot lose any more.' };
    return { tone: q.ready < q.members ? 'warn' : 'ok', text, note: `It can lose ${q.spare} and keep working.` };
}

function ring(c: Cluster): HTMLElement {
    const q = quorumText(c);
    return el('div', { class: `map-ring t-${q.tone || 'none'}` }, icon('disk'), el('strong', {}, q.text), el('span', { class: 'faint' }, q.note));
}

function worker(m: Machine): HTMLElement {
    const node = el(
        'div',
        { class: `worker t-${nodeTone(m)}`, title: `${m.osImage}, ${m.runtime}` },
        el('div', { class: 'top' }, dot(nodeTone(m)), el('span', {}, m.name)),
        el('div', { class: 'sub' }, [m.kubelet?.text, nodeTone(m) === 'ok' ? '' : nodeState(m), m.ip].filter(Boolean).join(' · ')),
    );
    return clickable(node, () => open({ kind: 'nodes', name: m.name }), `${m.name}: ${nodeState(m)}`);
}

function squares(list: Machine[]): HTMLElement {
    return el('div', { class: 'squares' }, ...list.map((m) => clickable(el('span', { class: `square t-${nodeTone(m)}`, title: `${m.name}: ${nodeState(m)}, ${m.kubelet?.text ?? ''}` }), () => open({ kind: 'nodes', name: m.name }), `${m.name}: ${nodeState(m)}`)));
}
