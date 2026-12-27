import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import { vscodeSrc } from '../lib/vscode-src.ts';

const page = join(vscodeSrc, 'src/vs/workbench/contrib/webview/browser/pre/index.html');

// The tools-only CI job has no VS Code checkout. Apply the patch to stdout to keep upstream untouched.
test.skipIf(!existsSync(vscodeSrc))('WebView2 keeps paste, while other clipboard shortcuts still reach the workbench', () => {
	const patch = join(import.meta.dir, '../../patches/src-webview-paste.patch');
	const result = Bun.spawnSync(['patch', '-s', '-o', '-', '-i', patch, page]);
	expect(result.exitCode).toBe(0);
	const html = result.stdout.toString().replaceAll('\r\n', '\n');
	const script = html.match(/<script async type="module">([\s\S]*?)<\/script>/)![1];
	expect(html).toContain(`'sha256-${createHash('sha256').update(script).digest('base64')}'`);

	// Run the host page's keydown handler and its predicates without a DOM or access to the real clipboard.
	const handler = script.slice(script.indexOf('const handleInnerKeydown ='), script.indexOf('const handleInnerKeyup ='));
	const predicates = script.slice(script.indexOf('function isCopyPasteOrCut('), script.indexOf('// #region Mouse activity forwarding'));
	const events: string[] = [];
	const keydown = runInNewContext(`${handler}\n${predicates}\nhandleInnerKeydown`, {
		onElectron: true, forwardKeyEvent: (name: string) => events.push(name),
	});
	const press = (keyCode: number, ctrlKey: boolean, shiftKey = false, altKey = false) => {
		events.length = 0;
		keydown({ keyCode, ctrlKey, shiftKey, altKey, preventDefault: () => events.push('preventDefault') });
		return events;
	};
	expect(press(86, true)).toEqual([]); // Ctrl+V
	expect(press(86, true, true)).toEqual([]); // Ctrl+Shift+V
	expect(press(45, false, true)).toEqual([]); // Shift+Insert
	const forwarded = ['preventDefault', 'did-keydown'];
	expect(press(67, true)).toEqual(forwarded); // Copy
	expect(press(88, true)).toEqual(forwarded); // Cut
	expect(press(88, true, true)).toEqual(forwarded); // Extensions
	expect(press(86, true, false, true)).toEqual(forwarded); // Ctrl+Alt+V
});

function retainedPaste(now: number, transformed = false) {
	const source = readFileSync(join(import.meta.dir, '../../../native/crates/app/src/webview/windows.rs'), 'utf8');
	const script = source.match(/const INSERT_VERIFIED_TEXT: &str = r#"([\s\S]*?)"#;/)![1];
	const ancestor = new EventTarget();
	const field = Object.assign(new EventTarget(), {
		parent: ancestor, tagName: 'TEXTAREA', value: 'abc', selectionStart: 1, selectionEnd: 2,
		isContentEditable: transformed, textContent: 'abcx', contains: () => true,
	});
	let edits = 0, captured = false;
	ancestor.addEventListener('input', event => { event.stopPropagation(); captured = true; }, true);
	field.addEventListener('input', () => { throw new Error('input must stop during capture'); });
	const doc = {
		activeElement: field, hasFocus: () => true,
		getSelection: () => ({ rangeCount: 1, getRangeAt: () => ({ startOffset: 1, endOffset: 2 }) }),
		createRange() {
			let start = 0, end = field.textContent.length;
			return {
				selectNodeContents() {}, setStart(_: unknown, offset: number) { start = offset; },
				setEnd(_: unknown, offset: number) { end = offset; }, toString: () => field.textContent.slice(start, end),
			};
		},
		execCommand(command: string, _ui: boolean, text: string) {
			expect(command).toBe('insertText');
			edits++;
			field.value = field.value.slice(0, field.selectionStart) + text + field.value.slice(field.selectionEnd);
			field.selectionStart = field.selectionEnd = 1 + text.length;
			if (transformed) field.textContent = 'abdx';
			// Simulate the capture path before delivering the event to the field.
			const event = new Event('input', { bubbles: true });
			field.parent.dispatchEvent(event);
			if (!captured) field.dispatchEvent(event);
			return true;
		},
	};
	const frame = { dataset: { rscodeDocumentGeneration: '7' }, contentDocument: doc };
	const paste = runInNewContext(script, {
		document: { getElementById: () => frame }, Date: { now: () => now },
		performance: { timeOrigin: 1000, now: () => now - 1000 },
	});
	const result = paste('x', 7, 1000, 6000);
	return { result, edits, value: field.value };
}

test('retained paste confirms the field edit even when input propagation stops', () => {
	expect(retainedPaste(1500)).toEqual({ result: true, edits: 1, value: 'axc' });
});

test('a stalled renderer cannot insert after the host deadline', () => {
	for (const now of [999, 6000, 7000]) {
		expect(retainedPaste(now)).toEqual({ result: false, edits: 0, value: 'abc' });
	}
});

test('existing text elsewhere does not confirm a transformed contenteditable edit', () => {
	expect(retainedPaste(1500, true).result).toBeNull();
});

test('retained paste confirms a same-text contenteditable replacement', () => {
	const pasted = contentEditablePaste('b', { shadow: false });
	expect(pasted).toEqual({ result: true, edits: 1, text: 'abc' });
});

test('retained paste reads a contenteditable selection inside an open shadow root', () => {
	const pasted = contentEditablePaste('x', { shadow: true });
	expect(pasted).toEqual({ result: true, edits: 1, text: 'axc' });
});

function contentEditablePaste(text: string, options: { shadow: boolean }) {
	const source = readFileSync(join(import.meta.dir, '../../../native/crates/app/src/webview/windows.rs'), 'utf8');
	const script = source.match(/const INSERT_VERIFIED_TEXT: &str = r#"([\s\S]*?)"#;/)![1];
	const host = {};
	let inside = { startOffset: 1, endOffset: 2, collapsed: false, commonAncestorContainer: null as unknown };
	const target = {
		tagName: 'DIV', isContentEditable: true, textContent: 'abc', parent: host,
		getRootNode() { return options.shadow ? shadow : doc; },
		contains(node: unknown) { return node === target; },
	};
	inside.commonAncestorContainer = target;
	const shadow = {
		getSelection: () => ({ rangeCount: 1, getRangeAt: () => inside }),
	};
	let edits = 0;
	const doc = {
		activeElement: options.shadow ? host : target,
		hasFocus: () => true,
		// The document selection is retargeted to the shadow host and must not be used.
		getSelection: () => options.shadow
			? { rangeCount: 1, getRangeAt: () => ({ commonAncestorContainer: host, startOffset: 0, endOffset: 0, collapsed: false }), getComposedRanges: () => [] }
			: { rangeCount: 1, getRangeAt: () => inside },
		createRange() {
			let start = 0, end = target.textContent.length;
			return {
				selectNodeContents() {},
				setStart(_: unknown, offset: number) { start = offset; },
				setEnd(_: unknown, offset: number) { end = offset; },
				toString: () => target.textContent.slice(start, end),
			};
		},
		execCommand(command: string, _ui: boolean, inserted: string) {
			expect(command).toBe('insertText');
			edits++;
			const next = target.textContent.slice(0, inside.startOffset) + inserted + target.textContent.slice(inside.endOffset);
			target.textContent = next;
			inside = { startOffset: inside.startOffset + inserted.length, endOffset: inside.startOffset + inserted.length, collapsed: true, commonAncestorContainer: target };
			return true;
		},
	};
	if (options.shadow) Object.assign(host, { shadowRoot: { activeElement: target } });
	const frame = { dataset: { rscodeDocumentGeneration: '7' }, contentDocument: doc };
	const paste = runInNewContext(script, {
		document: { getElementById: () => frame }, Date: { now: () => 1500 },
		performance: { timeOrigin: 1000, now: () => 500 },
	});
	return { result: paste(text, 7, 1000, 6000), edits, text: target.textContent };
}
