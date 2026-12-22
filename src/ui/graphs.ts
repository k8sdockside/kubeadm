// A graph with its heading: what it measures, what it reads now, and the line.

import type { Cluster } from '../model/cluster.js';
import { answered, chartOf, latest, latestMax, type Panel } from '../model/series.js';
import { fmt } from '../model/units.js';
import { fromPrometheus, timeChart } from './charts.js';
import { el } from './dom.js';
import { nothing } from './parts.js';

export interface GraphOptions {
    /** What the headline number is: the sum of the series, or the highest. */
    now?: 'sum' | 'max';
    name?: (series: string) => string;
}

export function graph(panel: Panel, id: string, opts: GraphOptions = {}): HTMLElement {
    const chart = chartOf(panel, id);
    const unit = chart?.unit ?? '';
    const now = opts.now === 'sum' ? latest(panel, id) : latestMax(panel, id);
    const box = el(
        'article',
        { class: 'metric' },
        el('div', { class: 'metric-head' }, el('span', { class: 'metric-title' }, chart?.label ?? id), now === null ? null : el('span', { class: 'metric-now', title: opts.now === 'sum' ? 'All of them together, now' : 'The highest of them, now' }, fmt(now, unit))),
        chart?.description ? el('p', { class: 'metric-desc' }, chart.description) : null,
    );
    if (!chart) {
        box.append(el('div', { class: 'chart-empty' }, panel ? 'No answer.' : 'Reading…'));
        return box;
    }
    const { times, series } = fromPrometheus(chart, opts.name);
    box.append(timeChart({ times, series, unit, stacked: false, height: 170, empty: chart.error || 'No samples in this range.' }));
    return box;
}

export function graphs(...cards: HTMLElement[]): HTMLElement {
    return el('div', { class: `metrics${cards.length % 3 === 0 ? ' metrics-3' : ''}` }, ...cards);
}

/** The API servers' metrics name them by address; the reader knows them by node. */
export function byNode(cluster: Cluster): (series: string) => string {
    return (series) => {
        const host = series.replace(/:\d+$/, '').replace(/^\[|\]$/g, '');
        return cluster.machines.find((m) => m.ip === host || m.name === host)?.name ?? series;
    };
}

/**
 * Why there are no graphs, or null when there are. The two reasons need
 * different things done about them, so they are never worded the same way.
 */
export function noGraphs(panel: Panel, error: string | undefined): HTMLElement | null {
    if (!panel) return error ? nothing(`The graphs could not be read: ${error}`, 'alert') : null;
    if (answered(panel)) return null;
    return nothing(panel.source.error ? `The app could not look for a metrics source: ${panel.source.error}` : 'No metrics source was found, so there are no graphs. Set one under this cluster’s settings in the sidebar.', 'info');
}
