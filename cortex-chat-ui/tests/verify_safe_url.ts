/**
 * A7-M3 (retro review 2026-12-15): only http(s) URLs become clickable links. Behaviour of utils/safeUrl.ts, the
 * scheme list mirrors schema_guard.ALLOWED_LINK_URL_SCHEMES, and every page that renders node links uses the helper.
 * Run: `npm test`.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { isSafeHttpUrl, safeHttpUrl, validateGuestProfileUrl } from '../utils/safeUrl.ts';

let passed = 0;
const ok = (cond: unknown, msg: string) => { assert.ok(cond, msg); passed++; };
const eq = (a: unknown, b: unknown, msg: string) => { assert.deepEqual(a, b, msg); passed++; };
const read = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), 'utf8');

for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>1</script>', 'file:///etc/passwd',
                   'vbscript:x', '//evil.example/x', '/relative', '', '   ', 'ftp://h/x', null, undefined, 42, {}]) {
    eq(safeHttpUrl(bad), undefined, `not a link: ${JSON.stringify(bad)}`);
}
eq(safeHttpUrl('https://example.com/a?b=c'), 'https://example.com/a?b=c', 'https URL kept');
eq(safeHttpUrl(' http://example.com '), 'http://example.com', 'http URL kept (trimmed)');
ok(isSafeHttpUrl('https://x.org') && !isSafeHttpUrl('javascript:1'), 'isSafeHttpUrl agrees');

// The UI list and the ingestion list (schema_guard.py) are the same.
const py = readFileSync(new URL('../../src/mcp_server/schema_guard.py', import.meta.url), 'utf8');
const pyList = /ALLOWED_LINK_URL_SCHEMES\s*=\s*\(([^)]*)\)/.exec(py)![1].split(',').map(s => s.trim().replace(/['"]/g, '')).filter(Boolean);
eq(JSON.parse(read('config/url-schemes.json')).allowedSchemes, pyList, 'UI scheme list equals schema_guard.ALLOWED_LINK_URL_SCHEMES');

// Every renderer of node links goes through the helper.
ok(/safeHttpUrl\(selectedNode\.link\)/.test(read('components/GraphViewer.tsx')) && /safeHttpUrl\(selectedNode\.url\)/.test(read('components/GraphViewer.tsx'))
   && /links\.filter\(isSafeHttpUrl\)/.test(read('components/GraphViewer.tsx')), 'GraphViewer filters link, url and links');
ok(/isSafeHttpUrl\(node\?\.link\)/.test(read('components/BentoDetailPanel.tsx')) && /isSafeHttpUrl\(node\?\.url\)/.test(read('components/BentoDetailPanel.tsx'))
   && /isSafeHttpUrl\(l\)/.test(read('components/BentoDetailPanel.tsx')), 'BentoDetailPanel filters link, url and links');
ok(/isSafeHttpUrl\(url\)/.test(read('app/graph-view/[token]/page.tsx')), 'guest graph page uses the shared helper');

// S4-10: landing page guest career profile URL validation.
eq(validateGuestProfileUrl('/graph-view/abc-123.sig'), '/graph-view/abc-123.sig', 'accepts relative /graph-view/<token>');
eq(validateGuestProfileUrl('  /graph-view/abc-123.sig  '), '/graph-view/abc-123.sig', 'trims relative /graph-view/<token>');
eq(validateGuestProfileUrl('https://app.cortex-drive.com/graph-view/abc-123.sig'),
   'https://app.cortex-drive.com/graph-view/abc-123.sig', 'accepts canonical https://app.cortex-drive.com/graph-view/<token>');
for (const bad of [
    '',
    '   ',
    null,
    undefined,
    'javascript:alert(1)',
    'http://app.cortex-drive.com/graph-view/abc',
    'https://evil.example/graph-view/abc',
    '//evil.example/graph-view/abc',
    '/graph-view/',
    '/graph-view/../dashboard',
    '/dashboard',
    'https://app.cortex-drive.com/dashboard',
]) {
    eq(validateGuestProfileUrl(bad), undefined, `rejects invalid guest profile URL: ${JSON.stringify(bad)}`);
}

console.log(`verify_safe_url: ${passed} checks passed`);
