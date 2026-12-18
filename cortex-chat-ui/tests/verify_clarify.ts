/**
 * Clarifying questions in the chat (routing v2, cross-domain design 2026-11-09 §4.5). Run: `npm test`.
 * - helpers: a person option sends that person; "Both" sends every listed person; malformed payloads are ignored;
 * - the dashboard shows options only under the latest answer, sends the original question with the choice, and
 *   shows the chosen label as the user's reply; the client forwards clarify_choice.
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { clarifyChoiceFor, readClarify } from '../utils/clarify.ts';

let passed = 0;
const ok = (c: unknown, m: string) => { assert.ok(c, m); passed++; };
const eq = (a: unknown, b: unknown, m: string) => { assert.deepEqual(a, b, m); passed++; };

const clarify = { question: 'Which David?', options: [
    { label: 'David Hughes', entity: { kind: 'person' as const, name: 'David Hughes' } },
    { label: 'David Soria Parra', entity: { kind: 'person' as const, name: 'David Soria Parra' } },
    { label: 'Both', entity: null },
] };
eq(clarifyChoiceFor(clarify.options[1], clarify), { kind: 'person', name: 'David Soria Parra' }, 'one person');
eq(clarifyChoiceFor(clarify.options[2], clarify), { kind: 'person', names: ['David Hughes', 'David Soria Parra'] }, 'Both → every person');
eq(readClarify(clarify), clarify, 'valid payload kept');
// picks from earlier questions travel back unchanged (person_name(s), person_node_id(s)); a same-name person is sent by node id
const carry = { question: 'Which Alex Kim?', kind: 'bridge_person', options: [
    { label: 'Alex Kim (…k1)', entity: { kind: 'person_node', node_id: 'k1', person_name: 'Samir Lee', person_names: ['Samir Lee'], person_node_ids: ['sl'] } },
    { label: 'Alex Kim (…k2)', entity: { kind: 'person_node', node_id: '' } }] } as const;
eq(clarifyChoiceFor(carry.options[0] as any, carry as any), { kind: 'person_node', node_id: 'k1', person_name: 'Samir Lee', person_names: ['Samir Lee'], person_node_ids: ['sl'] }, 'node pick plus carried picks');
eq(clarifyChoiceFor(carry.options[1] as any, carry as any), null, 'a node option without an id sends nothing');
eq(readClarify({ question: 'x', options: [] }), null, 'no options → ignored');
eq(readClarify(undefined), null, 'missing → ignored');

// Bridge questions: "Which item should the connection start from?" — an item sends its node id, nothing else.
const items = { question: 'Which item should the connection start from?', kind: 'bridge_source', options: [
    { label: 'Platform Talk', entity: { kind: 'source' as const, name: 'Platform Talk', node_id: 'tl1' } },
    { label: 'Ignite', entity: { kind: 'source' as const, name: 'Ignite', node_id: 'tl2' } },
] };
eq(clarifyChoiceFor(items.options[1], items), { kind: 'source', node_id: 'tl2' }, 'one item by id');
eq(readClarify(items), items, 'item payload kept');
eq(clarifyChoiceFor({ label: 'x', entity: { kind: 'source', name: 'x', node_id: '' } }, items), null, 'an item without an id sends nothing');
// A kind word with several meanings (bridge design §13.3 step e): the picked kind goes back as a domain.
const kinds = { question: 'Which kind of "article" should the connection start from?', kind: 'bridge_kind', options: [
    { label: 'Career', entity: { kind: 'source_kind' as const, domain: 'career' } },
    { label: 'Websites', entity: { kind: 'source_kind' as const, domain: 'website' } },
] };
eq(clarifyChoiceFor(kinds.options[1], kinds), { kind: 'source_kind', domain: 'website' }, 'one kind by domain');
eq(clarifyChoiceFor({ label: 'x', entity: { kind: 'source_kind', domain: '' } }, kinds), null, 'a kind without a domain sends nothing');
ok(readClarify(kinds) !== null, 'a kind question is a valid clarify payload');

const page = readFileSync(new URL('../app/dashboard/page.tsx', import.meta.url), 'utf8');
ok(/msg\.clarify && i === messages\.length - 1 && !isProcessing/.test(page), 'options only under the latest answer, not while busy');
ok(/executeQuery\(question, \[\.\.\.messages\], false, conversationId, choice, option\.label\)/.test(page), 'original question + choice; label shown');
ok(/clarifyFor: userMsg/.test(page), 'the question a clarification is about is kept with it');
ok(/name: e\.label \|\| bridgeDomainName\(/.test(page), 'bridge progress shows the source item\'s name');
const client = readFileSync(new URL('../lib/mcp-client.ts', import.meta.url), 'utf8');
ok(/clarify_choice: clarifyChoice/.test(client), 'client forwards clarify_choice');

console.log(`verify_clarify: ${passed} checks passed`);
