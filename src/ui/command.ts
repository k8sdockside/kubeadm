// A command to run somewhere else, with a button that copies it.

import { copyText, selectText } from './copy.js';
import { button, el } from './dom.js';

export function command(text: string, what: string): HTMLElement {
    const pre = el('pre', {}, text);
    const copy = button('Copy', () => void press(), { class: 'btn', 'aria-label': `Copy the commands: ${what}`, 'data-key': `copy:${what}` });
    const press = async () => {
        const ok = await copyText(text);
        // The clipboard may be closed to a sandboxed page: then the text is marked, one key away.
        if (!ok) selectText(pre);
        copy.textContent = ok ? 'Copied' : 'Marked';
        copy.title = ok ? '' : 'The clipboard is not available here. Press Ctrl+C, or Cmd+C on a Mac.';
        setTimeout(() => (copy.textContent = 'Copy'), 1800);
    };
    return el('div', { class: 'code' }, pre, copy);
}
