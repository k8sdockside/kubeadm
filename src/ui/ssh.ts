// The button that opens a terminal on a node, and how to connect: for the
// whole cluster in one row, and for one node where it differs.

import type { Machine } from '../model/cluster.js';
import { DEFAULTS, destination, parseDestination, readChoice, sshArgs, validJump, validPort, validUser, written, type SshChoice } from '../model/ssh.js';
import { button, el } from './dom.js';
import { icon, pill, segmented } from './parts.js';

let choice: SshChoice = { ...DEFAULTS };
let available = false;
let failed = '';
/** The key file in use, as the app has it; empty for ssh's own. */
let key = '';
let more = false;
/** The node whose own setting is being changed, and what is typed so far. */
let editing = '';
let draft = '';

function readStatus(s: K8sDockside.ToolStatus): void {
    available = s.tool.found;
    key = s.files.find((f) => f.id === 'key')?.path ?? '';
}

/** Finds out whether there is an ssh to run, and what was chosen for this cluster; then `draw`. */
export async function prepareSsh(draw: () => void): Promise<void> {
    await k8sdockside.ready();
    choice = readChoice(await k8sdockside.storage?.get('ssh').catch(() => null));
    more = !!(choice.port || choice.jump);
    // Refused in the web version, where a program would run on the server.
    await (k8sdockside.tools?.status('ssh') ?? Promise.reject(new Error('no tools'))).then(readStatus).catch(() => (available = false));
    more ||= !!key;
    draw();
}

const keep = () => void k8sdockside.storage?.set('ssh', choice).catch(() => undefined);

/** A field that keeps what is typed as soon as it makes sense, and says when it does not. */
function field(name: 'user' | 'port' | 'jump', ok: (v: string) => boolean, placeholder: string, label: string, problem: string, draw: () => void): HTMLElement {
    const input = el('input', { type: 'text', value: choice[name], placeholder, 'aria-label': label, 'data-key': `ssh-${name}`, spellcheck: 'false', autocapitalize: 'off', class: `ssh-${name}` });
    const wrong = el('span', { class: 'tone-warn' }, problem);
    wrong.hidden = true;
    input.addEventListener('input', () => {
        const value = input.value.trim();
        wrong.hidden = ok(value);
        if (!ok(value)) return;
        choice[name] = value;
        keep();
    });
    // The nodes below say where they connect to; on leaving the field, so typing is not disturbed.
    input.addEventListener('change', draw);
    return el('span', { class: 'ssh-field' }, input, wrong);
}

export function sshSettings(draw: () => void): HTMLElement | null {
    if (!available) return null;
    const by = segmented(
        [
            { value: 'address' as const, label: 'address' },
            { value: 'name' as const, label: 'name' },
        ],
        choice.by,
        (value) => {
            choice.by = value;
            keep();
            draw();
        },
        'Connect to a node by its address or its name',
    );
    const toggle = button(more ? 'Fewer options' : 'Port, key, jump host', () => ((more = !more), draw()), { class: 'btn', 'data-key': 'ssh-more', 'aria-expanded': String(more) });
    const first = el('div', { class: 'toolbar' }, icon('terminal'), el('span', {}, 'Terminals open over SSH as'), field('user', validUser, 'your SSH default', 'The user to connect as', 'That is not a user name.', draw), el('span', {}, 'to the node’s'), by, toggle);
    const file = (what: Promise<K8sDockside.ToolStatus> | undefined) =>
        void what?.then(readStatus).then(draw).catch((err: unknown) => {
            failed = `The key was not changed: ${err instanceof Error ? err.message : String(err)}`;
            draw();
        });
    const second = more
        ? el(
              'div',
              { class: 'toolbar' },
              el('span', {}, 'Port'),
              field('port', validPort, '22', 'The port', 'A port is 1 to 65535.', draw),
              el('span', {}, 'Jump host'),
              field('jump', validJump, 'user@bastion', 'A host to connect through', 'Write it as user@host or user@host:port.', draw),
              el('span', {}, 'Key'),
              key ? el('span', { class: 'mono', title: key }, key.split(/[\\/]/).at(-1) ?? key) : el('span', { class: 'faint' }, 'your SSH default'),
              button('Choose…', () => file(k8sdockside.tools?.chooseFile('ssh', 'key')), { class: 'btn', 'data-key': 'ssh-key' }),
              key ? button('Use the default', () => file(k8sdockside.tools?.forgetFile('ssh', 'key')), { class: 'btn' }) : null,
          )
        : null;
    return el(
        'div',
        {},
        first,
        second,
        el('p', { class: 'note section-note' }, 'Anything left empty comes from your own ~/.ssh/config. For the kubectl steps, File → New terminal opens one on your own machine, set to this cluster.'),
        failed ? el('p', { class: 'tone-warn' }, failed, ' ', button('Dismiss', () => ((failed = ''), draw()), { class: 'btn' })) : null,
    );
}

/** Where this node's terminal goes, and a way to send this one somewhere else. */
export function sshNode(m: Machine, draw: () => void): HTMLElement | null {
    if (!available) return null;
    const own = choice.nodes[m.name];
    if (editing === m.name) {
        const input = el('input', { type: 'text', value: draft, placeholder: 'user@host:port', 'aria-label': `Where to connect for ${m.name}`, 'data-key': 'ssh-node', spellcheck: 'false', autocapitalize: 'off', class: 'ssh-node' });
        const wrong = el('span', { class: 'tone-warn' }, 'Write it as host, user@host or user@host:port.');
        wrong.hidden = true;
        const save = () => {
            const value = input.value.trim();
            if (value && !parseDestination(value)) {
                wrong.hidden = false;
                return;
            }
            if (value) choice.nodes[m.name] = value;
            else delete choice.nodes[m.name];
            keep();
            editing = '';
            draw();
        };
        input.addEventListener('input', () => (draft = input.value));
        input.addEventListener('keydown', (e) => {
            if (e.key === 'Enter') save();
            if (e.key === 'Escape') cancel();
        });
        const cancel = () => ((editing = ''), draw());
        return el('div', { class: 'toolbar ssh-to' }, el('span', {}, `For ${m.name} only, connect to`), input, button('Save', save, { class: 'btn' }), button('Cancel', cancel, { class: 'btn' }), wrong);
    }
    const to = destination(m, choice);
    const change = () => {
        editing = m.name;
        draft = own ?? (to ? written(to) : '');
        draw();
        document.querySelector<HTMLInputElement>('[data-key="ssh-node"]')?.focus();
    };
    const reset = () => {
        delete choice.nodes[m.name];
        keep();
        draw();
    };
    return el(
        'div',
        { class: 'toolbar ssh-to' },
        el('span', { class: 'faint' }, 'Connects to'),
        el('span', { class: 'mono' }, to ? written(to) : 'nothing ssh can take'),
        own ? pill('only this node', 'info') : null,
        button('Change', change, { class: 'link-name', 'data-key': `ssh-change:${m.name}`, 'aria-label': `Change where ${m.name} connects to` }),
        own ? button('Reset', reset, { class: 'link-name', 'aria-label': `Connect to ${m.name} like the others` }) : null,
    );
}

/** Null where a terminal cannot be opened, so that no button promises one. */
export function sshButton(m: Machine, draw: () => void): HTMLElement | null {
    if (!available) return null;
    const node = button(`Terminal on ${m.name}`, () => void connect(m, draw), { class: 'btn with-icon', 'data-key': `ssh:${m.name}`, title: 'Opens a new SSH session in the dock' });
    node.prepend(icon('terminal'));
    return node;
}

async function connect(m: Machine, draw: () => void): Promise<void> {
    const args = sshArgs(m, choice);
    try {
        if (!args) throw new Error(`${m.name} has no address or name that ssh can take`);
        failed = '';
        // The app has one tab for each label, and starts it again when asked
        // twice. With the time in it every session has its own tab, and a
        // second press cannot end one that kubeadm is running in.
        const time = new Date().toTimeString().slice(0, 8);
        // `editable` is newer than the published SDK's types. An older app ignores it.
        const request: K8sDockside.ToolRunRequest & { editable: boolean } = { tool: 'ssh', args, label: `${m.name} ${time}`, title: `Open a terminal on ${m.name}`, editable: true };
        await k8sdockside.tools?.run(request);
    } catch (err) {
        const why = err instanceof Error ? err.message : String(err);
        if (/declined/.test(why)) return;
        failed = `The terminal did not open: ${why}`;
        draw();
    }
}
