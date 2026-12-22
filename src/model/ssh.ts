// How to reach a node's own shell: over SSH, with the user's own client.
//
// Not the app's shell on a node, though that needs no key. It is a pod, held
// open through the API server and the kubelet, and the upgrade restarts both;
// and `kubectl drain` stops at a pod that nothing would start again.

import type { Machine } from './cluster.js';

export interface SshChoice {
    /** Empty leaves it to the user's SSH configuration; so do the two below. */
    user: string;
    port: string;
    /** `[user@]host[:port]`, or several with commas between. */
    jump: string;
    /** The node's address, or its name -- which an entry in ~/.ssh/config may be for. */
    by: 'address' | 'name';
    /** What to use instead for one node, by its name: `[user@]host[:port]`. */
    nodes: Record<string, string>;
}

export const DEFAULTS: SshChoice = { user: '', port: '', jump: '', by: 'address', nodes: {} };

export interface Destination {
    user: string;
    host: string;
    port: string;
}

// Nothing here may begin with a dash: ssh would read it as an option.
const USER = /^[A-Za-z0-9_][\w.-]*$/;
const HOST = /^[A-Za-z0-9][A-Za-z0-9.-]*$/;
const IPV6 = /^[0-9A-Fa-f]*:[0-9A-Fa-f:.]*:[0-9A-Fa-f:.]*$/;

export const validUser = (user: string) => user === '' || USER.test(user);
export const validPort = (port: string) => port === '' || (/^\d{1,5}$/.test(port) && Number(port) >= 1 && Number(port) <= 65535);
export const validJump = (jump: string) => jump === '' || jump.split(',').every((hop) => parseDestination(hop) !== null);

/** Reads `[user@]host[:port]`; an IPv6 address with a port is written `[fd00::1]:22`. */
export function parseDestination(text: string): Destination | null {
    const at = text.indexOf('@');
    const user = at < 0 ? '' : text.slice(0, at);
    const rest = text.slice(at + 1);
    if (at >= 0 && !USER.test(user)) return null;
    const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(rest);
    if (bracketed) {
        const [, host = '', port = ''] = bracketed;
        return IPV6.test(host) && validPort(port) ? { user, host, port } : null;
    }
    if (IPV6.test(rest)) return { user, host: rest, port: '' };
    const [host = '', port, more] = rest.split(':');
    if (more !== undefined || port === '') return null;
    return HOST.test(host) && validPort(port ?? '') ? { user, host, port: port ?? '' } : null;
}

/** Where a node's terminal goes: its own setting first, and the cluster's for what that leaves out. */
export function destination(m: Pick<Machine, 'name' | 'ip'>, choice: SshChoice): Destination | null {
    const own = choice.nodes[m.name];
    const to = parseDestination(own || (choice.by === 'name' ? m.name : m.ip || m.name));
    if (!to || !validUser(choice.user) || !validPort(choice.port)) return null;
    return { host: to.host, user: to.user || choice.user, port: to.port || choice.port };
}

export function written(d: Destination): string {
    const host = d.port && d.host.includes(':') ? `[${d.host}]` : d.host;
    return `${d.user ? `${d.user}@` : ''}${host}${d.port ? `:${d.port}` : ''}`;
}

/**
 * ssh's arguments, or null when there is nothing safe to connect to. The
 * manifest allows exactly these shapes. No `--` before the host: the app adds
 * the key file the user chose after it.
 */
export function sshArgs(m: Pick<Machine, 'name' | 'ip'>, choice: SshChoice): string[] | null {
    const to = destination(m, choice);
    if (!to || !validJump(choice.jump)) return null;
    return ['-t', ...(to.port ? ['-p', to.port] : []), ...(choice.jump ? ['-J', choice.jump] : []), to.user ? `${to.user}@${to.host}` : to.host];
}

/** What was kept, or as much of it as still makes sense. */
export function readChoice(kept: unknown): SshChoice {
    const k = (kept && typeof kept === 'object' ? kept : {}) as Partial<Record<keyof SshChoice, unknown>>;
    const take = (v: unknown, ok: (s: string) => boolean) => (typeof v === 'string' && ok(v) ? v : '');
    const nodes = Object.entries(k.nodes && typeof k.nodes === 'object' ? k.nodes : {}).filter((e): e is [string, string] => typeof e[1] === 'string' && parseDestination(e[1]) !== null);
    return { user: take(k.user, validUser), port: take(k.port, validPort), jump: take(k.jump, validJump), by: k.by === 'name' ? 'name' : 'address', nodes: Object.fromEntries(nodes) };
}
