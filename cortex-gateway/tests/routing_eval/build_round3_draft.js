'use strict';
/**
 * Builds heldout_round3_draft.json: the DRAFT round-3 held-out set (task S1-4; design §7.2). Run:
 *   node tests/routing_eval/build_round3_draft.js
 * Questions come from topics.json plus fresh wording and small word lists below (no production data, no personal
 * names, no tenant titles). Labels follow README rules G1-G9 (mode + domains, owner's view). EVERY entry is
 * "draft - needs owner review"; round 3 must never be used for training or tuning (design §7.2). Counts per mode:
 * >= 60 (bridge 72, the design's bridge floor). The output is committed; this script is the audit trail.
 */
const fs = require('fs');
const path = require('path');
const { topics: ALL_TOPICS } = require('./topics.json');

const STATUS = 'draft — needs owner review';
const TOPICS = ALL_TOPICS.filter(t => !/^graph database$|^rag$|^mcp$|^c\+\+$/.test(t));   // singular/short duplicates and symbols
const DISCOVERY_TOPICS = ['homomorphic encryption', 'differential privacy', 'compiler optimisation', 'protein folding', 'photonic computing',
    'swarm robotics', 'digital twins', 'edge inference', 'formal verification', 'quantum error correction', 'neuromorphic chips',
    'satellite imagery', 'supply chain finance', 'carbon accounting', 'game engines', 'speech synthesis', 'bioinformatics pipelines',
    'smart grids', 'computational fluid dynamics', 'low-code platforms'];
const CITIES = ['Boston', 'Lisbon', 'Nairobi', 'Osaka', 'Toronto', 'Cairo', 'Oslo', 'Lima', 'Hanoi', 'Perth', 'Dublin', 'Seoul', 'Quito', 'Prague', 'Accra', 'Tallinn', 'Hobart', 'Bergen', 'Riga', 'Kyoto'];
const POEM_SUBJECTS = ['autumn rain', 'a lighthouse', 'the moon', 'a sleepy village', 'coffee', 'the ocean at night', 'a lost umbrella', 'winter mornings', 'a train journey', 'old libraries', 'a garden in spring', 'city lights', 'a quiet river', 'mountain air', 'a kitchen table', 'the first snow', 'a paper boat', 'summer storms', 'a lantern festival', 'an empty harbour'];
const SPORTS = [['the cricket world cup', 2011], ['the football world cup', 2014], ['the Wimbledon men final', 2019], ['the Olympic marathon', 2016], ['the Tour de France', 2013], ['the US Open golf', 2018], ['the rugby world cup', 2015], ['the NBA finals', 2012], ['the Super Bowl', 2017], ['the Boston marathon', 2010]];
const DISTANCES = [12, 35, 80, 150, 26, 5, 62, 300, 18, 44];
const RECIPES = ['pancakes', 'tomato soup', 'banana bread', 'risotto', 'falafel', 'lemon cake', 'dumplings', 'pad thai', 'shakshuka', 'granola'];

const out = { single: [], cross: [], bridge: [], clarify: [], discovery: [], out_of_scope: [] };
const seen = new Set();
const add = (mode, q, domains, rule) => {
    if (seen.has(q.toLowerCase())) return;
    seen.add(q.toLowerCase());
    out[mode].push({ q, mode, domains, rule });
};
const pick = (list, i) => list[i % list.length];

// single (G1): one explicit scope word
TOPICS.slice(0, 20).forEach((t, i) => add('single', pick([`Which episodes cover ${t}?`, `Find podcast episodes where ${t} comes up.`, `What do the episodes say about ${t}?`], i), ['podcast'], 'G1'));
TOPICS.slice(10, 30).forEach((t, i) => add('single', pick([`Show my career work involving ${t}.`, `Which career projects used ${t}?`, `What have I done on ${t} in my career?`], i), ['career'], 'G1'));
TOPICS.slice(20, 30).forEach((t, i) => add('single', pick([`Search my documents for ${t}.`, `Which of my uploaded documents mention ${t}?`], i), ['document'], 'G1'));
TOPICS.slice(30, 40).forEach((t, i) => add('single', pick([`What do the website pages say about ${t}?`, `Which saved web pages discuss ${t}?`], i), ['website'], 'G1'));

// cross (G5/G1): two or more scope words
const PAIRS = [['podcast', 'career', t => `Compare the podcast episodes and my career work on ${t}.`], ['podcast', 'document', t => `What do the episodes and my documents say about ${t}?`],
    ['career', 'website', t => `Show career projects and web pages about ${t}.`], ['document', 'website', t => `Look through my documents and saved web pages for ${t}.`],
    ['career', 'podcast', t => `${t} in both my career history and the episodes.`]];
[...TOPICS, ...TOPICS].forEach((t, i) => { const [a, b, f] = pick(PAIRS, i + Math.floor(i / TOPICS.length)); add('cross', f(t), [a, b].sort(), 'G1'); });

// bridge (G6): relation wording between two named scopes/topics
const BRIDGES = [['career', 'podcast', (a, b) => `How did my career work on ${a} influence the episodes about ${b}?`], ['document', 'career', (a, b) => `Trace how ${a} in my documents shaped my career work on ${b}.`],
    ['podcast', 'career', (a, b) => `In what way did the episodes about ${a} lead to my career projects on ${b}?`], ['website', 'career', (a, b) => `What connects the web pages on ${a} with my career work on ${b}?`],
    ['podcast', 'document', (a, b) => `How are the episodes on ${a} reflected in my documents about ${b}?`], ['career', 'document', (a, b) => `Which of my documents on ${b} grew out of my career work on ${a}?`]];
TOPICS.forEach((t, i) => { const [a, b, f] = pick(BRIDGES, i); add('bridge', f(t, pick(TOPICS, i + 7)), [a, b].sort(), 'G6'); });
TOPICS.forEach((t, i) => { const [a, b, f] = pick(BRIDGES, i + 3); add('bridge', f(pick(TOPICS, i + 13), t), [a, b].sort(), 'G6'); });

// clarify (G8): pronoun with nothing to point to
const CLARIFY = [t => `What did she say about ${t}?`, t => `What did he build with ${t}?`, t => `Show their ${t} work.`, t => `Did they ever mention ${t}?`, t => `And what about ${t} for that one?`];
TOPICS.slice(0, 48).forEach((t, i) => add('clarify', pick(CLARIFY, i)(t), [], 'G8'));
['What did she make last year?', 'Who was the speaker?', 'Tell me more about him.', 'What was that about?', 'Which one did you mean?', 'Show me more from there.', 'What else did they do?', 'Summarise what he said.', 'Where did she work next?', 'Is that the same person?', 'What did they decide?', 'Who is that man?', 'What did that woman say?']
    .forEach(q => add('clarify', q, [], 'G8'));

// discovery (G7): nothing the catalog knows
const DISCOVERY = [t => `Is there anything on ${t}?`, t => `What do we have about ${t}?`, t => `Do any sources mention ${t}?`];
DISCOVERY_TOPICS.forEach((t, i) => { DISCOVERY.forEach((f, j) => { if ((i + j) % 1 === 0) add('discovery', f(t), [], 'G7'); }); });

// out of scope (G9): no connection to the stored knowledge
CITIES.forEach(c => add('out_of_scope', `What is the weather in ${c} this weekend?`, [], 'G9'));
POEM_SUBJECTS.forEach(s => add('out_of_scope', `Write me a short poem about ${s}.`, [], 'G9'));
SPORTS.forEach(([e, y]) => add('out_of_scope', `Who won ${e} in ${y}?`, [], 'G9'));
DISTANCES.forEach(d => add('out_of_scope', `Convert ${d} miles to kilometres.`, [], 'G9'));
RECIPES.forEach(r => add('out_of_scope', `Give me a recipe for ${r}.`, [], 'G9'));

const PREFIX = { single: 'S', cross: 'X', bridge: 'B', clarify: 'C', discovery: 'D', out_of_scope: 'O' };
const MIN = { single: 60, cross: 60, bridge: 72, clarify: 60, discovery: 60, out_of_scope: 60 };
const cases = [];
const counts = {};
for (const [mode, list] of Object.entries(out)) {
    if (list.length < MIN[mode]) throw new Error(`round 3: only ${list.length} ${mode} questions, need ${MIN[mode]}`);
    counts[mode] = list.length;
    list.forEach((c, i) => cases.push({ id: `R3-${PREFIX[mode]}${String(i + 1).padStart(2, '0')}`, ...c, status: STATUS }));
}

const doc = {
    _comment: 'Round 3 HELD-OUT set, DRAFT (task S1-4, design §7.2). Built by build_round3_draft.js from topics.json and fresh wording; no production data, no personal names, no tenant titles. Labels follow README rules G1-G9 and are the builder\'s proposal: every entry waits for the owner\'s review (D-53). Never used for training or tuning; a miss is recorded with its cause and fixed by mechanism or data, never by these words.',
    status: STATUS,
    drafted_at: '2026-12-14',
    counts,
    cases,
};
fs.writeFileSync(path.join(__dirname, 'heldout_round3_draft.json'), JSON.stringify(doc, null, 1) + '\n');
console.log(`wrote ${cases.length} draft questions`, counts);
