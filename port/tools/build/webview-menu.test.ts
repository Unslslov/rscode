import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { vscodeSrc } from '../lib/vscode-src.ts';

// Apply both host patches in build-exthost order without changing the VS Code checkout.
function patchedScript() {
	const dir = mkdtempSync(join(tmpdir(), 'webview-menu-'));
	try {
		const page = join(dir, 'index.html');
		copyFileSync(join(vscodeSrc, 'src/vs/workbench/contrib/webview/browser/pre/index.html'), page);
		for (const name of ['src-webview-paste.patch', 'src-webview-window-menu.patch']) {
			const patch = join(import.meta.dir, '../../patches', name);
			expect(Bun.spawnSync(['patch', '-s', '-i', patch, page]).exitCode).toBe(0);
		}
		const html = readFileSync(page, 'utf8').replaceAll('\r\n', '\n');
		const script = html.match(/<script async type="module">([\s\S]*?)<\/script>/)![1];
		expect(html).toContain(`'sha256-${createHash('sha256').update(script).digest('base64')}'`);
		return script;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

test.skipIf(!existsSync(vscodeSrc))('WebView2 sends the document generation of the frame that raised the menu', () => {
	const script = patchedScript();
	const listener = script.slice(script.indexOf("contentWindow.addEventListener('contextmenu'"), script.indexOf("contentWindow.addEventListener('dragenter'"));
	const listeners: (() => void)[] = [];
	const events: string[][] = [];
	const bind = runInNewContext(`(data) => { ${listener} }`, {
		contentWindow: { addEventListener: (_: string, handler: (e: unknown) => void) => listeners.push(() => handler({ preventDefault() {}, target: null })) },
		hostMessaging: { postMessage: (channel: string, data: { documentGeneration: string }) => events.push([channel, data.documentGeneration]) },
	});
	bind({ documentGeneration: '42' });
	bind({ documentGeneration: '43' });
	listeners[0]();
	listeners[1]();
	expect(events).toEqual([['did-context-menu', '42'], ['did-context-menu', '43']]);
});
