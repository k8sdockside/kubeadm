// The things every page in this plugin does the same way.
//
// A page is two or three reads that finish at different times -- the
// cluster's objects, the graphs, the published releases -- so each is polled
// on its own and the page is redrawn from whatever has arrived. A failure is
// a sentence on the page: the frame is sandboxed, and nobody can open its
// console.

import { clusterFrom, type Cluster } from '../model/cluster.js';
import type { Panel } from '../model/series.js';
import { drainChecks, type DrainCheck } from '../model/upgrade.js';
import { releasesFrom, type Release } from '../model/version.js';
import { button, byId, el, replace } from './dom.js';
import { segmented } from './parts.js';

export const RANGES = [
    { minutes: 60, label: '1h' },
    { minutes: 360, label: '6h' },
    { minutes: 1440, label: '24h' },
    { minutes: 10080, label: '7d' },
];

export function message(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
}

/** Runs `body` now and `ms` after each run ends; waits while the window is hidden. */
export function every(ms: number, body: () => Promise<void>): void {
    const run = async () => {
        if (document.visibilityState === 'hidden') {
            document.addEventListener('visibilitychange', () => void run(), { once: true });
            return;
        }
        await body().catch(() => undefined);
        setTimeout(() => void run(), ms);
    };
    void run();
}

interface Read {
    cluster: Cluster;
    /** What draining each node runs into; null when that was not asked for or could not be read. */
    drains: Map<string, DrainCheck> | null;
}

async function readCluster(withDrains: boolean): Promise<Read> {
    let configError = '';
    const quiet = (kind: string, namespace?: string) => k8sdockside.list(namespace ? { kind, namespace } : { kind }).catch(() => []);
    const [nodes, pods, daemonsets, deployments, leases, map, budgets] = await Promise.all([
        // Not optional: without nodes there is nothing to say, and an error
        // beats a page claiming there is no cluster.
        k8sdockside.list({ kind: 'nodes' }),
        k8sdockside.list(withDrains ? { kind: 'pods' } : { kind: 'pods', namespace: 'kube-system' }).catch(() => null),
        quiet('daemonsets'),
        quiet('deployments', 'kube-system'),
        quiet('leases', 'kube-system'),
        k8sdockside.get<K8sDockside.KubeObject & { data?: Record<string, string> }>({ kind: 'configmaps', namespace: 'kube-system', name: 'kubeadm-config' }).catch((err: unknown) => {
            if (!/not ?found/i.test(message(err))) configError = message(err);
            return null;
        }),
        withDrains ? k8sdockside.list({ kind: 'poddisruptionbudgets' }).catch(() => null) : null,
    ]);
    const cluster = clusterFrom({ nodes, pods: pods ?? [], daemonsets, deployments, leases, config: map?.data?.ClusterConfiguration ?? '', configError });
    return { cluster, drains: pods && budgets ? drainChecks(pods, budgets) : null };
}

export interface State extends Partial<Read> {
    ctx: K8sDockside.Context;
    panel: Panel;
    /** Null until asked, and when the app cannot or may not ask GitHub. */
    releases: Release[] | null;
    minutes: number;
    /** Why the last read of something failed, by what it was. */
    errors: Map<string, string>;
    draw: () => void;
}

export interface PageOptions {
    /** Reads every pod and disruption budget, for what a drain runs into. */
    drains?: boolean;
    releases?: boolean;
    /** Whether the page has graphs, and so a time range to choose. */
    range?: boolean;
    /** How often the objects are read, in ms. */
    interval?: number;
    head: (state: State, controls: HTMLElement | null) => HTMLElement;
    draw: (state: State, cluster: Cluster) => (Node | null)[];
}

export function start(opts: PageOptions): void {
    const body = byId('body');
    void (async () => {
        let ctx: K8sDockside.Context;
        try {
            ctx = await k8sdockside.ready();
        } catch (err) {
            replace(body, failure(message(err)));
            return;
        }
        const state: State = { ctx, panel: null, releases: null, minutes: 360, errors: new Map(), draw: () => undefined };
        const kept = await k8sdockside.storage?.get<number>('range').catch(() => null);
        if (RANGES.some((r) => r.minutes === kept)) state.minutes = kept as number;

        const loadPanel = async () => {
            const minutes = state.minutes;
            try {
                const panel = await k8sdockside.charts({ minutes });
                // The range changed while this was on its way: a newer answer is coming.
                if (minutes !== state.minutes) return;
                state.panel = panel;
                state.errors.delete('graphs');
            } catch (err) {
                state.errors.set('graphs', message(err));
            }
            state.draw();
        };
        const controls = opts.range
            ? segmented(
                  RANGES.map((r) => ({ value: String(r.minutes), label: r.label })),
                  String(state.minutes),
                  (value) => {
                      state.minutes = Number(value);
                      void k8sdockside.storage?.set('range', state.minutes).catch(() => undefined);
                      void loadPanel();
                  },
                  'Time range of the graphs',
              )
            : null;
        let shown = false;
        state.draw = () => {
            try {
                replace(byId('head'), opts.head(state, controls));
                const { cluster } = state;
                if (!cluster) {
                    const why = state.errors.get('cluster');
                    if (why) replace(body, failure(why));
                    return;
                }
                // Somebody reading a value off a graph, or marking a command to
                // copy, is left alone: a redraw would take it from under them.
                if (shown && (body.querySelector('.tip:not([hidden])') || marking(body))) return;
                const at = window.scrollY;
                const focus = document.activeElement?.getAttribute('data-key');
                replace(body, ...(absent(cluster) ?? opts.draw(state, cluster)), foot(state));
                shown = true;
                window.scrollTo(0, at);
                const again = focus ? body.querySelector<HTMLElement>(`[data-key="${CSS.escape(focus)}"]`) : null;
                again?.focus();
                // Somebody typing goes on where they were, not in front of it.
                if (again instanceof HTMLInputElement) again.setSelectionRange(again.value.length, again.value.length);
            } catch (err) {
                replace(body, failure(message(err)));
            }
        };
        state.draw();

        // Redrawn only when something changed, so a page left open sits still.
        let drawn = '';
        every(opts.interval ?? 15_000, async () => {
            try {
                Object.assign(state, await readCluster(opts.drains ?? false));
                state.errors.delete('cluster');
            } catch (err) {
                state.errors.set('cluster', message(err));
            }
            const now = JSON.stringify([state.cluster, [...(state.drains ?? [])], state.errors.get('cluster')]);
            if (now === drawn) return;
            drawn = now;
            state.draw();
        });
        every(45_000, loadPanel);
        if (opts.releases) {
            every(3_600_000, async () => {
                try {
                    if (!k8sdockside.releases) throw new Error('this version of the app cannot ask');
                    state.releases = releasesFrom(await k8sdockside.releases('kubernetes/kubernetes'));
                    state.errors.delete('releases');
                } catch (err) {
                    state.errors.set('releases', message(err));
                }
                state.draw();
            });
        }
        // The colours in the graphs are tokens and follow by themselves; how a
        // time is written does not.
        k8sdockside.on('datetime', () => state.draw());
    })();
}

function marking(body: HTMLElement): boolean {
    const s = window.getSelection();
    return !!s && !s.isCollapsed && !!s.anchorNode && body.contains(s.anchorNode);
}

/** Said instead of a page when kubeadm did not make this cluster, or that cannot be told. */
function absent(cluster: Cluster): HTMLElement[] | null {
    if (cluster.kubeadm) return null;
    const why = cluster.configError
        ? `The ConfigMap kubeadm-config in kube-system could not be read, and no control plane pod carries kubeadm’s mark: ${cluster.configError}`
        : 'There is no kubeadm-config in kube-system, and no control plane pod carries kubeadm’s mark. A managed cluster, k3s, RKE2 and Talos set up their control plane in their own way, and are upgraded in it too.';
    return [
        el(
            'section',
            { class: 'card' },
            el('h2', {}, cluster.configError ? 'Cannot tell whether kubeadm made this cluster' : 'kubeadm did not make this cluster'),
            el('p', { class: 'note' }, why),
        ),
    ];
}

function foot(state: State): HTMLElement {
    const { plugin } = state.ctx;
    return el('footer', { class: 'foot' }, el('span', {}, plugin?.version ? `Plugin ${plugin.version}` : 'About'), ...(plugin?.links ?? []).map((l) => button(l.label, () => void k8sdockside.openUrl(l.url), { class: 'link-name' })));
}

export function failure(text: string): HTMLElement {
    return el('div', { class: 'failure' }, el('strong', {}, 'That did not work. '), text);
}

export function openView(id: string): void {
    void k8sdockside.openView(id).catch(() => undefined);
}
