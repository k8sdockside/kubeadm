// A stand-in for the app's bridge, for `npm run preview`: a cluster from
// src/fixtures.ts, `openView` moves between the preview pages, and anything
// the app would open says so in a toast instead.

import { CLUSTERS, fakeBridge } from '../src/fixtures.js';

const { cluster, theme } = (window as unknown as { __preview: { cluster: keyof typeof CLUSTERS; theme: string } }).__preview;

function toast(text: string): void {
    const node = document.createElement('div');
    node.textContent = text;
    node.style.cssText = 'position:fixed;bottom:16px;right:16px;background:#111827;color:#fff;padding:8px 12px;border-radius:8px;font:12px system-ui;z-index:99';
    document.body.append(node);
    setTimeout(() => node.remove(), 2200);
}

(window as unknown as { k8sdockside: unknown }).k8sdockside = fakeBridge(CLUSTERS[cluster], { theme, kept: cluster === 'midway' ? { ssh: { user: 'admin', port: '2222', jump: 'me@bastion', by: 'address', nodes: { cp2: 'root@cp2.example.com' } } } : {}, say: toast, go: (view) => (location.href = `${view}.${cluster === 'lone' ? 'midway' : cluster}.${theme}.html`) });
