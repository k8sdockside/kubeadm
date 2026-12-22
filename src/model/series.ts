// Reading the plugin's charts: the latest value, and a value over time.

export type Panel = K8sDockside.ChartsPanel | null;
export interface Point {
    t: number;
    v: number;
}

export function chartOf(panel: Panel, id: string): K8sDockside.Chart | null {
    return panel?.charts.find((c) => c.id === id) ?? null;
}

export function answered(panel: Panel): boolean {
    return !!panel?.source.available;
}

/** The app asks for 120 steps over the range, never finer than 15 seconds. */
export function stepOf(panel: Panel): number {
    return Math.max(15, ((panel?.range || 60) * 60) / 120);
}

/** The newest sample anywhere, which is "now" as far as the charts know. */
export function nowOf(panel: Panel): number {
    let t = 0;
    for (const c of panel?.charts ?? []) for (const s of c.series) t = Math.max(t, s.points[s.points.length - 1]?.t ?? 0);
    return t || Date.now() / 1000;
}

/** Each series' last sample -- only if it is current: a job gone an hour ago is not up now. */
export function latestBy(panel: Panel, id: string): Map<string, number> {
    const out = new Map<string, number>();
    const c = chartOf(panel, id);
    if (!c) return out;
    const now = nowOf(panel);
    const step = stepOf(panel);
    for (const s of c.series) {
        const p = s.points[s.points.length - 1];
        if (p && Number.isFinite(p.v) && now - p.t <= step * 2) out.set(s.name, (out.get(s.name) ?? 0) + p.v);
    }
    return out;
}

/** The sum of the current values, or null when there are none -- which is not zero. */
export function latest(panel: Panel, id: string, series?: string): number | null {
    const by = latestBy(panel, id);
    if (series !== undefined) return by.get(series) ?? null;
    return by.size ? [...by.values()].reduce((a, b) => a + b, 0) : null;
}

export function latestMax(panel: Panel, id: string): number | null {
    const values = [...latestBy(panel, id).values()];
    return values.length ? Math.max(...values) : null;
}

/** The chosen series added together at each moment -- or the highest of them. */
export function overTime(panel: Panel, id: string, keep: (name: string) => boolean = () => true, max = false): Point[] {
    const at = new Map<number, number>();
    for (const s of chartOf(panel, id)?.series ?? []) {
        if (!keep(s.name)) continue;
        for (const p of s.points) {
            if (!Number.isFinite(p.v)) continue;
            const had = at.get(p.t);
            at.set(p.t, had === undefined ? p.v : max ? Math.max(had, p.v) : had + p.v);
        }
    }
    return [...at].sort((a, b) => a[0] - b[0]).map(([t, v]) => ({ t, v }));
}

/** "alertname=X, alertstate=firing" -> its labels. A series with no legend is named so. */
export function labelsIn(name: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const part of name.split(', ')) {
        const i = part.indexOf('=');
        if (i > 0) out[part.slice(0, i)] = part.slice(i + 1);
    }
    return out;
}
