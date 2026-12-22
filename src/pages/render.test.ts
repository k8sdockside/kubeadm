// @vitest-environment happy-dom
//
// Does each page draw, for each kind of cluster it may meet? The model tests
// say the answers are right; these say they reach the screen.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calm, fakeBridge, foreign, lone, makeCluster, midway, wide, CONFIG, type BridgeOptions, type Fixture } from '../fixtures.js';

const PAGES: Record<string, () => Promise<unknown>> = {
    overview: () => import('./overview.js'),
    upgrade: () => import('./upgrade.js'),
    'control-plane': () => import('./control-plane.js'),
};

declare function setImmediate(fn: (value: unknown) => void): void;
async function settle(): Promise<void> {
    for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r));
}
const text = () => document.body.textContent ?? '';
async function render(page: string, fixture: Fixture, opts: BridgeOptions = {}): Promise<string> {
    document.body.innerHTML = '<div id="head"></div><div id="body"></div>';
    (globalThis as unknown as { k8sdockside: unknown }).k8sdockside = fakeBridge(fixture, opts);
    vi.resetModules();
    await PAGES[page]?.();
    await settle();
    return text();
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
});
afterEach(() => {
    vi.useRealTimers();
});

describe.each(Object.keys(PAGES))('%s', (page) => {
    it.each([
        ['a cluster halfway through', midway, {}],
        ['a healthy cluster', calm, {}],
        ['one node, configuration refused', lone, {}],
        ['external etcd and many workers', wide, {}],
        ['a cluster kubeadm did not make', foreign, {}],
        ['no metrics', midway, { none: true }],
        ['no releases', calm, { offline: 'looking up releases is switched off' }],
        ['pods and budgets refused', calm, { refuse: ['pods', 'poddisruptionbudgets', 'leases', 'daemonsets', 'deployments'] }],
    ] as [string, Fixture, BridgeOptions][])('draws for %s', async (_name, fixture, opts) => {
        const out = await render(page, fixture, opts);
        expect(out).not.toContain('That did not work');
        expect(out).not.toMatch(/NaN|undefined|Infinity|\[object/);
        expect(out.length).toBeGreaterThan(80);
    });
    it('says why when nodes cannot be read', async () => {
        expect(await render(page, calm, { refuse: ['nodes'] })).toContain('nodes is forbidden');
    });
    it('says so when kubeadm did not make the cluster', async () => {
        expect(await render(page, foreign)).toContain('kubeadm did not make this cluster');
    });
});

describe('overview', () => {
    it('draws every part of every control plane, and who leads', async () => {
        await render('overview', midway);
        expect(document.querySelectorAll('.plane')).toHaveLength(3);
        expect(document.querySelectorAll('.plane-part')).toHaveLength(12);
        expect([...document.querySelectorAll('.leads')].map((n) => n.closest('.plane')?.querySelector('.link-name')?.textContent)).toEqual(['cp2', 'cp3']);
    });
    it('names the graphs’ lines by node', async () => {
        const out = await render('overview', calm);
        expect(out).toContain('cp1');
        expect(out).not.toContain('10.0.0.11:6443');
    });
    it('warns of a kubelet certificate that was not renewed', async () => {
        expect(await render('overview', calm, { certDays: 2.5 })).toContain('The kubelet certificate on cp1 expires in 2 days');
    });
    it('is calm when all is well', async () => {
        const out = await render('overview', calm);
        expect(out).toContain('All is well');
        expect(out).toContain('1.38 is out');
    });
});

describe('upgrade', () => {
    it('opens the node to work on, with only the steps that are left', async () => {
        await render('upgrade', midway);
        const open = document.querySelectorAll('.node-plan[open]');
        expect(open).toHaveLength(1);
        expect(open[0]?.querySelector('.node-name')?.textContent).toBe('cp2');
        expect([...(open[0]?.querySelectorAll('pre') ?? [])].map((n) => n.textContent?.split('\n').at(-1))).toEqual(['sudo systemctl restart kubelet', 'kubectl uncordon cp2']);
    });
    it('unfolds a node when it is picked, and says what stops its drain', async () => {
        await render('upgrade', midway);
        document.querySelector<HTMLElement>('[data-key="node:worker-1"]')?.click();
        expect(document.querySelectorAll('.node-plan[open]')).toHaveLength(2);
        expect(text()).toContain('shop/orders-db lets nothing move');
    });
    it('changes the plan with the version chosen', async () => {
        const out = await render('upgrade', midway);
        expect(out).toContain('Finish the upgrade to 1.37.4');
        [...document.querySelectorAll<HTMLElement>('.offer .segmented button')].find((b) => b.textContent?.startsWith('1.38.0'))?.click();
        expect(text()).toContain('sudo kubeadm upgrade apply v1.38.0');
        expect(text()).toContain('is the first release of 1.38');
    });
    it('names the APIs the new version removes, and not those it keeps', async () => {
        const deprecated: BridgeOptions['deprecated'] = [['flowcontrol.apiserver.k8s.io', 'v1beta9', 'flowschemas', '1.38'], ['', 'v1', 'later', '1.41']];
        const out = await render('upgrade', calm, { deprecated });
        expect(out).toContain('1 API in use is gone in 1.38');
        expect(out).toContain('flowschemas in flowcontrol.apiserver.k8s.io/v1beta9');
        expect(out).not.toContain('later in');
    });
    it('takes a version typed in when the releases cannot be looked up', async () => {
        await render('upgrade', calm, { offline: 'switched off' });
        const type = (value: string) => {
            const field = document.querySelector<HTMLInputElement>('input[type=text]');
            if (!field) throw new Error('no field');
            field.value = value;
            field.dispatchEvent(new Event('input'));
            [...document.querySelectorAll('button')].find((b) => b.textContent === 'Show the steps')?.click();
        };
        type('1.39.0');
        expect(text()).toContain('and no further');
        type('1.38.1');
        expect(text()).toContain('sudo kubeadm upgrade apply v1.38.1');
    });
    it('keeps the last uncordon when every version is in place', async () => {
        const done = makeCluster([{ name: 'cp1', ip: '10.0.0.1', plane: '1.38.0', kubelet: '1.38.0' }, { name: 'w1', ip: '10.0.0.2', kubelet: '1.38.0', cordoned: true }], CONFIG());
        const out = await render('upgrade', done);
        expect(out).toContain('kubectl uncordon w1');
        expect(out).toContain('Nothing to upgrade to');
    });
});

describe('a terminal on a node', () => {
    const press = async () => {
        document.querySelector<HTMLElement>('[data-key="ssh:cp2"]')?.click();
        await settle();
    };
    it('asks the app to run ssh, in a tab of its own each time', async () => {
        const ran: K8sDockside.ToolRunRequest[] = [];
        await render('upgrade', midway, { ran });
        const user = document.querySelector<HTMLInputElement>('[data-key="ssh-user"]');
        if (!user) throw new Error('no field');
        user.value = 'admin';
        user.dispatchEvent(new Event('input'));
        const clock = vi.spyOn(Date.prototype, 'toTimeString');
        clock.mockReturnValue('18:00:01 GMT');
        await press();
        clock.mockReturnValue('18:00:05 GMT');
        await press();
        clock.mockRestore();
        expect(ran.map((r) => [r.tool, r.args, r.label])).toEqual([['ssh', ['-t', 'admin@10.0.0.12'], 'cp2 18:00:01'], ['ssh', ['-t', 'admin@10.0.0.12'], 'cp2 18:00:05']]);
    });
    it('has a button only for the steps left to do on the node', async () => {
        await render('upgrade', midway);
        expect([...document.querySelectorAll('.step')].filter((s) => s.querySelector('[data-key^="ssh:"]')).map((s) => s.querySelector('.step-title')?.textContent)).toEqual(['Upgrade the kubelet']);
    });
    it.each(['missing', 'refused'] as const)('promises none when ssh is %s', async (ssh) => {
        const out = await render('upgrade', midway, { ssh });
        expect(out).not.toContain('Terminal on');
        expect(out).toContain('sudo systemctl restart kubelet');
    });
    const type = (name: string, value: string) => {
        const input = document.querySelector<HTMLInputElement>(`[data-key="${name}"]`);
        if (!input) throw new Error(`no ${name}`);
        input.value = value;
        input.dispatchEvent(new Event('input'));
        input.dispatchEvent(new Event('change'));
    };
    const pick = (label: string) => [...document.querySelectorAll('button')].find((b) => b.textContent === label)?.click();
    it('goes somewhere else for one node, keeps that, and can be reset', async () => {
        const kept: Record<string, unknown> = {};
        const ran: K8sDockside.ToolRunRequest[] = [];
        await render('upgrade', midway, { kept, ran });
        pick('Change');
        type('ssh-node', 'root@-bad');
        pick('Save');
        expect(document.querySelector('[data-key="ssh-node"]')).not.toBeNull();
        type('ssh-node', 'root@cp2.example.com:2200');
        pick('Save');
        await press();
        expect(ran[0]?.args).toEqual(['-t', '-p', '2200', 'root@cp2.example.com']);
        expect(await render('upgrade', midway, { kept })).toContain('root@cp2.example.com:2200only this node');
        pick('Reset');
        expect(text()).toContain('Connects to10.0.0.12');
        expect(kept.ssh).toMatchObject({ nodes: {} });
    });
    it('takes a port, a jump host and a key', async () => {
        const ran: K8sDockside.ToolRunRequest[] = [];
        await render('upgrade', midway, { ran });
        pick('Port, key, jump host');
        type('ssh-port', '2222');
        type('ssh-jump', 'me@bastion');
        pick('Choose…');
        await settle();
        expect(text()).toContain('cluster_key');
        await press();
        expect(ran[0]?.args).toEqual(['-t', '-p', '2222', '-J', 'me@bastion', '10.0.0.12']);
    });
    it('says why one did not open, and nothing when the user said no', async () => {
        await render('upgrade', midway, { runFails: 'the command was declined' });
        await press();
        expect(text()).not.toContain('did not open');
        await render('upgrade', midway, { runFails: 'no such context' });
        await press();
        expect(text()).toContain('The terminal did not open: no such context');
    });
});

describe('control plane', () => {
    it('shows what would be undone, and how to keep it', async () => {
        const out = await render('control-plane', midway);
        expect(out).toContain('The next upgrade would undo 5 flags');
        expect(out).toContain('kubeadm writes 127.0.0.1');
        expect(out).toContain('name: oidc-issuer-url');
    });
    it('claims nothing it cannot know', async () => {
        const out = await render('control-plane', lone);
        expect(out).toContain('is forbidden');
        expect(out).not.toContain('would undo nothing');
        expect(out).not.toContain('set by hand');
    });
});
