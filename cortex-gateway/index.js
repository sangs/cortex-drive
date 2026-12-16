const express = require('express');
const fs = require('fs');
const path = require('path');
const { createProxyMiddleware } = require('http-proxy-middleware');
const { classifyDomain, initClassifier, getBridgeContext, classifyNamedPerson, buildRoutingLookups } = require('./utils/intent_classifier');
const { getCloudRunToken } = require('./utils/cloud_run_token');   // AP-18 (shared with scripts)
const { toolsOfferedFor, offeredToolNames, refusedToolMessage } = require('./utils/tool_policy.js');
const { fetchWithColdStartRetry } = require('./utils/upstream_fetch.js');

const { DOCUMENT_SEARCH_TOOL, buildDocumentEvidenceContent, documentEvidenceUrls, documentResultHasEvidence, countsAsEvidenceOnTurn } = require('./utils/document_evidence');

// Inclusion-based domain manifests (AP-3: single source of truth in config/domain_manifests.json).
const _domainManifestsRaw = JSON.parse(fs.readFileSync(path.join(__dirname, 'config', 'domain_manifests.json'), 'utf-8'));
// Domain ids and aliases (domain-id-aliases-design-2026-11-16.md): the mirror is keyed by domain id ("professional");
// the gateway routes with each domain's external signal ("career"). No hand-written id↔alias tables.
const { canonicalDomain, externalSignal, contentDomainIds } = require('./utils/domain_ids');
const { logEvent, LOG_EVENTS } = require('./utils/log_event');   // structured events (config/log_events.json)
const { sendSafeError, GraphUnavailableError, isFatalToolError, isGraphUnavailableResult } = require('./utils/user_errors');   // S2-90
const { handleClerkSessionEvent } = require('./utils/clerk_session_events');   // S2-92 sign-in/sign-out audit
const { createInviteDelivery, deliveryFields } = require('./utils/invite_delivery');   // S2-93 checked invite emails
const careerChronology = require('./utils/career_chronology');   // S2-94 career map newest first, by employer
const { withUsage, OPENAI_FEATURES, usageContextMiddleware } = require('./utils/openai_usage');   // FinOps S2-83
const finops = require('./utils/finops');   // owner-only cost summary (FinOps S2-83 release 4)
const { createOpenAIPause, CONFIG: PAUSE_CONFIG } = require('./utils/openai_pause');   // owner's manual pause of OpenAI spend (release 5)
// Node types per routing domain, keyed by the gateway's signal (document reached only with ENABLE_DOCUMENT_DOMAIN).
const DOMAIN_ALLOWED_TYPES = Object.fromEntries(contentDomainIds()
    .map(id => [externalSignal(id), new Set(_domainManifestsRaw[id].node_types)]));

// A confident single-domain classification → the search_enterprise_graph domain_intent that enforces it at the Cypher
// level (AP-25): canonicalDomain(domainSignal). cross_domain is not a domain, so it maps to nothing.

// Invariant 11 wording for a turn where data tools ran but none returned anything (AP-25).
const NO_DATA_FOUND_ANSWER = (question) => `No data found in Cortex-Drive for "${String(question).trim()}".`;

// Tools that return large graph payloads — LLM only needs a compact summary.
// Full graph data is already accumulated in accumulatedGraph before truncation.
const GRAPH_HEAVY_TOOLS = new Set(['search_enterprise_graph', 'get_cluster_context', 'connect_knowledge_on_demand']);

// Relationship types included in the composition subtree BFS snapshot.
// Stored in share_grants.composition_rels for audit.
// Generated from ontology/registry.yaml (COMPOSITION_RELATIONSHIPS) by scripts/generate_ontology.py (M1, 2026-12-02);
// was a hand-kept 5-entry copy of the 8-entry list. Audit value only: nothing reads share_grants.composition_rels.
const COMPOSITION_RELS = require('./config/relationship_sets.json').COMPOSITION_RELATIONSHIPS;
// Max chars sent to LLM for knowledge/text tools (chunks, resume narratives).
const MAX_KNOWLEDGE_CONTENT_CHARS = 8000;

function buildLlmToolContent(toolName, toolContent, toolArgs = {}) {
    if (toolName === DOCUMENT_SEARCH_TOOL) return buildDocumentEvidenceContent(toolContent);
    if (GRAPH_HEAVY_TOOLS.has(toolName)) {
        try {
            const parsed = JSON.parse(toolContent);
            const nodes = parsed.nodes || [];
            // Deduplicate by name+type: prefer nodes with descriptions over SYSTEM-tenant duplicates.
            const seenKeys = new Map();
            nodes.forEach(n => {
                const key = `${n.name}::${n.type}`;
                if (!seenKeys.has(key) || (!seenKeys.get(key).description && n.description)) seenKeys.set(key, n);
            });
            const uniqueNodes = Array.from(seenKeys.values());
            // Sort by temporal_boost DESC (Cypher-computed field; preserves the ordering already
            // established by the query — re-sorting by isPresent/endYear scrambles it).
            uniqueNodes.sort((a, b) => (b.temporal_boost || 0) - (a.temporal_boost || 0));

            // search_enterprise_graph never sets temporal_boost (that field only exists on
            // get_cluster_context/the semantic-fallback path), so the sort above is a no-op here
            // — which query result of a 100+ node keyword match happens to end up in the top 20
            // truncation below is then arbitrary Cypher/Map order, not relevance. Re-sort by
            // actual relevance to the search keyword before truncating, so content-bearing,
            // keyword-matching nodes (e.g. the one episode transcript that actually discusses
            // the topic) survive instead of getting silently cut. Found live 2026-08-27: real
            // grounded content existed in the tool result but never reached the LLM because of
            // this gap — see documents/architecture/search-enterprise-graph-relevance-ranking-fix-2026-08-27.md.
            if (toolName === 'search_enterprise_graph') {
                const searchKeyword = (toolArgs.keyword || '').toLowerCase();
                const relevanceScore = (n) => {
                    const name = (n.name || '').toLowerCase();
                    const hasContent = (n.description && n.description.length > 5) || (n.text && n.text.length > 5);
                    const nameMatch = searchKeyword && name.includes(searchKeyword);
                    return (nameMatch ? 2 : 0) + (hasContent ? 1 : 0);
                };
                uniqueNodes.sort((a, b) => relevanceScore(b) - relevanceScore(a));
            }
            const extra = uniqueNodes.length > 20 ? ` … and ${uniqueNodes.length - 20} more` : '';
            const vl = parsed.virtual_links ? ` ${parsed.virtual_links.length} virtual bridge(s).` : '';
            const bs = parsed.bridge_summary ? ` ${parsed.bridge_summary}` : '';

            // For search_enterprise_graph: emit explicit numbered rank list so LLM cannot reorganize.
            if (toolName === 'search_enterprise_graph') {
                const rankedList = uniqueNodes.slice(0, 20).map((n, i) => {
                    const linkStr = Array.isArray(n.links) && n.links.length > 0
                        ? ` [Links: ${n.links.slice(0, 2).map((url, idx) => {
                            const title = Array.isArray(n.link_titles) && n.link_titles[idx] ? n.link_titles[idx] : null;
                            return title ? `${title} (${url})` : url;
                          }).join(', ')}]`
                        : (n.url ? ` [Link: ${n.url}]` : '');
                    const statusStr = n.isPresent ? ' [PRESENT — CURRENT WORK]' : (n.displayDate ? ` [${n.displayDate}]` : '');
                    const desc = n.description && n.description.length > 5 ? `: ${n.description.slice(0, 150)}` : '';
                    return `#${i + 1}${statusStr} ${n.name} (${n.type})${desc}${linkStr}`;
                }).join('\n');
                return `RANKED RESULT — CHAT MUST FOLLOW THIS ORDER EXACTLY (item #1 is always first in your response):\n${rankedList}${extra}\n${vl}${bs}Full graph data accumulated for visualization.`;
            }

            const nodeList = uniqueNodes.slice(0, 20).map(n => `${n.name} (${n.type})`).join('; ');
            const snapNodes = uniqueNodes.filter(n => n.description && n.description.length > 5).slice(0, 8);
            const snapText = snapNodes.length > 0
                ? '\nNode context: ' + snapNodes.map(n => {
                    const linkStr = Array.isArray(n.links) && n.links.length > 0
                        ? ` [Links: ${n.links.slice(0, 2).map((url, i) => {
                            const title = Array.isArray(n.link_titles) && n.link_titles[i] ? n.link_titles[i] : null;
                            return title ? `${title} (${url})` : url;
                          }).join(', ')}]`
                        : (n.url ? ` [Link: ${n.url}]` : '');
                    const roleStr = n.role ? ` — ${n.role}` : '';
                    const statusStr = n.isPresent ? ' [Currently Active]' : (n.displayDate && n.displayDate !== 'Active' ? ` [${n.displayDate}]` : '');
                    return `${n.name}${roleStr}${statusStr}: ${n.description.slice(0, 100)}${linkStr}`;
                }).join(' | ')
                : '';
            return `Graph tool returned ${nodes.length} node(s): ${nodeList}${extra}.${vl}${bs}${snapText} Full graph data accumulated for visualization.`;
        } catch (e) {
            return toolContent.slice(0, 500) + (toolContent.length > 500 ? ' [truncated]' : '');
        }
    }
    if (toolContent.length > MAX_KNOWLEDGE_CONTENT_CHARS) {
        return toolContent.slice(0, MAX_KNOWLEDGE_CONTENT_CHARS) + `\n[Truncated — ${toolContent.length} chars total]`;
    }
    return toolContent;
}

/**
 * Build the set of URLs that appeared in tool results for this turn.
 * Used by auditResponseUrls to strip hallucinated links before sending to the UI.
 */
function extractToolUrls(parsed) {
    const urls = new Set();
    if (!parsed || typeof parsed !== 'object') return urls;
    if (isToolErrorResult(parsed)) return urls;   // RB-1: an error may echo the tool arguments (URLs the model invented)
    const nodes = parsed.nodes || [];
    nodes.forEach(n => {
        if (n.url) urls.add(n.url);
        if (n.link) urls.add(n.link);
        if (Array.isArray(n.links)) n.links.forEach(u => u && urls.add(u));
    });
    const refUrls = parsed.ref_urls || parsed.reference_links || [];
    if (Array.isArray(refUrls)) refUrls.forEach(u => u && urls.add(u));
    // Phase B M5: document evidence blocks — the server-built cite_url and the document uri.
    documentEvidenceUrls(parsed).forEach(u => urls.add(u));
    // RB-1: any other URL anywhere in the result (podcast episode_link, chunk tools, properties.url, nested arrays).
    extractUrlsDeep(parsed).forEach(u => urls.add(u));
    return urls;
}

/**
 * Strip any URLs in the LLM response that were not present in tool results.
 * - Markdown links [text](url): removes the link wrapper, keeps the display text.
 * - Bare URLs: replaces with [source not in graph].
 * This is the gateway-side grounding enforcement layer — deterministic, cannot be
 * overridden by prompt injection.
 */
// Implementation: utils/response_url_audit.js (RB-1: an empty seen-set strips every URL).
const { auditResponseUrls, extractUrlsDeep } = require('./utils/response_url_audit');

/**
 * Structured-citation groundedness backstop (2026-09-08, Phase 2 of
 * node-metadata-embedding-hybrid-retrieval-2026-09-04.md §5) — strips any citation line whose
 * cited node_name was not actually returned by a tool call this turn. Same deterministic,
 * cannot-be-overridden-by-prompt-injection pattern as auditResponseUrls() above — plain set
 * membership against accumulatedGraph.nodes, never fuzzy/approximate matching. Built as the
 * groundedness backstop for connect_knowledge_on_demand's semantic-widening (Part B.1, same
 * phase) — widened recall raises the cost of an ungrounded citation slipping through, this is
 * the deterministic check that catches it regardless of how a node entered the candidate pool.
 *
 * Parses the `<citations>` block buildCitationWriterCall() generates for cross_domain responses
 * (gateway_citation_writer.md): one `[n] claim → node_name` line per claim. A line whose
 * node_name doesn't match any accumulatedGraph node's name is dropped and logged; the response
 * prose itself is untouched — this strips the citation footnote, not the sentence it supports
 * (matching auditResponseUrls()'s scope: it strips the offending link, not the surrounding text).
 * No-op (returns content unchanged) when there's no <citations> block at all — most responses
 * (Q1/Q2, or a cross_domain response with no tool-sourced claims) won't have one.
 */
function auditResponseCitations(content, nodeNames) {
    if (!content) return content;
    const blockMatch = content.match(/<citations>([\s\S]*?)<\/citations>/i);
    if (!blockMatch) return content;

    const lines = blockMatch[1].split('\n');
    const keptLines = [];
    for (const line of lines) {
        const citeMatch = line.match(/^\s*\[\d+\]\s*.+?→\s*(.+?)\s*$/);
        if (!citeMatch) {
            if (line.trim()) keptLines.push(line); // non-citation-shaped line (e.g. blank) — leave as-is
            continue;
        }
        const citedName = citeMatch[1].trim();
        if (nodeNames.has(citedName)) {
            keptLines.push(line);
        } else {
            console.warn(`[GROUNDING] Stripping citation to node not in tool results this turn: "${citedName}"`);
        }
    }

    const newBlock = keptLines.length > 0 ? `<citations>\n${keptLines.join('\n')}\n</citations>` : '';
    return content.replace(/<citations>[\s\S]*?<\/citations>/i, newBlock);
}

// Types that receive writer prose (focused single-item narrative exists).
// Startup is included because Cortex-Drive resolves to type 'Startup' (Startup:Project → 'Startup').
function isWriterEligible(n) {
    if (['Project', 'Startup', 'ThoughtLeadership', 'Publication'].includes(n.type)) return true;
    return false;
}

/**
 * Strips STAR-framework and preparatory-note markup from narrative text so the
 * Q2 response reads as seamless professional experience (per system prompt PRIVACY rule).
 */
function sanitizeNarrative(text) {
    if (!text) return '';
    return text
        .replace(/^(Situation|Task|Action|Result|Preparatory Note|STAR Framework)[:\s]*/gim, '')
        .replace(/\n---\n/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

/**
 * Option B — career map with no writer calls (node descriptions only). Fallback when Option A's writer calls fail.
 * Order, sections and employer nesting come from utils/career_chronology.js (S2-94): newest first, each employer's
 * work listed under it and in its own section. Until 2026-11-19 this kept the order Neo4j returned.
 */
function buildCareerMapResponse(rankedNodes) {
    const model = careerChronology.buildCareerModel(rankedNodes || []);
    return careerChronology.hasCareerContent(model) ? careerChronology.renderCareerMap(model) : null;
}

/**
 * Option A — focused single-task GPT-4o writer call for one Q2 career item.
 * The writer sees only the node's name, timeline, and sanitized narrative — no
 * career map structure, so the organizational prior cannot corrupt the output.
 * Returns synthesized prose (3–4 sentences) or null on failure.
 */
async function buildQ2WriterCall(node, openaiClient) {
    const narrative = sanitizeNarrative(node.text) || (node.description && node.description.length > 20 ? node.description : '');
    if (!narrative) return null;

    const timelineStr = node.displayDate ||
        (node.startYear && node.endYear ? `${node.startYear}–${node.endYear}` :
         node.startYear || node.endYear || '');

    const response = await withUsage(OPENAI_FEATURES.WRITER, openaiClient.chat.completions.create({
        model: "gpt-4o",
        messages: [
            {
                role: "system",
                content: gatewayQ2WriterPrompt
            },
            {
                role: "user",
                content: `Work item: ${node.name}\nType: ${node.type}\nTimeline: ${timelineStr}\n\nNarrative:\n${narrative.slice(0, 1500)}`
            }
        ],
        max_tokens: 200,
        temperature: ANSWER_TEMPERATURE
    }));
    return response.choices[0].message.content?.trim() || null;
}

/**
 * Fetches the combined (authored + inferred) narrative from the bento server for a given node.
 * Returns the narrative string, or '' if the bento server is unavailable.
 * Used to enrich top-2 Q2 nodes before writer calls.
 *
 * Prefers `combined_narrative` (2026-08-06 — authored PreparatoryNote content plus inferred
 * structural context, inline-labeled "Authored:"/"Inferred from graph:"; see
 * documents/architecture/node-context-inference-2026-08-03.md §5 addendum), falling back to the
 * older authored-only `narratives` field or `properties.text` for older cached responses or
 * nodes get_node_details excludes from combined_narrative (Category nodes).
 */
async function fetchNodeNarratives(node, tenantId, userId, guestShareAnchor = '') {
    const bentoBase = process.env.BENTO_SERVER_URL || 'http://localhost:8000';
    try {
        const bentoOidcToken = await getCloudRunToken(bentoBase);
        const res = await fetch(`${bentoBase}/get_node_details`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-tenant-id': tenantId,
                'x-user-id': userId || '',
                ...(guestShareAnchor ? { 'x-guest-share-anchor': guestShareAnchor } : {}),
                ...(bentoOidcToken ? { Authorization: bentoOidcToken } : {}),
            },
            body: JSON.stringify({ node_name: node.name }),
            signal: AbortSignal.timeout(8000)
        });
        if (!res.ok) return '';
        const raw = await res.json();
        // get_node_details returns [record] (list); unwrap to the first element.
        const record = Array.isArray(raw) ? raw[0] : raw;
        if (!record || record.error) return '';
        const joined = record.combined_narrative
            || (Array.isArray(record.narratives) && record.narratives.length > 0
                ? record.narratives.join('\n---\n')
                : (record.properties?.text || ''));
        return sanitizeNarrative(joined);
    } catch (e) {
        console.warn(`[Q2] fetchNodeNarratives failed for "${node.name}":`, e.message);
        return '';
    }
}

// Load externalized prompts into memory on startup
const promptsDir = path.join(__dirname, '..', 'prompts');
const gatewaySystemPrompt = fs.readFileSync(path.join(promptsDir, 'gateway_system_assistant.md'), 'utf-8');
const gatewaySecurityPrompt = fs.readFileSync(path.join(promptsDir, 'gateway_security_guest.md'), 'utf-8');
const gatewayRerankerPrompt = fs.readFileSync(path.join(promptsDir, 'gateway_search_reranker.md'), 'utf-8');
// Sampling temperature for the chat tool loop and the Q2 writer (2026-10-29). 0 = take the most likely
// wording: the default (1.0) let the model coin terms that appear in no tool result ("stable cortical
// memory" for "stable, traceable source of truth"). Grounding is checked for facts and URLs, not wording.
const ANSWER_TEMPERATURE = 0;
const gatewayQ2WriterPrompt = fs.readFileSync(path.join(promptsDir, 'gateway_q2_writer.md'), 'utf-8').trim();
const gatewayDomainInstructionPrompt = fs.readFileSync(path.join(promptsDir, 'gateway_domain_instruction.md'), 'utf-8');
// Phase B M5: appended only on `document` turns (reachable only with ENABLE_DOCUMENT_DOMAIN), so every
// other turn's prompt is unchanged.
const gatewayDocumentInstructionPrompt = fs.readFileSync(path.join(promptsDir, 'gateway_domain_instruction_document.md'), 'utf-8');
const gatewayCrossDomainBridgePrompt = fs.readFileSync(path.join(promptsDir, 'gateway_cross_domain_bridge.md'), 'utf-8').trim();
const gatewayCrossDomainTier7Prompt = fs.readFileSync(path.join(promptsDir, 'gateway_cross_domain_tier7.md'), 'utf-8').trim();
const gatewayBridgeCompletionNudgePrompt = fs.readFileSync(path.join(promptsDir, 'gateway_bridge_completion_nudge.md'), 'utf-8').trim();
const gatewayBridgeSourceCandidatesPrompt = fs.readFileSync(path.join(promptsDir, 'gateway_bridge_source_candidates.md'), 'utf-8').trim();
const gatewayCitationWriterPrompt = fs.readFileSync(path.join(promptsDir, 'gateway_citation_writer.md'), 'utf-8').trim();
const { createClerkClient, verifyToken } = require('@clerk/backend');
const { Webhook: SvixWebhook } = require('svix');
const cors = require('cors');
const OpenAI = require('openai');
require('dotenv').config();

// /query answer cache: key, versions, read/write/flush live in utils/query_cache.js (answer-cache freshness design
// 2026-12-04, D-32). Keys: qcache:{tenantId}:{sha256(tenant:user:versions:question)}; the tenant stays in clear text so an
// admin flush can SCAN just its own tenant's entries. Only standalone questions are cached (option B).
const { createQueryCache, isCacheEligible, isCacheableResponse, shortCacheKey,
        QUERY_CACHE_TTL_SECONDS, QUERY_CACHE_MAX_ENTRY_BYTES, LOG_QUERY_CACHE } = require('./utils/query_cache');
const { invalidateUserAccess, permCacheKey, permVersionKey } = require('./utils/access_invalidation');
const { affectedByAudience, invalidateAffected } = require('./utils/audience_members');   // N5: group members' caches too
const { privacyAudience } = require('./utils/privacy_audience');
const PRIVACY_EVERYONE_VISIBLE_ERROR = 'Public and built-in nodes are visible to everyone by design, so their privacy cannot be changed.';

/**
 * True when an MCP tool reported a failure in-band. Most MCP tools catch their own exceptions
 * and return {"error": "..."} as a normal result rather than raising, so callMcpTool() resolves
 * successfully and its catch block never runs. Found live 2026-09-29: an OpenAI 429 inside
 * connect_knowledge_on_demand came back this way, the LLM wrote "No strong cross-domain bridge
 * was found", and that answer was cached for 24h. Both forms (thrown and in-band) must count.
 */
function isToolErrorResult(parsed) {
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        && typeof parsed.error === 'string';
}

/**
 * Returns the domain_intent to enforce on a search_enterprise_graph call, or null to leave the
 * LLM's choice alone (AP-25). Only a confident single-domain classification with no bridge
 * context, and only when the LLM passed "all" or nothing.
 */
function enforcedSearchIntent(toolName, toolArgs, { domainSignal, domainConfident, bridgeContext }) {
    if (toolName !== 'search_enterprise_graph' || !domainConfident || bridgeContext) return null;
    const intent = canonicalDomain(domainSignal);
    if (!intent) return null;
    return (!toolArgs.domain_intent || toolArgs.domain_intent === 'all') ? intent : null;
}

/** True when a parsed tool payload carries any text data (numbers/booleans alone are metadata, e.g. counts). */
function hasTextualData(value) {
    if (value === null || value === undefined) return false;
    if (Array.isArray(value)) return value.some(hasTextualData);
    if (typeof value === 'object') return Object.values(value).some(hasTextualData);
    if (typeof value === 'string') return value.trim().length > 0;
    return false;
}

/**
 * Grounding evidence check for one tool result, judged on the content actually sent to the LLM
 * (i.e. after the per-call domain guard). Graph-heavy tools count only if nodes survived the
 * guard or virtual bridges exist; other tools count if the result is non-error and non-empty.
 * Deliberately generous for text tools: a false "has evidence" just leaves the LLM's answer in
 * place (today's behaviour), while a false "no evidence" would wrongly blank a real answer. AP-25.
 */
function toolResultHasEvidence(toolName, toolContent) {
    let parsed;
    try {
        parsed = JSON.parse(toolContent);
    } catch {
        const text = String(toolContent || '').trim();
        return text.length > 0 && !/^error\b/i.test(text);
    }
    if (isToolErrorResult(parsed)) return false;
    // Phase B M5 (AP-25): document search counts only when at least one evidence block came back.
    if (toolName === DOCUMENT_SEARCH_TOOL) return documentResultHasEvidence(parsed);
    if (GRAPH_HEAVY_TOOLS.has(toolName) && parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return (Array.isArray(parsed.nodes) && parsed.nodes.length > 0)
            || (Array.isArray(parsed.virtual_links) && parsed.virtual_links.length > 0);
    }
    return hasTextualData(parsed);
}

// Log prefix for all permission cache operations (Redis hit/miss/error)
const LOG_PERM_CACHE = '[PERM-CACHE]';

// Redis client for permission resolution cache (Phase 2 + Phase 4)
const Redis = require('ioredis');
const redis = new Redis(process.env.REDIS_URL || 'redis://localhost:6379', {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    enableOfflineQueue: false,
});
redis.on('error', (err) => console.warn('[REDIS] connection error (non-fatal):', err.message));
// Connect eagerly. With lazyConnect + enableOfflineQueue:false, the first command after startup
// otherwise fails with "Stream isn't writeable" — every cold instance's first cache/permission
// lookup was a guaranteed miss. Non-fatal: ioredis keeps retrying in the background.
redis.connect().catch(err => console.warn('[REDIS] initial connect failed (non-fatal):', err.message));

// Optional dedicated Redis for the /query response cache. When QUERY_CACHE_REDIS_URL is set, cached
// answers live in their own database, which can safely have eviction enabled (losing a cached
// answer only costs a recompute) without any risk of evicting perm:* or guest_link:* keys — a
// missing guest_link key reads as "link revoked". Unset → falls back to the shared REDIS_URL client.
const queryCacheRedis = process.env.QUERY_CACHE_REDIS_URL
    ? new Redis(process.env.QUERY_CACHE_REDIS_URL, { lazyConnect: true, maxRetriesPerRequest: 1, enableOfflineQueue: false })
    : redis;
if (queryCacheRedis !== redis) {
    queryCacheRedis.on('error', (err) => console.warn('[REDIS] query-cache connection error (non-fatal):', err.message));
    queryCacheRedis.connect().catch(err => console.warn('[REDIS] query-cache initial connect failed (non-fatal):', err.message));
}
console.log(`${LOG_QUERY_CACHE} store: ${queryCacheRedis === redis ? 'shared REDIS_URL' : 'dedicated QUERY_CACHE_REDIS_URL'}, TTL ${QUERY_CACHE_TTL_SECONDS}s, max entry ${QUERY_CACHE_MAX_ENTRY_BYTES} bytes`);

// The cache entries may live in a dedicated Redis; the version counters always live in the shared one (they are
// written next to perm:* and entcat_version:* by the share, transfer and ingestion paths).
const queryCache = createQueryCache({ store: queryCacheRedis, versionStore: redis });

// Ensure fetch is available globally (for orchestration)
if (!global.fetch) {
    global.fetch = require('node-fetch');
}

// --- Permify + Cloud SQL clients ---
const permify = require('./utils/authz_engine');   // the one authorization adapter (mode permify|spicedb, AUTHZ_ENGINE_MODE)
permify.init({ redis });   // shared ZedToken store (used only in spicedb mode)
// D-20 / AP-31: every share tuple is written and removed through this pair (utils/share_access.js).
const { createShareAccess, fromAssignment } = require('./utils/share_access');
const shareAccess = createShareAccess({ permify, log: console });
const db      = require('./utils/db');
// D-40 step 3: authorization outbox (off unless AUTHZ_OUTBOX_ENABLED=true; revoke paths first, design §3.2.1 phase B).
const { createAuthzOutbox, enabled: authzOutboxEnabled } = require('./utils/authz_outbox');
const authzOutbox = createAuthzOutbox({ db, permify, log: console });
/** Commit the record change and its Permify operations together, then apply them now. Returns { pending }. */
async function commitWithOutbox(writeRows, ops) {
    await db.withTransaction(async client => { await writeRows(client); await authzOutbox.enqueue(client, ops); });
    const r = await authzOutbox.relay().catch(err => { console.error('[AUTHZ-OUTBOX] inline relay:', err.message); return { failed: 1 }; });
    return { pending: r.failed > 0 };
}
const { removeGroupMemberAccess } = require('./utils/group_member_removal');   // A3-M1
const { invitationState, markInvitationExpired } = require('./utils/invite_activation');   // A2-M1
const shareExpiry = require('./utils/share_expiry').createShareExpiry({ db, permify, shareAccess, redis, log: console });   // D-40
const { isOwner, resolvePrincipal, routingTenantFor, USER_TYPES } = require('./utils/identity');
const { createOrgMembershipSync, membershipFromClerkEvent } = require('./utils/org_membership_sync');
const { createShareAuthz } = require('./utils/share_authz');
const { createVisibilityGuard } = require('./utils/source_visibility');
const { capabilitiesFor, principalFromRequest, createCapabilityGuard } = require('./utils/capabilities');
const requireCapability = createCapabilityGuard(isOwner);
// Owner share checks also accept nodes of the owner's own tenant (most nodes have no Permify owner
// tuple, S2-41). One Bento query per request; Gateway→Bento via direct fetch + OIDC (AP-18, Flow 5).
async function bentoNodesInTenant(nodeIds, tenantId, ownerId = '') {
    const bentoBase = process.env.BENTO_SERVER_URL || 'http://localhost:8000';
    const token = await getCloudRunToken(bentoBase);
    const res = await fetch(`${bentoBase}/nodes_in_tenant`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId, ...(token ? { Authorization: token } : {}) },
        body: JSON.stringify({ node_ids: nodeIds, owner_id: ownerId }),
    });
    if (!res.ok) throw new Error(`Bento /nodes_in_tenant → ${res.status}`);
    const body = await res.json();
    return { own: body.node_ids || [], everyone: body.everyone_ids || [] };
}
const shareAuthz = createShareAuthz({ db, permify, isOwner, nodesInTenant: bentoNodesInTenant });
const shareSelection = require('./utils/share_selection').createShareSelection({   // D-42 step 2
    bento: { shareRoots: (ids, tenantId, ownerId) => bentoPost('/share_roots', tenantId, { node_ids: ids, owner_id: ownerId }) },
    canShareAll: shareAuthz.canShareAll, isOwner, isGraphUnavailable: err => err instanceof GraphUnavailableError, log: console });
// Live share links (unified shares phase 1). Gateway→Bento via direct fetch + OIDC (AP-18).
async function bentoPost(path, tenantId, body, principalId = '') {
    const bentoBase = process.env.BENTO_SERVER_URL || 'http://localhost:8000';
    const token = await getCloudRunToken(bentoBase);
    const res = await fetchWithColdStartRetry(`${bentoBase}${path}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId,
                   ...(principalId ? { 'x-user-id': principalId } : {}), ...(token ? { Authorization: token } : {}) },
        body: JSON.stringify(body),
    }, { label: path });
    if (!res.ok) {
        // Neo4j paused (D-7, expected): Bento answers 503 graph_unavailable; callers show "starting up", not a 500.
        const errBody = await res.json().catch(() => null);
        if (isGraphUnavailableResult(errBody)) throw new GraphUnavailableError(`Bento ${path}: knowledge graph unavailable`);
        // status + body travel with the error so callers branch on them, never on the message text (code review)
        throw Object.assign(new Error(`Bento ${path} → ${res.status}`), { status: res.status, body: errBody });
    }
    return res.json();
}
// Bento /nodes_by_ids and /shared_view read up to NODES_BY_IDS_MAX_IDS (= the 500 product cap) in ONE call with all links. Our
// readers never exceed it: bentoNodesByIds sends the first 500 ids and returns {nodes, links, total, capped} (total = the
// visible reach, never the ids asked for; `capped` only when the viewer can see more), so the UI can say it is not showing
// everything (B2). Bento's 413 stays only as a guard for a caller that forgot; it is wrapped into ONE typed error
// (utils/bento_limits.js), logged `[NODES-BY-IDS]`, answered with a clear 413 by its route, and never read as "no nodes".
const { limitAware, isNodeIdsLimit, readCapped } = require('./utils/bento_limits');
const TOO_MANY_NODES_MESSAGE = 'This is too large to open at once. Open a part of it instead.';   // 413 guard only
const LINK_TOO_LARGE_MESSAGE = 'This view is too large to show in full.';
const bentoNodesByIds = (caller, nodeIds, tenantId, principalId) =>
    limitAware(() => readCapped(ids => bentoPost('/nodes_by_ids', tenantId, { node_ids: ids }, principalId), nodeIds), caller)();
const { createShareLinks, LINK_TYPES, DETAILS_UNAVAILABLE_ERROR } = require('./utils/share_links');
// One limiter for every guest-link counter: Redis, with a loud per-instance fallback if Redis is down (utils/rate_limit.js).
const guestLimiter = require('./utils/rate_limit').createResilientLimiter({ redis });
// Saved copy of each link's view, served while Neo4j is paused; the sharer is emailed (guest-access design 2026-12-01 §5).
const { createLinkSnapshots } = require('./utils/link_snapshots');
const notifyEmail = require('./utils/notify_email');
const linkSnapshots = createLinkSnapshots({
    db, redis,
    ownerEmail: async sub => {
        const u = await clerkClient.users.getUser(sub);
        return u.emailAddresses?.[0]?.emailAddress || null;
    },
    sendEmail: notifyEmail.sendEmail, escapeHtml: notifyEmail.escapeHtml,
    frontendUrl: process.env.FRONTEND_URL || 'https://app.cortex-drive.com',
});
const shareLinks = createShareLinks({
    db, permify, redis, isOwner, snapshots: linkSnapshots, limiter: guestLimiter,
    secret: process.env.GATEWAY_SHARE_SECRET || '',
    frontendUrl: process.env.FRONTEND_URL || 'https://app.cortex-drive.com',
    bento: {
        shareRoots: (nodeIds, tenantId, ownerId) => bentoPost('/share_roots', tenantId, { node_ids: nodeIds, owner_id: ownerId }),
        nodesByIds: (nodeIds, tenantId, principalId) => bentoNodesByIds('share_links', nodeIds, tenantId, principalId),
        // Guest views (guest-access design 2026-12-01 §4): always as the link principal.
        profileGraph: (nodeId, tenantId, principalId, max) => bentoPost('/profile_graph', tenantId, { node_id: nodeId, max_nodes: max }, principalId),
        graphNeighbourhood: (nodeId, tenantId, principalId, max) => bentoPost('/graph_neighbourhood', tenantId, { node_id: nodeId, max_nodes: max }, principalId),
        groupMembers: (nodeId, tenantId, principalId, max) => bentoPost('/group_members', tenantId, { node_id: nodeId, max_members: max }, principalId),
        nodeAdjacent: (nodeId, tenantId, principalId, candidateIds) => bentoPost('/node_adjacent', tenantId, { node_id: nodeId, candidate_ids: candidateIds }, principalId),   // Guest L1
    },
});

// Offboarding a person whose Clerk account is gone (S2-50): the user.deleted webhook below and
// scripts/reconcile_offboarding.js (orphan sweep) share this routine.
const { createOffboarding, personFromClerkUser, isProtected: isProtectedFromOffboarding, TRIGGERS: OFFBOARDING_TRIGGERS } = require('./utils/offboarding');
const offboarding = createOffboarding({
    db, permify, redis,
    bento: {
        ownedNodes: async (ownerId, extraNodeIds) =>
            (await bentoPost('/owned_nodes', process.env.TENANT_ID || '', { owner_id: ownerId, extra_node_ids: extraNodeIds })).nodes,
        transferOwner: async (fromSub, transfers) =>
            (await bentoPost('/transfer_owner', process.env.TENANT_ID || '', { from_sub: fromSub, transfers })).changed,
        nodeTenants: async nodeIds => (await bentoPost('/node_tenants', process.env.TENANT_ID || '', { node_ids: nodeIds })).tenants,
    },
    revokeLink: (linkId, ownerSub) => shareLinks.revokeLink(linkId, ownerSub),
    orgAdmins: orgId => require('./utils/org_admins').createOrgAdmins(clerkClient)(orgId),   // A3-M2: receiver when an org has no steward
});
// "Remove person" (S2-50 build 2b): E1 member removal (scoped offboarding + Clerk) and E3 collaborator removal.
const { createRemovePerson, RemoveError } = require('./utils/remove_person');
const removePerson = createRemovePerson({
    db, redis, offboarding,
    isProtected: sub => isProtectedFromOffboarding(sub, process.env),
    listOrgMembers: orgId => permify.listOrgRelations(orgId),
    deleteClerkMembership: (orgId, userSub) => clerkClient.organizations.deleteOrganizationMembership({ organizationId: orgId, userId: userSub }),
    revokeAudienceAccess: (audience, grant) => revokeAudienceAccess(audience, grant),
    removeGroupMember: (groupId, userSub) => permify.removeGroupMember(groupId, userSub),
});

// Steward review of transferred content (S2-50 §3b): "Transferred to you". Bento does the graph work, the module the rest.
const { createTransfers, TransferError } = require('./utils/transfers');
const transfers = createTransfers({
    db, permify, redis,
    bento: {
        items: a => bentoPost('/transfer_items', a.tenant_id, a),
        keep: a => bentoPost('/transfer_keep', a.tenant_id, a),
        remove: a => bentoPost('/transfer_delete', a.tenant_id, a),
        nodesByIds: (tenantId, steward, nodeIds) => bentoNodesByIds('transfers', nodeIds, tenantId, steward),
    },
});
// Cross-domain search mode (cross-domain design 2026-11-09 §4.2): routing v2 mode `cross`.
const { runCrossMode, crossEvidenceText, withConnectionsSection } = require('./utils/cross_mode');
const gatewayCrossDomainAnswerPrompt = fs.readFileSync(path.join(promptsDir, 'gateway_cross_domain_answer.md'), 'utf-8');
// Bridge endpoints in cross mode: types that belong to one domain only (from the manifests), minus structural ones.
const CROSS_NON_ANCHOR_TYPES = new Set(['Category', 'Year', 'Tool', 'PreparatoryNote', 'Chunk', 'Source', 'SourceSnapshot', 'ContentBlock']);
const CROSS_CONTENT_TYPES = Object.fromEntries(Object.entries(DOMAIN_ALLOWED_TYPES).map(([d, types]) => [d, new Set(
    [...types].filter(t => !CROSS_NON_ANCHOR_TYPES.has(t)
        && !Object.entries(DOMAIN_ALLOWED_TYPES).some(([o, other]) => o !== d && other.has(t))))]));

/**
 * Runs cross mode for one /query turn and returns the response payload. `send(event)` streams progress when the
 * browser asked for a stream (no-op otherwise). Same rules as the tool loop: compact evidence only to the LLM
 * (Invariant 6), "No data found" without an LLM call when nothing was found (AP-25), URL audit (AP-15).
 */
async function answerCrossMode({ req, question, history, routing, tenantId, userId, accessScope, send }) {
    const urls = new Set();
    let hadToolFailure = false;
    const callTool = async (tool, args) => {
        const mcp = await callMcpTool(tenantId, tool, args, userId, req.headers['x-schema-readable'] === 'true', req.headers);
        const text = mcp?.result?.content?.[0]?.text;
        const parsed = text ? JSON.parse(text) : { error: 'empty tool result' };
        if (isToolErrorResult(parsed)) hadToolFailure = true;
        else extractToolUrls(parsed).forEach(u => urls.add(u));
        return parsed;
    };
    const filter = (domain, parsed) => {
        const allowed = DOMAIN_ALLOWED_TYPES[domain];
        return allowed && parsed.nodes ? { ...parsed, nodes: parsed.nodes.filter(n => allowed.has(n.type)) } : parsed;
    };
    const terms = routing.roles.topic.length ? routing.roles.topic : [question];
    const result = await runCrossMode({
        domains: routing.domains, terms, weights: routing.domain_scores || {}, callTool, filter,
        isContent: (domain, n) => Boolean(CROSS_CONTENT_TYPES[domain] && CROSS_CONTENT_TYPES[domain].has(n.type)),
        onProgress: e => send({ type: 'progress', ...e }),
    });
    console.log(`[CROSS] ${JSON.stringify(result.status)} bridges=${result.bridges.length} nodes=${result.graph.nodes.length}`);
    let answer;
    if (!result.anyEvidence) {
        answer = NO_DATA_FOUND_ANSWER(question);
    } else {
        const summarise = (domain, nodes) => buildLlmToolContent('search_enterprise_graph',
            JSON.stringify({ nodes, links: [] }), { domain_intent: canonicalDomain(domain) || domain });
        const evidence = crossEvidenceText(result, summarise);
        const system = gatewaySystemPrompt.replace('{req_securityPrompt_replacement_token}', securityPromptFor(req))
            + '\n\n' + gatewayCrossDomainAnswerPrompt;
        const completion = await withUsage(OPENAI_FEATURES.CROSS_ANSWER, openai.chat.completions.create({
            model: 'gpt-4o',
            messages: [
                { role: 'system', content: system },
                ...(history || []),
                { role: 'user', content: question },
                { role: 'system', content: `EVIDENCE (the only source you may use):\n\n${evidence}` },
            ],
            temperature: ANSWER_TEMPERATURE,
        }));
        answer = completion.choices[0].message.content || NO_DATA_FOUND_ANSWER(question);
        // Connections are stated by code from the bridge data, exactly as found (grounding, Invariant 11).
        answer = withConnectionsSection(answer, result.bridges);
    }
    const auditedAnswer = auditResponseUrls(answer, urls);
    const hasGraph = result.graph.nodes.length > 0;
    return {
        payload: {
            answer: auditedAnswer,
            raw_data: hasGraph ? JSON.stringify(result.graph) : null,
            domain_signal: 'cross_domain',
            routing: routingSummary(routing),
            cross: { status: result.status, bridges: result.bridges.length },
            access_scope: accessScope,
        },
        cacheable: isCacheableResponse({ auditedAnswer, hadToolFailure, hasGraph }),
        graph: hasGraph ? result.graph : null,
    };
}

// Routing v2 (cross-domain design 2026-11-09 §4.1, §4.5): ROUTING_V2 = off (default) | owner (the platform owner's
// account only — for testing in production without changing anyone else's answers) | true (everyone).
const ROUTING_V2_MODE = ['owner', 'true'].includes(process.env.ROUTING_V2) ? process.env.ROUTING_V2 : 'off';
const routingV2For = userId => ROUTING_V2_MODE === 'true' || (ROUTING_V2_MODE === 'owner' && isOwner(userId));
// S2-102 §3.4 (owner agreed 2026-11-23): the simple answers (greeting, overview, out of scope) for everyone, apart from
// the smarter routing. ROUTING_EARLY_ANSWERS = off | owner | all.
const ROUTING_EARLY_ANSWERS_MODE = ['owner', 'all'].includes(process.env.ROUTING_EARLY_ANSWERS) ? process.env.ROUTING_EARLY_ANSWERS : 'off';
const earlyAnswersFor = userId => ROUTING_EARLY_ANSWERS_MODE === 'all' || (ROUTING_EARLY_ANSWERS_MODE === 'owner' && isOwner(userId));
const { EARLY_ANSWER_MODES, routeQuestion, routingSummary, routingV2EarlyResponse, overviewAnswer } = require('./utils/routing_v2');
// System One (Jev) beside routing v2 — design documents/architecture/jev-wiring-design-2026-12-14.md rev 3 (D-59).
// Only the delexicalised question leaves; guests, follow-ups, clarify replies and small talk never call it; any failure
// keeps routing v2's route. Reachable only where full routing v2 is on (it upgrades v2's route).
const systemOne = require('./utils/system_one');
const { applySystemOne } = require('./utils/system_one_apply');
const { delexicalise } = require('./utils/delexicalise');
const { createSystemOneBudget } = require('./utils/system_one_budget');
const { isSmallTalk } = require('./utils/grounding_guard');
const { hasConversationHistory } = require('./utils/conversation_history');
const SYSTEM_ONE_CFG_TAG = `s1:${systemOne.CONFIG.provider}:${require('crypto').createHash('sha256')
    .update(JSON.stringify(systemOne.CONFIG)).digest('hex').slice(0, 8)}`;
if (systemOne.CONFIG.provider === 'jev' && !process.env.TYPESAFE_API_KEY) {
    console.warn('[SYSTEM1] provider jev but TYPESAFE_API_KEY is not set: System One falls back to routing v2 (not_configured)');
}
/** System One applies to this asker by configuration (decides the cache key, so it must not depend on the turn). */
const systemOneConfiguredFor = (userId, { guest } = {}) =>
    systemOne.configuredFor({ guest, routingV2On: routingV2For(userId), isOwner: isOwner(userId) });
/** routingCfg part of the cache key: which router may answer this asker (query_cache.js ROUTING_CFG_V2 otherwise). */
const systemOneBudget = createSystemOneBudget({ redis, limit: systemOne.CONFIG.daily_token_budget });
/** Every routing tag a cached answer can carry — deletes remove all of them. */
const ROUTING_CFG_TAGS = Object.freeze(['v2', SYSTEM_ONE_CFG_TAG]);
const routingCfgFor = (userId, opts) => (systemOneConfiguredFor(userId, opts) ? SYSTEM_ONE_CFG_TAG : 'v2');

const { suggestedQuestions, starterQuestions, MORE_PAGES: STARTER_PAGES } = require('./utils/suggestions');
const { toolsForRoute, discoveryEvidence } = require('./utils/turn_grounding');
const { createContentGaps, gapKindFor } = require('./utils/content_gaps');
/** §4.5 overview from Bento, as the asking user (direct fetch + Cloud Run token, AP-18). */
async function bentoOverview({ tenantId, userId, guestAnchor }) {
    const bentoBase = process.env.BENTO_SERVER_URL || 'http://localhost:8000';
    const token = await getCloudRunToken(bentoBase);
    const res = await fetch(`${bentoBase}/overview`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId, 'x-user-id': userId,
                   ...(guestAnchor ? { 'x-guest-share-anchor': guestAnchor } : {}), ...(token ? { Authorization: token } : {}) },
        body: '{}',
    });
    if (!res.ok) throw new Error(`Bento /overview → ${res.status}`);
    return res.json();
}
const { createDomainCoverage } = require('./utils/domain_coverage');
const { mustGround, toolChoiceFor, clearGraph } = require('./utils/grounding_guard');
const { pickTargetedAnswerNode } = require('./utils/targeted_career');
const { bridgesFromConnectResult, notesFromConnectResult, bridgeModeAnswer, dropGroupingBridges,
        groupingIdsFromConnectResult } = require('./utils/bridge_section');
// Bridge questions without a model (bridge-pipeline-without-model-design-2026-11-13.md §9 step 3): BRIDGE_PLAN = off
// (default) | owner | true, applied only where routing v2 runs. Off → the model path below, unchanged (kept as the
// fallback for one release, user decision 2026-11-13).
const { runBridgeMode, bridgePlanMode, bridgePlanFor } = require('./utils/bridge_mode');
const { resolveAskerPerson } = require('./utils/asker_person');
const { resolvePersonPicks, assertPicksWithinCap, PicksError } = require('./utils/person_picks');
const BRIDGE_DIRECTION = require('./utils/bridge_direction_config');
const BRIDGE_PLAN_MODE = bridgePlanMode(process.env.BRIDGE_PLAN);

/**
 * Runs a routing v2 bridge question with the code-only pipeline and returns the response payload, or null when no
 * source is visible (the caller then uses the model path). Clarifying questions and answers are written by code.
 */
async function answerBridgeMode({ req, question, routing, routingLookups, clarifyChoice, tenantId, userId, accessScope, send }) {
    const startedAt = Date.now();
    const userType = req.headers['x-user-type'];   // gateway-assigned (AP-23); logged as a role, never an id
    const urls = new Set();
    let hadToolFailure = false;
    const callTool = async (tool, args) => {
        const mcp = await callMcpTool(tenantId, tool, args, userId, req.headers['x-schema-readable'] === 'true', req.headers);
        const text = mcp?.result?.content?.[0]?.text;
        const parsed = text ? JSON.parse(text) : { error: 'empty tool result' };
        if (isToolErrorResult(parsed)) hadToolFailure = true;
        else extractToolUrls(parsed).forEach(u => urls.add(u));
        return parsed;
    };
    // "my / I" = the asker's linked Person (design 2026-12-15 §3.2b): looked up only when the question says it, re-checked now.
    const askerPerson = await resolveAskerPerson({ question, userPersonLink, userSub: userId, orgId: tenantId, lookups: routingLookups,
                                                   viewer: { userId, isOwner: isOwner(userId) }, isGuest: req.guestAuth === true });
    const run = await runBridgeMode({ question, lookups: routingLookups, clarifyChoice, callTool, askerPerson,
                                      onProgress: e => send({ type: 'progress', ...e }) });
    if (run.kind === 'no_source') return null;
    if (run.kind === 'clarify') {
        logEvent(LOG_EVENTS.BRIDGE_PLAN_CLARIFY, { clarify_kind: run.clarify.kind, options: run.clarify.options.length,
                                                   kind_step: run.kind_step, ms: Date.now() - startedAt, user_type: userType });
        return { payload: { answer: run.clarify.question, clarify: run.clarify, raw_data: null, domain_signal: 'cross_domain',
                            routing: routingSummary(routing), access_scope: accessScope }, cacheable: false, graph: null };
    }
    if (run.failedSources.length) hadToolFailure = true;
    if (run.direction) {
        logEvent(LOG_EVENTS.BRIDGE_DIRECTION_DECIDED, { claim: run.direction.claim, outcome: run.direction.outcome, bridges: run.bridges.length,
                                                       person_resolved: Boolean(run.direction.person_id), user_type: userType });
    } else if (BRIDGE_DIRECTION.widerClaimVerbs.test(question)) {
        logEvent(LOG_EVENTS.BRIDGE_DIRECTION_NO_CLAIM_BUT_CLAIM_VERB_SEEN, { user_type: userType });   // coverage counter (design §3.1)
    }
    logEvent(LOG_EVENTS.BRIDGE_PLAN_DECIDED, {
        rule: run.plan.rule, kind_step: run.plan.kind_step || undefined,
        kind_domains: run.plan.kind_step ? [...new Set(run.plan.sources.map(s => s.domain))] : undefined,
        source_count: run.plan.sources.length, target: run.plan.target ? 'item' : 'domains',
        target_domains: run.plan.target ? undefined : run.plan.target_domains, bridges: run.bridges.length,
        failed: run.failedSources.length, nodes: run.graph.nodes.length, ms: Date.now() - startedAt, user_type: userType });
    const auditedAnswer = auditResponseUrls(run.answer, urls);
    const hasGraph = run.graph.nodes.length > 0;
    return {
        payload: {
            answer: auditedAnswer,
            raw_data: hasGraph ? JSON.stringify(run.graph) : null,
            domain_signal: 'cross_domain',
            routing: routingSummary(routing),
            bridge_plan: { rule: run.plan.rule, sources: run.plan.sources.length, bridges: run.bridges.length, direction: run.direction },
            access_scope: accessScope,
        },
        // A "no bridge" answer has no graph and is never cached (AP-22).
        cacheable: isCacheableResponse({ auditedAnswer, hadToolFailure: hadToolFailure || run.uncacheable === true, hasGraph }),
        graph: hasGraph ? run.graph : null,
    };
}
const domainCoverage = createDomainCoverage({
    post: async ({ tenantId, userId, guestAnchor, terms }) => {
        const bentoBase = process.env.BENTO_SERVER_URL || 'http://localhost:8000';
        const token = await getCloudRunToken(bentoBase);
        const res = await fetch(`${bentoBase}/domain_coverage`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId, 'x-user-id': userId,
                       ...(guestAnchor ? { 'x-guest-share-anchor': guestAnchor } : {}), ...(token ? { Authorization: token } : {}) },
            body: JSON.stringify({ terms }),
        });
        if (!res.ok) throw new Error(`Bento /domain_coverage → ${res.status}`);
        return res.json();
    },
});

// Routing catalog (S2-60): per-tenant, refetched from Bento when a source is added; static file as fallback.
const { createEntityCatalogStore } = require('./utils/entity_catalog');
async function bentoEntityCatalog(tenantId) {
    const bentoBase = process.env.BENTO_SERVER_URL || 'http://localhost:8000';
    const token = await getCloudRunToken(bentoBase);
    const res = await fetch(`${bentoBase}/entity_catalog`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-tenant-id': tenantId, ...(token ? { Authorization: token } : {}) },
        body: '{}',
    });
    if (!res.ok) throw new Error(`Bento /entity_catalog → ${res.status}`);
    return res.json();
}
let STATIC_ENTITY_CATALOG = {};
try { STATIC_ENTITY_CATALOG = require('./config/entity_catalog.json'); } catch { /* classifier logs it */ }
const entityCatalogStore = createEntityCatalogStore({ redis, fetchCatalog: bentoEntityCatalog, staticCatalog: STATIC_ENTITY_CATALOG });
// "This is me" (design 2026-12-15 §3.2b, D-67a, D-68): one Person node per user per organization, in the app database.
// Ownership = the Permify `owner` relation on the node (the relation offboarding reads); a failed lookup is closed.
const { createUserPersonLink, LinkError } = require('./utils/user_person_link');
const NODE_OWNER_RELATION = require('./config/offboarding.json').node_owner_relation;
const userPersonLink = createUserPersonLink({
    db, redis,
    // Per-node Permify owner check, bounded by the caller and cached under the user's perm_gen (utils/ownership_check.js).
    ownsNodes: require('./utils/ownership_check').createOwnsNodes({ permify, redis, relation: NODE_OWNER_RELATION }),
});


/**
 * Returns the list of node_id UUIDs the user can see via Permify LookupEntity.
 * Returns null when Permify is not configured (triggers legacy tenant_id mode in MCP).
 * agentSessionId parameter is reserved for future agent-scoped queries; current
 * call sites always pass only userId.
 */
async function getAllowedNodeIds(userId, agentSessionId = null) {
    if (!permify.configured()) return null; // legacy tenant mode: the adapter reports no engine configured (Permify URL or SpiceDB endpoint, per AUTHZ_ENGINE_MODE)
    try {
        const ids = await permify.listViewableNodeIds(userId);
        console.log(`[PERMIFY] user:${userId} can_view ${ids.length} nodes`);
        return ids;
    } catch (err) {
        console.warn('[PERMIFY] listViewableNodeIds failed (non-fatal):', err.message);
        return null; // fall back to legacy mode on Permify errors
    }
}

/**
 * Resolve allowed_ids for a user — Redis cache first, Permify fallback on miss.
 * Writes result to Redis with 300s TTL. Also reads the per-tenant generation counter
 * so callers can detect stale permission sets mid-request.
 * Returns { allowedIds, permVersion } — both null-safe.
 */
async function resolveAndCachePermissions(userId, tenantId) {
    const permKey = permCacheKey(userId);
    const versionKey = permVersionKey(tenantId);
    try {
        const [cached, version] = await redis.mget(permKey, versionKey);
        if (cached !== null) {
            console.log(`${LOG_PERM_CACHE} hit user=${userId} version=${version || '0'}`);
            return { allowedIds: JSON.parse(cached), permVersion: version || '0' };
        }
    } catch (redisErr) {
        console.warn(`${LOG_PERM_CACHE} Redis read failed, falling back to Permify:`, redisErr.message);
    }

    // Cache miss — resolve from Permify
    const allowedIds = await getAllowedNodeIds(userId);
    const permVersion = await redis.get(versionKey).catch(() => '0') || '0';

    if (allowedIds !== null) {
        try {
            await redis.setex(permKey, 300, JSON.stringify(allowedIds));
            console.log(`${LOG_PERM_CACHE} miss — resolved ${allowedIds.length} ids for user=${userId}, cached 300s`);
        } catch (redisErr) {
            console.warn(`${LOG_PERM_CACHE} Redis write failed (non-fatal):`, redisErr.message);
        }
    }
    return { allowedIds, permVersion };
}

const app = express();

// First middleware: OpenAI usage recorded anywhere in this request reads its gateway-assigned user type (FinOps S2-83).
app.use(usageContextMiddleware);

// Capture raw body for webhook routes BEFORE express.json parses them.
// svix signature verification requires the original bytes, not a parsed object.
app.use((req, res, next) => {
    if (req.path.startsWith('/api/webhooks/')) {
        const chunks = [];
        req.on('data', chunk => chunks.push(chunk));
        req.on('end', () => { req.rawBody = Buffer.concat(chunks); next(); });
    } else {
        next();
    }
});

// Anonymous guest-link routes: small body limit (parsed here, so the global 10 MB parser skips them) and a rate limit
// per link and per IP on each route (utils/guest_link_guard.js; limits in config/share_links.json).
const guestLinkGuard = require('./utils/guest_link_guard').createGuestLinkGuard({ limiter: guestLimiter, resolveToken: t => shareLinks.resolveToken(t), config: require('./config/share_links.json') });
app.use(guestLinkGuard.bodyLimit);
app.use(express.json({ limit: '10mb' })); // 10mb covers large graph snapshots for public link sharing

const port = process.env.PORT || 4000;
const mcpServerUrl = process.env.MCP_SERVER_URL || 'http://localhost:8080';

// connect_knowledge_on_demand bridge result limits — mirrors BRIDGE_DEFAULT_LIMIT/BRIDGE_MAX_LIMIT
// in src/mcp_server/domain_registry.py (same env var names, same defaults; keep in sync).
const BRIDGE_DEFAULT_LIMIT = parseInt(process.env.BRIDGE_DEFAULT_LIMIT || '10', 10);
const BRIDGE_MAX_LIMIT = parseInt(process.env.BRIDGE_MAX_LIMIT || '25', 10);

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
// Fire-and-forget — gateway accepts requests immediately; embedding centroid init runs in background.
// Queries that arrive before init completes skip Phase S and use safe default.
const classifierReady = initClassifier(openai).catch(e => console.warn('[CLASSIFY] initClassifier failed:', e.message));
const clerkClient = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
const crypto = require('crypto');

// ─── Organization membership (S2-46 / S2-48, 2026-10-28) ─────────────────────────────────────────
// Clerk is the single source of truth. Each user's memberships are cached briefly for tenant
// resolution; the Clerk webhook clears the cache and updates Permify org#member / org#admin
// (utils/org_membership_sync.js); scripts/reconcile_org_membership.js catches anything missed.
const ORG_MEMBERSHIPS_CACHE_PREFIX = 'org_memberships:';
const ORG_MEMBERSHIPS_CACHE_TTL_SECONDS = 600;

/** [{ orgId, role }] for a Clerk user. On a Clerk error: [] (collaborator, least privilege), not cached. */
async function clerkOrgMemberships(clerkSub) {
    if (!clerkSub) return [];
    const cacheKey = `${ORG_MEMBERSHIPS_CACHE_PREFIX}${clerkSub}`;
    try {
        const cached = await redis.get(cacheKey);
        if (cached !== null) return JSON.parse(cached);
    } catch (err) {
        console.warn('[AUTH] membership cache read failed:', err.message);
    }
    try {
        const list = await clerkClient.users.getOrganizationMembershipList({ userId: clerkSub });
        const memberships = (list.data || []).map(m => ({ orgId: m.organization.id, role: m.role }));
        redis.setex(cacheKey, ORG_MEMBERSHIPS_CACHE_TTL_SECONDS, JSON.stringify(memberships)).catch(() => {});
        return memberships;
    } catch (err) {
        console.error('[AUTH] Clerk membership lookup failed; treating as collaborator for this request:', err.message);
        return [];
    }
}

const orgMembershipSync = createOrgMembershipSync({
    permify,
    clearUserCaches: async (userId, clerkSub) => {
        await invalidateUserAccess(redis, [userId],
                                   { extraKeys: clerkSub ? [`${ORG_MEMBERSHIPS_CACHE_PREFIX}${clerkSub}`] : [] });
    },
});

/**
 * Share-link secret (live links, utils/share_links.js). No in-code default (AP-24, GL-4/S2-72):
 * production refuses to start without a usable GATEWAY_SHARE_SECRET; local dev runs with share
 * links switched off (creating one → 503, every token invalid).
 */
const { shareSecretProblem } = require('./utils/share_links');
const shareSecretIssue = shareSecretProblem(process.env.GATEWAY_SHARE_SECRET);
if (shareSecretIssue) {
    if (process.env.NODE_ENV === 'production') {
        console.error(`[STARTUP] ${shareSecretIssue}. Refusing to start (share links would be forgeable or broken).`);
        process.exit(1);
    }
    console.warn(`[STARTUP] ${shareSecretIssue}. Share links are switched off in this local run.`);
}

// ALLOWED_ORIGIN: restrict to app subdomain in production, wildcard in local dev.
// Set ALLOWED_ORIGIN=https://app.cortex-drive.com in Cloud Run env after custom domain is live.
const _corsOrigin = process.env.ALLOWED_ORIGIN || '*';
app.use(cors({ origin: _corsOrigin }));

// AP-23: client-sent identity headers are discarded before auth (list + strip live in utils/identity_headers.js).
const { stripClientIdentityHeaders } = require('./utils/identity_headers');

// Health check
app.get('/health', (req, res) => res.send({ status: 'ok' }));

// System status — real per-service reachability for the frontend's System Health panel.
// Unauthenticated (infra status only, no tenant data), mirroring /health's scope.
// See documents/architecture/neo4j-status-indicator-design-2026-08-27.md.

app.get('/api/system-status', async (req, res) => {
    try {
        const oidcToken = await getCloudRunToken(mcpServerUrl);
        // Wait for a cold start and retry once (S2-33): a sleeping cortex-mcp isn't "down".
        const mcpRes = await fetchWithColdStartRetry(`${mcpServerUrl}/health`, {
            headers: oidcToken ? { Authorization: oidcToken } : {},
        }, { label: 'SYSTEM-STATUS' });
        if (!mcpRes.ok) {
            return res.send({ mcp: 'down', neo4j: 'unknown' });
        }
        const mcpHealth = await mcpRes.json();
        return res.send({ mcp: 'up', neo4j: mcpHealth.neo4j === 'up' ? 'up' : 'down' });
    } catch (e) {
        console.error(`[SYSTEM-STATUS] MCP health check failed: ${e.message}`);
        return res.send({ mcp: 'down', neo4j: 'unknown' });
    }
});

/**
 * Trial API key (x-api-key) — disabled unless explicitly configured. Before 2026-09-29 the gateway
 * had a built-in default key that was also hard-coded in the frontend bundle, and it mapped to
 * OWNER_USER_ID in the owner's tenant — i.e. anyone who read the bundle could query the whole graph.
 *
 * Now all three must be set, with no fallbacks: PUBLIC_TRIAL_API_KEY, PUBLIC_TRIAL_USER_ID,
 * PUBLIC_TRIAL_TENANT_ID. The tenant matters more than the user: for signed-in (non-guest) users
 * ExpertTools' security clause is `node_id IN allowed_ids OR tenant_id = $tenant_id`, so a
 * separate user in the owner's tenant would still see the whole tenant. In production the trial
 * identity may therefore never be the owner's user or tenant. Runbook:
 * documents/security/trial-key-and-query-cache-redis-rollout-2026-09-29.md
 */
function trialKeyAccess(apiKey) {
    const key = process.env.PUBLIC_TRIAL_API_KEY;
    const userId = process.env.PUBLIC_TRIAL_USER_ID;
    const tenantId = process.env.PUBLIC_TRIAL_TENANT_ID;
    if (!key || !userId || !tenantId) {
        return { ok: false, reason: 'API key access is not enabled on this server' };
    }
    const given = Buffer.from(String(apiKey));
    const expected = Buffer.from(key);
    if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) {
        return { ok: false, reason: 'Invalid API Key' };
    }
    if (process.env.NODE_ENV === 'production'
        && (userId === process.env.OWNER_USER_ID || tenantId === process.env.TENANT_ID)) {
        console.error('[AUTH] Trial key refused — PUBLIC_TRIAL_USER_ID/TENANT_ID must not be the owner\'s in production');
        return { ok: false, reason: 'API key access is misconfigured on this server' };
    }
    return { ok: true, userId, tenantId };
}

// Auth Middleware
const authMiddleware = async (req, res, next) => {
    // 0. Guest bypass — only when gateway code verified a guest on THIS request (req.guestAuth).
    // Never trust the x-user-id header value itself. Dormant since the old node link was removed
    // (2026-11-02, design §7b-1): nothing sets req.guestAuth until chat over links (phase 4).
    if (req.guestAuth === true) {
        console.log(`[AUTH] Bypassing Clerk for guest-auth (Anchor: ${req.headers['x-guest-share-anchor']})`);
        return next();
    }
    // Everything below assigns identity headers itself; discard any client-supplied values first.
    stripClientIdentityHeaders(req);

    const authHeader = req.headers.authorization;
    const apiKey = req.headers['x-api-key'];

    // 1. Primary Auth: Clerk JWT
    if (authHeader && authHeader.startsWith('Bearer ')) {
        const token = authHeader.split(' ')[1];
        try {
            // Standardizing for @clerk/backend standalone verification
            const decoded = await verifyToken(token, { secretKey: process.env.CLERK_SECRET_KEY });

            // User type and tenant (S2-48, 2026-10-28; roles doc §1). Owner → TENANT_ID (the env
            // override applies to the owner only); member of an organization → that organization
            // (the JWT's active org, else Clerk's membership list, cached); anyone else → collaborator in
            // a personal scope. Until 2026-10-28 every signed-in user got TENANT_ID.
            const memberships = decoded.org_id ? [] : await clerkOrgMemberships(decoded.sub);
            const principal = resolvePrincipal({ clerkSub: decoded.sub, jwtOrgId: decoded.org_id || '',
                                                 jwtOrgRole: decoded.org_role || '', memberships });
            req.headers['x-tenant-id'] = principal.tenantId;
            // Only the owner's own Clerk ids map to OWNER_USER_ID (S2-42, utils/identity.js). Until
            // 2026-10-23 this was `OWNER_USER_ID || decoded.sub`, i.e. every signed-in user was the owner.
            req.headers['x-raw-user-id'] = decoded.sub || ''; // always the real Clerk sub — used by activate-pending
            req.headers['x-user-id'] = principal.userId;
            req.headers['x-user-type'] = principal.type;
            // Organization admins (and the owner, an admin of the platform org) get 'Schema Readable'.
            if (principal.isOrgAdmin) {
                req.headers['x-schema-readable'] = 'true';
            }

            delete req.headers['authorization'];
            console.log(`[AUTH] user=${decoded.sub} type=${principal.type} tenant=${principal.tenantId} admin=${principal.isOrgAdmin}`);
            return next();
        } catch (err) {
            console.error('JWT verification failed:', err.message);
            return res.status(401).send({ error: 'Unauthorized: Invalid JWT token' });
        }
    }

    // 2. Secondary Auth: trial API key (curl / scripted testing). Only reachable if NO
    // Authorization header was provided. See trialKeyAccess() for why it's off by default.
    if (apiKey) {
        const trial = trialKeyAccess(apiKey);
        if (!trial.ok) {
            return res.status(401).send({ error: `Unauthorized: ${trial.reason}` });
        }
        req.headers['x-tenant-id'] = trial.tenantId;
        req.headers['x-user-id'] = trial.userId;
        req.headers['x-user-type'] = USER_TYPES.TRIAL;
        console.log('Trial API key access granted for tenant:', trial.tenantId);
        return next();
    }

    return res.status(401).send({ error: 'Unauthorized: Authentication required (JWT or API Key)' });
};

// ─── Pending Grant Helpers ────────────────────────────────────────────────────

/**
 * Activate all pending invitations for a newly signed-up user.
 * Reads from the unified `invitations` table (share and group types).
 * Called by the Clerk webhook fast-path and the pull-model safety net on first login.
 */
async function activatePendingGrants(email, userSub) {
    if (!email || !userSub) return;
    const normalizedEmail = email.toLowerCase().trim();

    const { rows: invites } = await db.query(
        `SELECT i.invitation_id, i.invitation_type, i.resource_id, i.expires_at,
                sg.child_node_ids, sg.grant_type, sg.root_node_id, sg.authz_model, sg.access_node_ids,
                sg.status AS grant_status, sg.expires_at AS grant_expires_at
         FROM invitations i
         LEFT JOIN share_grants sg
             ON i.invitation_type = 'share' AND sg.grant_id::text = i.resource_id
         WHERE i.invited_email = $1 AND i.status = 'pending'`,
        [normalizedEmail]
    );

    if (invites.length > 0) {
        console.log(`[pending-grants] Activating ${invites.length} invitation(s) for ${normalizedEmail} → ${userSub}`);
    }

    for (const inv of invites) {
        try {
            const state = invitationState(inv);   // A2-M1: never grant from an expired invitation or a revoked/expired grant
            if (state !== 'valid') {
                await markInvitationExpired(db, inv.invitation_id);
                console.warn(`[pending-grants] Invitation ${inv.invitation_id} not activated (${state}); marked expired`);
                continue;
            }
            if (inv.invitation_type === 'share') {
                await shareAccess.grantShareAccess(inv, { type: 'user', id: userSub }, inv.expires_at || null);
                await db.query(
                    `INSERT INTO role_assignments
                       (resource_type, resource_id, assignee_type, assignee_id,
                        assignee_email, assigned_by, expires_at)
                     VALUES ('grant', $1, 'user', $2, $3, 'system:invite-activation', $4)`,
                    [inv.resource_id, userSub, normalizedEmail, inv.expires_at]
                );
                console.log(`[pending-grants] Activated share grant ${inv.resource_id} for ${userSub}`);
            } else {
                // group invitation
                await db.query(
                    `INSERT INTO group_members (group_id, user_sub, added_by, email)
                     VALUES ($1, $2, 'system:invite-activation', $3)
                     ON CONFLICT (group_id, user_sub) DO NOTHING`,
                    [inv.resource_id, userSub, normalizedEmail]
                );
                if (permify.configured()) {
                    await permify.addGroupMember(inv.resource_id, userSub);
                }
                console.log(`[pending-grants] Added ${userSub} to group ${inv.resource_id}`);
            }
            await db.query(
                `UPDATE invitations SET status = 'accepted', accepted_at = now()
                 WHERE invitation_id = $1`,
                [inv.invitation_id]
            );
            await invalidateUserAccess(redis, [userSub]);
        } catch (err) {
            console.error(`[pending-grants] Failed invite ${inv.invitation_id}:`, err.message);
        }
    }

    // Clean up Clerk allowlist — user has signed up, no longer needed
    await removeFromClerkAllowlist(normalizedEmail).catch(() => {});
    return invites.length;
}

// Invite delivery (S2-93): account + sign-in token (unchanged until S2-96), email through the one checked sender
// (utils/notify_email.js), result stored on the invitation and returned as { emailSent }. utils/invite_delivery.js.
const inviteDelivery = createInviteDelivery({ clerkClient, db, activatePendingGrants });
const INVITE_EMAIL_FAILED_ERROR = 'The invite is saved, but the email could not be sent. Try again later.';

// ─── Clerk Allowlist Helpers ───────────────────────────────────────────────────
// Stubbed out: Clerk allowlist API requires a paid plan (returns 402 Payment Required
// on the current plan). Access control is enforced entirely by Permify — users who
// sign up without an invite can authenticate but see zero nodes (accessScope=restricted).
// Re-enable by restoring the Clerk API calls if the plan is upgraded.

async function addToClerkAllowlist(_email) { /* no-op — see comment above */ }

async function hasOtherPendingInvites(email) {
    const { rows } = await db.query(
        `SELECT 1 FROM invitations WHERE invited_email = $1 AND status = 'pending' LIMIT 1`,
        [email]
    );
    return rows.length > 0;
}

async function removeFromClerkAllowlist(_email) { /* no-op — see comment above */ }

// ─── Grant Reuse Helpers ───────────────────────────────────────────────────────
// Grant = content bundle (what was shared). Multiple audience members can share
// one grant. findOrCreateGrant ensures one grant per (issuer, root_node, type).

async function findOrCreateGrant(issuedBy, rootNodeId, nodeIds, grantType, expiresAt) {
    const { rows: [existing] } = await db.query(
        `SELECT grant_id, child_node_ids, authz_model, access_node_ids FROM share_grants
         WHERE issued_by = $1 AND root_node_id = $2 AND grant_type = $3 AND status = 'active'
         ORDER BY issued_at DESC LIMIT 1`,
        [issuedBy, rootNodeId, grantType]
    );

    if (existing) {
        const incomingSet = new Set(nodeIds);
        const existingSet = new Set(existing.child_node_ids || []);
        const exactMatch  = incomingSet.size === existingSet.size
                         && [...incomingSet].every(id => existingSet.has(id));

        if (exactMatch) {
            return { grantId: existing.grant_id, reused: true, nodesChanged: false };
        }
        // Graph changed — update content bundle and refresh Permify for existing audience
        await db.query(
            `UPDATE share_grants SET child_node_ids = $1 WHERE grant_id = $2`,
            [nodeIds, existing.grant_id]
        );
        // D-42 step 1: both sides carry the stored model; a non-legacy grant is not refreshed by child_node_ids.
        const model = { authz_model: existing.authz_model, access_node_ids: existing.access_node_ids };
        await refreshPermifyForGrant(existing.grant_id, { grant_type: grantType, root_node_id: rootNodeId, child_node_ids: existing.child_node_ids || [], ...model },
                                    { grant_type: grantType, root_node_id: rootNodeId, child_node_ids: nodeIds, ...model });
        return { grantId: existing.grant_id, reused: true, nodesChanged: true };
    }

    const { rows: [newGrant] } = await db.query(
        `INSERT INTO share_grants
           (root_node_id, grant_type, depth_ui_selection, composition_rels,
            child_node_ids, already_accessible_ids, private_node_ids, issued_by, expires_at)
         VALUES ($1, $2, 0, $3, $4, '{}', '{}', $5, $6)
         RETURNING grant_id`,
        [rootNodeId, grantType, COMPOSITION_RELS, nodeIds, issuedBy, expiresAt || null]
    );
    return { grantId: newGrant.grant_id, reused: false, nodesChanged: false };
}

/**
 * Remove shared_viewer access for each audience member on each node. Returns the number of failed
 * deletes (each logged); callers must not mark anything revoked unless this returns 0 (S2-39).
 */
async function revokeAudienceAccess(audience, grant) {
    return shareAccess.revokeShareAccess(grant, audience.map(fromAssignment));
}

async function refreshPermifyForGrant(grantId, oldGrant, newGrant) {
    const { rows: audience } = await db.query(
        `SELECT assignee_type, assignee_id FROM role_assignments
         WHERE resource_type = 'grant' AND resource_id = $1 AND status = 'active'`,
        [grantId]
    );
    if (audience.length === 0) return;
    // S2-39: a failed revoke must surface (it used to be swallowed, leaving access in place).
    const failures = await shareAccess.refreshShareAccess(oldGrant, newGrant, audience.map(fromAssignment));
    if (failures > 0) throw new Error(`share refresh: ${failures} Permify delete(s) failed`);
}

// ─── Clerk Webhook ─────────────────────────────────────────────────────────────
// Fast path: Clerk fires user.created → provision pending grants immediately.
// Signature verified with svix using CLERK_WEBHOOK_SECRET.
// Register the endpoint in Clerk dashboard → Webhooks → Add endpoint.
// URL: https://api.cortex-drive.com/api/webhooks/clerk
// Event: user.created

app.post('/api/webhooks/clerk', async (req, res) => {
    const WEBHOOK_SECRET = process.env.CLERK_WEBHOOK_SECRET;
    if (!WEBHOOK_SECRET) {
        console.log('[webhook/clerk] CLERK_WEBHOOK_SECRET not set — skipping');
        return res.status(200).json({ skipped: true });
    }
    const svixId        = req.headers['svix-id'];
    const svixTimestamp = req.headers['svix-timestamp'];
    const svixSignature = req.headers['svix-signature'];
    if (!svixId || !svixTimestamp || !svixSignature) {
        return res.status(400).json({ error: 'Missing svix headers' });
    }
    let event;
    try {
        const wh = new SvixWebhook(WEBHOOK_SECRET);
        event = wh.verify(req.rawBody || req.body, {
            'svix-id':        svixId,
            'svix-timestamp': svixTimestamp,
            'svix-signature': svixSignature,
        });
    } catch (err) {
        console.error('[webhook/clerk] Signature verification failed:', err.message);
        return res.status(400).json({ error: 'Invalid signature' });
    }

    // Sign-in / sign-out audit (S2-92): one [AUTH] log line, no Redis or Permify writes.
    if (handleClerkSessionEvent(event)) return res.status(200).json({ received: true });

    if (event.type && event.type.startsWith('organizationMembership.')) {
        // Membership changed in Clerk → Permify follows (S2-46). A failure answers 500 so Clerk
        // retries; the reconciler at the next deploy is the backstop.
        const membership = membershipFromClerkEvent(event.data);
        if (!membership) return res.status(400).json({ error: 'Membership event without organization or user' });
        try {
            if (event.type === 'organizationMembership.deleted') {
                await orgMembershipSync.removeMembership(membership);
                // E1 (S2-50 build 2b): the rest of what belongs to this organization — its groups, shares on its content,
                // invitations, links, hidden history; content → the organization's steward. Idempotent: after an in-app
                // "Remove person" this finds nothing to do.
                const r = await offboarding.offboard(membership.userId, { trigger: OFFBOARDING_TRIGGERS.MEMBERSHIP_DELETED, orgId: membership.orgId });
                if (!r.skipped) console.log(`[webhook/clerk] organizationMembership.deleted ${membership.userId}: offboarded from ${membership.orgId}`);
            } else await orgMembershipSync.applyMembership(membership);
        } catch (err) {
            console.error(`[webhook/clerk] ${event.type} sync failed:`, err.message);
            return res.status(500).json({ error: 'Membership sync failed' });
        }
        return res.status(200).json({ received: true });
    }

    if (event.type === 'user.deleted') {
        // The account is gone (S2-50): cut access, move content to the steward, clear history per D1. A failure
        // answers 500 so Clerk retries (the routine is idempotent); the orphan sweep is the backstop.
        const userSub = event.data && event.data.id;
        if (!userSub) return res.status(400).json({ error: 'user.deleted without an id' });
        try {
            const result = await offboarding.offboard(userSub, { trigger: OFFBOARDING_TRIGGERS.USER_DELETED });
            console.log(`[webhook/clerk] user.deleted: ${userSub} → ${result.skipped ? `skipped (${result.reason})` : 'offboarded'}`);
        } catch (err) {
            console.error(`[webhook/clerk] user.deleted offboarding failed for ${userSub}:`, err.message);
            return res.status(500).json({ error: 'Offboarding failed' });
        }
        return res.status(200).json({ received: true });
    }

    if (event.type === 'user.created' || event.type === 'user.updated') {
        // Directory row: who an id is, so transferred content can say whose it was after the account is gone (S2-50 D2).
        offboarding.upsertPerson(personFromClerkUser(event.data)).catch(e =>
            console.error('[webhook/clerk] people_directory upsert failed:', e.message));
    }

    if (event.type === 'user.created') {
        const { id: userSub, email_addresses, primary_email_address_id } = event.data;
        const primaryEmail =
            email_addresses?.find(e => e.id === primary_email_address_id)?.email_address
            || email_addresses?.[0]?.email_address;
        // No address in the log (S2-93 rule: logs carry ids, not personal data).
        console.log(`[webhook/clerk] user.created: ${userSub}`);
        if (primaryEmail && userSub) {
            // Fire-and-forget — respond 200 immediately so Clerk doesn't retry. New users are NOT added
            // to the organization (S2-47, 2026-10-26); organization membership comes only from an
            // explicit Clerk organization invitation sent by an admin.
            activatePendingGrants(primaryEmail, userSub).catch(e =>
                console.error('[webhook/clerk activation]', e.message)
            );
        }
    }
    res.status(200).json({ received: true });
});

// ─── Pull Model: Pending Grant Activation ─────────────────────────────────────
// Safety net called from the dashboard on first load each session.
// Handles cases where the Clerk webhook failed or app was down at sign-up time.
// Uses x-raw-user-id (real Clerk sub) to avoid OWNER_USER_ID substitution.
// Rate-limited per user via Redis TTL (1 hour) to avoid hammering the DB.

// What the signed-in user may do (S2-69): the UI shows only these controls; the routes enforce the
// same rules (utils/capabilities.js), so hiding a control is never the protection.
app.get('/api/me/capabilities', authMiddleware, (req, res) => {
    res.json({ type: req.headers['x-user-type'] || '', capabilities: capabilitiesFor(principalFromRequest(req, isOwner)) });
});

// Owner-only cost summary (FinOps S2-83 release 4, design §5/§8). Everyone else gets 404, so the route's existence
// is not revealed (AP-27). The logic lives in utils/finops.js; the numbers in finops-admin's views.
app.get('/api/finops/summary', authMiddleware, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!capabilitiesFor(principalFromRequest(req, isOwner)).finops) return res.status(404).json({ error: 'Not found' });
    try {
        res.json(await finops.getSummary({ refresh: req.query.refresh === '1', redis }));
    } catch (err) {
        console.warn(`[FINOPS] summary unavailable: ${(err.cause && err.cause.message) || err.message}`);
        res.status(503).json({ error: err instanceof finops.FinopsUnavailable ? err.message : 'Cost data is unavailable right now.' });
    }
});

// Owner's manual pause of usage-based spend (FinOps S2-83 release 5, design §7). Same owner-only rule and 404 as the
// summary. While paused, /query answers 503 for every user type and the Python services refuse OpenAI calls.
const openaiPause = createOpenAIPause({ db, redis });
app.get('/api/finops/pause', authMiddleware, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!capabilitiesFor(principalFromRequest(req, isOwner)).finops) return res.status(404).json({ error: 'Not found' });
    try { res.json(await openaiPause.status()); }
    catch (err) { console.warn(`[FINOPS] pause status unavailable: ${err.message}`); res.status(503).json({ error: 'Pause status is unavailable right now.' }); }
});
app.post('/api/finops/pause', authMiddleware, async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    if (!capabilitiesFor(principalFromRequest(req, isOwner)).finops) return res.status(404).json({ error: 'Not found' });
    const { paused, reason } = req.body || {};
    if (typeof paused !== 'boolean') return res.status(400).json({ error: 'paused must be true or false' });
    try {
        const status = await openaiPause.set({ paused, reason, by: req.headers['x-user-id'] });
        console.log(`[FINOPS] OpenAI spend ${paused ? 'PAUSED' : 'resumed'} by the owner`);
        res.json(status);
    } catch (err) {
        console.warn(`[FINOPS] pause change failed: ${err.message}`);
        res.status(503).json({ error: 'Could not change the pause right now. Nothing was changed.' });
    }
});

app.post('/api/auth/activate-pending', authMiddleware, async (req, res) => {
    const userSub  = req.headers['x-raw-user-id'] || req.headers['x-user-id'];
    const cacheKey = `pending_activated:${userSub}`;
    try {
        // Redis gate is best-effort — a miss or error means run activation anyway.
        // enableOfflineQueue:false causes ioredis to throw on cold-start before the
        // connection is established; treating that as a cache miss is correct behavior.
        let cached = null;
        try { cached = await redis.get(cacheKey); } catch { /* non-fatal — treat as miss */ }
        if (cached) return res.json({ skipped: true });

        // Resolve this user's primary email from Clerk (one-time Clerk API call per hour)
        const user = await clerkClient.users.getUser(userSub);
        const email =
            user.emailAddresses?.find(e => e.id === user.primaryEmailAddressId)?.emailAddress
            || user.emailAddresses?.[0]?.emailAddress;

        let activatedCount = 0;
        if (email) {
            activatedCount = await activatePendingGrants(email, userSub);
        }

        // Only set the gate when invitations were actually found and processed.
        // If set unconditionally on a clean (no-invite) login, future invites sent
        // within the 1hr window would never activate — user stays locked out.
        if (activatedCount > 0) {
            try { await redis.set(cacheKey, '1', 'EX', 3600); } catch { /* non-fatal */ }
        }
        res.json({ ok: true, activated: activatedCount });
    } catch (err) {
        console.error('[/api/auth/activate-pending]', err.message);
        res.json({ ok: false }); // non-fatal — return 200 so frontend doesn't surface an error
    }
});

// Admin-only sweep: scan ALL pending grants, look up each pending_email in Clerk,
// and activate those whose recipients have already signed up.
// Use case: admin logs in and provisions any users whose webhook delivery was missed
// (e.g., gateway was cold/restarting at the moment they signed up).
// Gated on x-schema-readable header (set by authMiddleware for org:admin role).
app.post('/api/auth/activate-pending/sweep', authMiddleware, async (req, res) => {
    if (req.headers['x-schema-readable'] !== 'true') {
        return res.status(403).json({ error: 'Admin role required' });
    }
    try {
        const { rows: pending } = await db.query(
            `SELECT DISTINCT invited_email FROM invitations WHERE status = 'pending'`
        );
        if (pending.length === 0) return res.json({ swept: 0, activated: 0, stillPending: 0 });

        let activated = 0;
        let stillPending = 0;

        for (const { invited_email: email } of pending) {
            try {
                const users = await clerkClient.users.getUserList({ emailAddress: [email] });
                if (users.data.length > 0) {
                    const clerkUser = users.data[0];
                    await activatePendingGrants(email, clerkUser.id);
                    activated++;
                    console.log(`[admin-sweep] Activated grants for ${email} → ${clerkUser.id}`);
                } else {
                    stillPending++;
                    console.log(`[admin-sweep] ${email} has not signed up yet — skipping`);
                }
            } catch (err) {
                console.error(`[admin-sweep] Error processing ${email}:`, err.message);
                stillPending++;
            }
        }

        res.json({ swept: pending.length, activated, stillPending });
    } catch (err) {
        console.error('[/api/auth/activate-pending/sweep]', err.message);
        sendSafeError(req, res, err);
    }
});

/**
 * Endpoints
 */
// Removed with the old node link (2026-11-02, design §7b-1): node links are live links now.
const REMOVED_NODE_LINK_ROUTES = ['/api/share', '/api/share/links/:node_id', '/api/share/revoke-link', '/api/share/preview'];

// --- Share Endpoints (Permify-backed, depth-aware) ---
// Permify is the enforcement layer. share_grants (Cloud SQL) is the audit/UI record.
// Every share writes ONE shared_viewer tuple on the root; children inherit via parent chain.

// "Share with the whole organization" toggle: one tenant_viewer tuple in Permify (S2-37). The node's
// owner (S2-43), and only if they are the platform owner or an org admin (S2-69, roles doc §3);
// POST switches it on, DELETE switches it off (S2-40).
const tenantWideNode = req => req.body && req.body.node_id;
app.post('/api/share/tenant-wide', authMiddleware, requireCapability('shareOrgWide', 'Only an organization admin can make a node visible to the whole organization.'), shareAuthz.requireNodeShare(tenantWideNode), async (req, res) => {
    const { node_id } = req.body;
    const tenantId = req.headers['x-tenant-id'];
    try {
        await permify.makeNodeTenantWide(node_id, tenantId);
        await redis.incr(permVersionKey(tenantId));
        res.json({ ok: true, tenant_wide: true });
    } catch (err) {
        console.error('[/api/share/tenant-wide]', err.message);
        sendSafeError(req, res, err);
    }
});

app.delete('/api/share/tenant-wide', authMiddleware, requireCapability('shareOrgWide', 'Only an organization admin can make a node visible to the whole organization.'), shareAuthz.requireNodeShare(tenantWideNode), async (req, res) => {
    const { node_id } = req.body;
    const tenantId = req.headers['x-tenant-id'];
    try {
        await permify.removeNodeTenantWide(node_id, tenantId);
        await redis.incr(permVersionKey(tenantId));
        res.json({ ok: true, tenant_wide: false });
    } catch (err) {
        console.error('[DELETE /api/share/tenant-wide]', err.message);
        res.status(502).json({ error: 'Could not switch off organization-wide access; it is unchanged. Please retry.' });
    }
});

// Preview what will be shared — no Permify writes, no share_grants record.
// Returns child_node_ids[], private_node_ids[], alreadyAccessible[].
app.post('/api/share/infer', authMiddleware, shareAuthz.requireNodeShare(req => req.body && req.body.rootNodeId), async (req, res) => {
    const { rootNodeId, targetSub, depthSelection = 5 } = req.body;
    const tenantId = req.headers['x-tenant-id'];
    if (!rootNodeId) return res.status(400).json({ error: 'rootNodeId required' });
    try {
        const bento   = process.env.BENTO_SERVER_URL || 'http://localhost:8000';
        const bentoOidcToken = await getCloudRunToken(bento);
        const subtree = await fetch(`${bento}/get_composition_subtree`, {
            method:  'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-tenant-id': tenantId,
                ...(bentoOidcToken ? { Authorization: bentoOidcToken } : {}),
            },
            body:    JSON.stringify({ root_node_id: rootNodeId, max_depth: depthSelection }),
        }).then(r => r.json());

        let alreadyAccessible = [];
        if (targetSub && permify.configured()) {
            const currentIds = await permify.listViewableNodeIds(targetSub) || [];
            const currentSet = new Set(currentIds);
            alreadyAccessible = subtree.child_node_ids.filter(id => currentSet.has(id));
        }
        res.json({ ...subtree, alreadyAccessible });
    } catch (err) {
        console.error('[/api/share/infer]', err.message);
        sendSafeError(req, res, err);
    }
});

// Share a node (and its composition subtree) with a user or via pending invite.
// Audience tracked in role_assignments. Grant reuse: one grant per (issuer, root, type).
app.post('/api/share/user', authMiddleware, requireCapability('share', 'You cannot share from this account.'), shareAuthz.requireNodeShare(req => req.body && req.body.rootNodeId), async (req, res) => {
    const { rootNodeId, targetSub, pendingEmail, expiresAt, depthSelection = 5 } = req.body;
    const tenantId  = req.headers['x-tenant-id'];
    const issuedBy  = req.headers['x-user-id'];
    const issuerSub = req.headers['x-raw-user-id'] || issuedBy;

    if (!rootNodeId || (!targetSub && !pendingEmail)) {
        return res.status(400).json({ error: 'rootNodeId and (targetSub or pendingEmail) required' });
    }

    try {
        let childNodeIds   = [rootNodeId];
        let privateNodeIds = [];

        if (targetSub) {
            const bento   = process.env.BENTO_SERVER_URL || 'http://localhost:8000';
            const bentoOidcToken = await getCloudRunToken(bento);
            const subtree = await fetch(`${bento}/get_composition_subtree`, {
                method:  'POST',
                headers: {
                    'Content-Type': 'application/json',
                    'x-tenant-id': tenantId,
                    ...(bentoOidcToken ? { Authorization: bentoOidcToken } : {}),
                },
                body:    JSON.stringify({ root_node_id: rootNodeId, max_depth: depthSelection }),
            }).then(r => r.json());
            childNodeIds   = subtree.child_node_ids || [rootNodeId];
            privateNodeIds = subtree.private_node_ids || [];
        }

        const { grantId, reused } = await findOrCreateGrant(
            issuedBy, rootNodeId, childNodeIds, 'node', expiresAt
        );

        if (pendingEmail) {
            const normalizedEmail = pendingEmail.toLowerCase().trim();
            await db.query(
                `INSERT INTO invitations
                   (org_id, invitation_type, resource_id, invited_email, invited_by, expires_at)
                 VALUES ($1, 'share', $2, $3, $4, $5)
                 ON CONFLICT (invitation_type, resource_id, invited_email) WHERE status = 'pending'
                 DO UPDATE SET invited_at = now(), expires_at = $5`,
                [tenantId, grantId, normalizedEmail, issuedBy, expiresAt || null]
            );
            const sharerName = await inviteDelivery.inviterDisplayName(issuerSub, issuedBy);
            const delivery = await inviteDelivery.deliverInvite({
                email: normalizedEmail, inviterName: sharerName, invitationType: 'share', resourceId: grantId });
            return res.json({ pending: true, grantId, reused, ...deliveryFields(delivery) });
        }

        await shareAccess.grantShareAccess({ grant_type: 'node', root_node_id: rootNodeId, authz_model: 'legacy' }, { type: 'user', id: targetSub }, expiresAt || null);

        let targetEmail = null;
        try {
            const u = await clerkClient.users.getUser(targetSub);
            targetEmail = u.emailAddresses?.[0]?.emailAddress || null;
        } catch { /* non-fatal */ }

        await db.query(
            `INSERT INTO role_assignments
               (resource_type, resource_id, assignee_type, assignee_id, assignee_email, assigned_by, expires_at)
             SELECT 'grant', $1, 'user', $2, $3, $4, $5
             WHERE NOT EXISTS (
               SELECT 1 FROM role_assignments
               WHERE resource_type = 'grant' AND resource_id = $1
                 AND assignee_type = 'user' AND assignee_id = $2 AND status = 'active'
             )`,
            [grantId, targetSub, targetEmail, issuedBy, expiresAt || null]
        );
        await Promise.all([
            invalidateUserAccess(redis, [targetSub]),
            redis.incr(permVersionKey(tenantId)),
        ]);
        res.json({ grantId, reused, childNodeIds, privateNodeIds });
    } catch (err) {
        console.error('[/api/share/user]', err.message);
        sendSafeError(req, res, err);
    }
});

app.post('/api/share/group', authMiddleware, requireCapability('share', 'You cannot share from this account.'), shareAuthz.requireNodeShare(req => req.body && req.body.rootNodeId), async (req, res) => {
    const { rootNodeId, groupId, expiresAt, depthSelection = 5 } = req.body;
    if (!rootNodeId || !groupId) return res.status(400).json({ error: 'rootNodeId and groupId required' });
    const tenantId = req.headers['x-tenant-id'];
    const issuedBy = req.headers['x-user-id'];
    try {
        const bento = process.env.BENTO_SERVER_URL || 'http://localhost:8000';
        const bentoOidcToken = await getCloudRunToken(bento);
        const subtreeResp = await fetch(`${bento}/get_composition_subtree`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-tenant-id': tenantId,
                ...(bentoOidcToken ? { Authorization: bentoOidcToken } : {}),
            },
            body: JSON.stringify({ root_node_id: rootNodeId, max_depth: depthSelection }),
        });
        const subtree = subtreeResp.ok ? await subtreeResp.json() : { child_node_ids: [], private_node_ids: [] };
        const { child_node_ids: childNodeIds = [rootNodeId], private_node_ids: privateNodeIds = [] } = subtree;

        const { grantId, reused } = await findOrCreateGrant(
            issuedBy, rootNodeId, childNodeIds, 'node', expiresAt
        );

        await shareAccess.grantShareAccess({ grant_type: 'node', root_node_id: rootNodeId, authz_model: 'legacy' }, { type: 'group', id: groupId }, expiresAt || null);

        await db.query(
            `INSERT INTO role_assignments
               (resource_type, resource_id, assignee_type, assignee_id, assigned_by, expires_at)
             SELECT 'grant', $1, 'group', $2, $3, $4
             WHERE NOT EXISTS (
               SELECT 1 FROM role_assignments
               WHERE resource_type = 'grant' AND resource_id = $1
                 AND assignee_type = 'group' AND assignee_id = $2 AND status = 'active'
             )`,
            [grantId, groupId, issuedBy, expiresAt || null]
        );
        await redis.incr(permVersionKey(tenantId));
        res.json({ grantId, reused, childNodeIds, privateNodeIds });
    } catch (err) {
        console.error('[/api/share/group]', err.message);
        sendSafeError(req, res, err);
    }
});

// Grant-level revocation: removes access for ALL audience members atomically.
app.delete('/api/share/grants/:grant_id', authMiddleware, shareAuthz.requireGrantIssuer(), async (req, res) => {
    const { grant_id } = req.params;
    const tenantId  = req.headers['x-tenant-id'];
    const revokedBy = req.headers['x-user-id'] || 'unknown';
    try {
        const { rows: [grant] } = await db.query(
            `SELECT grant_type, root_node_id, child_node_ids, authz_model, access_node_ids FROM share_grants WHERE grant_id = $1 AND status = 'active'`,
            [grant_id]
        );
        if (!grant) return res.status(404).json({ error: 'Grant not found or already revoked' });

        const { rows: audience } = await db.query(
            `SELECT assignment_id, assignee_type, assignee_id FROM role_assignments
             WHERE resource_type = 'grant' AND resource_id = $1 AND status = 'active'`,
            [grant_id]
        );

        // N5: resolve who is affected BEFORE changing anything; if that fails, nothing has been revoked yet.
        let affected;
        try { affected = await affectedByAudience(db, audience.map(fromAssignment)); }
        catch (e) { console.error('[REVOKE] audience lookup failed, nothing changed:', e.message);
                    return res.status(503).json({ error: 'Could not revoke right now. Nothing was changed; please retry.' }); }
        let pending = false, cancelledInvites;
        const revokeRows = async q => {
            await q.query(
                `UPDATE role_assignments SET status = 'revoked', revoked_at = now(), revoked_by = $1
                 WHERE resource_type = 'grant' AND resource_id = $2`,
                [revokedBy, grant_id]
            );
            ({ rows: cancelledInvites } = await q.query(
                `UPDATE invitations SET status = 'cancelled'
                 WHERE invitation_type = 'share' AND resource_id = $1 AND status = 'pending'
                 RETURNING invited_email`,
                [grant_id]
            ));
            await q.query(
                `UPDATE share_grants SET status = 'revoked', revoked_at = now(), revoked_by = $1
                 WHERE grant_id = $2`,
                [revokedBy, grant_id]
            );
        };
        if (authzOutboxEnabled()) {
            // D-40 step 3: records and Permify deletes commit together; the relay applies the deletes now (retried if not).
            ({ pending } = await commitWithOutbox(revokeRows,
                shareAccess.revokeOps(grant, audience.map(fromAssignment), { ref: grant_id, by: revokedBy })));
        } else {
        // Revoke all Permify tuples for all audience × all nodes. Fail closed (S2-39): if any delete
        // fails, the grant stays active in share_grants (matching reality) and the caller sees an error.
        // Deletes are idempotent, so retrying the revoke is safe.
        const revokeFailures = await revokeAudienceAccess(audience, grant);
        if (revokeFailures > 0) {
            return res.status(502).json({ error: `Could not remove access in the authorization service (${revokeFailures} failed). The share is still active; please retry.` });
        }
        await revokeRows(db);
        }

        // Clean up Clerk allowlist for any cancelled pending invitations
        for (const { invited_email } of cancelledInvites) {
            removeFromClerkAllowlist(invited_email).catch(() => {});
        }

        // Bust caches for everyone who lost access: users, each member of a group audience, and the groups'
        // organizations (N5, 2026-12-10; until then group members kept their cached allowlist up to 300 s). Never throws.
        await invalidateAffected(redis, affected, { extraTenants: [tenantId] });
        // pending: the records say revoked and the deletes are queued; the relay is retrying them (D-40 outbox).
        res.status(pending ? 202 : 200).json({ revoked: true, audienceCount: audience.length,
            ...(pending ? { pending: true, message: 'Revoked. Removing access is being retried and will finish shortly.' } : {}) });
    } catch (err) {
        console.error('[DELETE /api/share/grants/:grant_id]', err.message);
        sendSafeError(req, res, err);
    }
});

// D-40 (security/share-records-authorization-and-expiry-design-2026-12-09.md §3.3): change a share's expiry
// (extend, shorten or clear); a date already passed ends access now. Same issuer check as revoke.
app.patch('/api/share/grants/:grant_id/expiry', authMiddleware, shareAuthz.requireGrantIssuer(), async (req, res) => {
    try {
        const expiresAt = req.body && Object.prototype.hasOwnProperty.call(req.body, 'expiresAt') ? req.body.expiresAt : undefined;
        if (expiresAt === undefined) return res.status(400).json({ error: 'expiresAt is required (ISO date, or null for no expiry)' });
        const r = await shareExpiry.changeExpiry({ kind: 'grant', id: req.params.grant_id, expiresAt, actor: req.headers['x-user-id'] });
        if (!r.ok) return res.status(r.status).json({ error: r.error });
        if (r.failed) return res.status(502).json({ error: 'Expiry saved, but removing access failed; it will be retried.', ...r });
        res.json(r);
    } catch (err) {
        console.error('[PATCH /api/share/grants/:grant_id/expiry]', err.message);
        sendSafeError(req, res, err);
    }
});
// D-40: change a guest link's expiry; only the link's owner.
app.patch('/api/share/graph-link/:linkId/expiry', authMiddleware, requireCapability('share', 'You cannot share from this account.'), async (req, res) => {
    try {
        const { rows: [link] } = await db.query('SELECT owner_sub FROM share_links WHERE link_id = $1 AND revoked_at IS NULL', [req.params.linkId]);
        if (!link || link.owner_sub !== req.headers['x-user-id']) return res.status(404).json({ error: 'Link not found' });
        const expiresAt = req.body && Object.prototype.hasOwnProperty.call(req.body, 'expiresAt') ? req.body.expiresAt : undefined;
        if (expiresAt === undefined) return res.status(400).json({ error: 'expiresAt is required (ISO date, or null for no expiry)' });
        const r = await shareExpiry.changeExpiry({ kind: 'link', id: req.params.linkId, expiresAt, actor: req.headers['x-user-id'] });
        if (!r.ok) return res.status(r.status).json({ error: r.error });
        res.json(r);
    } catch (err) {
        console.error('[PATCH /api/share/graph-link/:linkId/expiry]', err.message);
        sendSafeError(req, res, err);
    }
});
// D-40: on-demand expiry sweep (the scheduled run is scripts/sweep_expired_shares.js). Platform owner only (AP-27):
// it runs across organizations. ?apply=true removes access; default is a dry run listing what would be removed.
app.post('/api/admin/share-expiry/sweep', authMiddleware, async (req, res) => {
    if (!isOwner(req.headers['x-user-id'])) return res.status(404).json({ error: 'Not found' });
    try {
        res.json(await shareExpiry.sweep({ apply: req.query.apply === 'true', actor: req.headers['x-user-id'] }));
    } catch (err) {
        console.error('[POST /api/admin/share-expiry/sweep]', err.message);
        sendSafeError(req, res, err);
    }
});

// Per-audience revocation: removes one audience member's access while others retain theirs.
app.delete('/api/share/grants/:grant_id/audience/:assignment_id', authMiddleware, shareAuthz.requireGrantIssuer(), async (req, res) => {
    const { grant_id, assignment_id } = req.params;
    const tenantId  = req.headers['x-tenant-id'];
    const revokedBy = req.headers['x-user-id'] || 'unknown';
    try {
        const { rows: [assignment] } = await db.query(
            `SELECT assignee_type, assignee_id FROM role_assignments
             WHERE assignment_id = $1 AND resource_id = $2 AND resource_type = 'grant' AND status = 'active'`,
            [assignment_id, grant_id]
        );
        if (!assignment) return res.status(404).json({ error: 'Assignment not found' });

        const { rows: [grant] } = await db.query(
            `SELECT grant_type, root_node_id, child_node_ids, authz_model, access_node_ids FROM share_grants WHERE grant_id = $1`,
            [grant_id]
        );
        if (!grant) return res.status(404).json({ error: 'Grant not found' });
        let affected;   // N5: before any change (see the grant-level revoke)
        try { affected = await affectedByAudience(db, [fromAssignment(assignment)]); }
        catch (e) { console.error('[REVOKE] audience lookup failed, nothing changed:', e.message);
                    return res.status(503).json({ error: 'Could not revoke right now. Nothing was changed; please retry.' }); }
        const revokeRow = q => q.query(
            `UPDATE role_assignments SET status = 'revoked', revoked_at = now(), revoked_by = $1
             WHERE assignment_id = $2`,
            [revokedBy, assignment_id]
        );
        let pending = false;
        if (authzOutboxEnabled()) {   // D-40 step 3: record + Permify deletes in one transaction, applied now
            ({ pending } = await commitWithOutbox(revokeRow,
                shareAccess.revokeOps(grant, [fromAssignment(assignment)], { ref: assignment_id, by: revokedBy })));
        } else {
        const revokeFailures = await revokeAudienceAccess([assignment], grant);
        if (revokeFailures > 0) {
            return res.status(502).json({ error: `Could not remove access in the authorization service (${revokeFailures} failed). Access is unchanged; please retry.` });
        }
        await revokeRow(db);
        }

        // N5: each affected person's cache and every affected organization's version; never throws.
        await invalidateAffected(redis, affected, { extraTenants: [tenantId] });
        res.status(pending ? 202 : 200).json({ revoked: true,
            ...(pending ? { pending: true, message: 'Revoked. Removing access is being retried and will finish shortly.' } : {}) });
    } catch (err) {
        console.error('[DELETE /api/share/grants/:grant_id/audience/:assignment_id]', err.message);
        sendSafeError(req, res, err);
    }
});

app.get('/api/share/access/:node_id', authMiddleware, shareAuthz.requireNodeShare(req => req.params.node_id), async (req, res) => {
    const { node_id } = req.params;
    try {
        const access = await permify.listNodeAccess(node_id);
        res.json(access);
    } catch (err) {
        console.error('[/api/share/access]', err.message);
        sendSafeError(req, res, err);
    }
});

app.get('/api/share/history/:node_id', authMiddleware, shareAuthz.requireNodeShare(req => req.params.node_id), async (req, res) => {
    const { node_id } = req.params;
    try {
        const { rows } = await db.query(
            `SELECT grant_id, grant_type, depth_ui_selection,
                    child_node_ids, already_accessible_ids, private_node_ids, authz_model, access_node_ids,
                    issued_by, issued_at, expires_at, revoked_at, revoked_by, status
             FROM share_grants
             WHERE root_node_id = $1 OR $1 = ANY(access_node_ids)   -- D-42 R2: grants whose roots include the node
             ORDER BY issued_at DESC`,
            [node_id]
        );
        const active  = rows.filter(r => r.status === 'active');
        const revoked = rows.filter(r => r.status !== 'active');
        res.json({ active, revoked });
    } catch (err) {
        console.error('[/api/share/history]', err.message);
        sendSafeError(req, res, err);
    }
});

// Toggle is_private on a node (owner only). Permify attribute is the enforcement source.
// Toggle is_private on a node (owner only; same shared check as every share route, incl. the owner fallback).
// Privacy changes the access of every grant covering the node, so the whole audience's caches are invalidated (RA-2).
// SYSTEM and PUBLIC nodes are visible to everyone and the read path ignores is_private there (Invariant 9), so a privacy
// change on them would not be enforced: refused with 409 and a clear message instead of an unenforced setting.
app.patch('/api/nodes/:nodeId/privacy', authMiddleware, shareAuthz.requireNodeShare(req => req.params.nodeId, { everyoneVisibleError: PRIVACY_EVERYONE_VISIBLE_ERROR }), async (req, res) => {
    const { nodeId }    = req.params;
    const { is_private } = req.body || {};
    const tenantId = req.headers['x-tenant-id'];
    if (typeof is_private !== 'boolean') return res.status(400).json({ error: 'is_private (boolean) required' });
    try {
        // Resolve who is affected BEFORE the change; if that fails nothing has been changed.
        let affected;
        try {
            const audience = await privacyAudience({ db, permify, nodeId, userId: req.headers['x-user-id'] });
            affected = await affectedByAudience(db, audience);
        } catch (e) {
            // 409 with the fixed message from config/user_errors.json + a user_error event (alert: scripts/alerts.json)
            if (e.code === permify.ANCESTOR_DEPTH_EXCEEDED) return sendSafeError(req, res, e, { route: '/api/nodes/:nodeId/privacy' });
            console.error('[PRIVACY] audience lookup failed, nothing changed:', e.message);
            return res.status(503).json({ error: 'Could not change privacy right now. Nothing was changed; please retry.' });
        }
        await permify.writePrivacyAttribute(nodeId, is_private);
        const invalidated = await invalidateAffected(redis, affected, { extraTenants: [tenantId] });   // also bumps the tenant's perm version
        if (!invalidated) {
            console.error('[PRIVACY] cache invalidation failed after the change');
            return res.status(503).json({ error: 'Privacy was changed, but access caches could not be refreshed. Please retry.' });
        }
        res.json({ nodeId, is_private });
    } catch (err) {
        console.error('[/api/nodes/privacy]', err.message);
        sendSafeError(req, res, err);
    }
});

app.get('/api/user/resolve', authMiddleware, async (req, res) => {
    const { email } = req.query;
    if (!email) return res.status(400).json({ error: 'email required' });
    try {
        const users = await clerkClient.users.getUserList({ emailAddress: [email] });
        if (!users.data.length) return res.status(404).json({ error: 'No Cortex-Drive account found for that email' });
        const u = users.data[0];
        res.json({
            sub: u.id,
            email: u.emailAddresses[0]?.emailAddress,
            name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.emailAddresses[0]?.emailAddress,
        });
    } catch (err) {
        console.error('[/api/user/resolve]', err.message);
        sendSafeError(req, res, err);
    }
});

// ─── Custom Group Management ─────────────────────────────────────────────────

app.post('/api/groups', authMiddleware, requireCapability('manageGroups', 'Only members of an organization can create groups.'), async (req, res) => {
    const { name, slug, description } = req.body;
    const orgId    = req.headers['x-tenant-id'];
    const issuedBy = req.headers['x-user-id'];
    if (!name || !slug) return res.status(400).json({ error: 'name and slug required' });
    const cleanSlug = slug.toLowerCase().replace(/[^a-z0-9-]/g, '-');
    try {
        const { rows } = await db.query(
            `INSERT INTO groups (org_id, name, slug, description, created_by)
             VALUES ($1, $2, $3, $4, $5)
             RETURNING group_id, name, slug, created_at`,
            [orgId, name, cleanSlug, description || null, issuedBy]
        );
        res.status(201).json(rows[0]);
    } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: 'A group with that slug already exists in your org' });
        console.error('[POST /api/groups]', err.message);
        sendSafeError(req, res, err);
    }
});

app.get('/api/groups', authMiddleware, async (req, res) => {
    const orgId = req.headers['x-tenant-id'];
    try {
        const { rows } = await db.query(
            `SELECT g.group_id, g.name, g.slug, g.description, g.created_at,
                    COUNT(gm.user_sub)::int AS member_count
             FROM groups g
             LEFT JOIN group_members gm ON gm.group_id = g.group_id
             WHERE g.org_id = $1
             GROUP BY g.group_id
             ORDER BY g.name`,
            [orgId]
        );
        res.json(rows);
    } catch (err) {
        console.error('[GET /api/groups]', err.message);
        sendSafeError(req, res, err);
    }
});

app.get('/api/groups/:id', authMiddleware, async (req, res) => {
    const { id } = req.params;
    const orgId  = req.headers['x-tenant-id'];
    try {
        const { rows: [group] } = await db.query(
            `SELECT group_id, name, slug, description, created_at FROM groups WHERE group_id = $1 AND org_id = $2`,
            [id, orgId]
        );
        if (!group) return res.status(404).json({ error: 'Group not found' });
        const { rows: members } = await db.query(
            `SELECT user_sub, user_org_id, added_by, added_at FROM group_members WHERE group_id = $1 ORDER BY added_at`,
            [id]
        );
        // Enrich members with Clerk display info (best-effort batch)
        const enriched = await Promise.all(members.map(async m => {
            try {
                const u = await clerkClient.users.getUser(m.user_sub);
                return {
                    ...m,
                    display_name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || null,
                    email: u.emailAddresses?.[0]?.emailAddress || null,
                };
            } catch {
                return { ...m, display_name: null, email: null };
            }
        }));
        res.json({ ...group, members: enriched });
    } catch (err) {
        console.error('[GET /api/groups/:id]', err.message);
        sendSafeError(req, res, err);
    }
});

app.post('/api/groups/:id/members', authMiddleware, shareAuthz.requireGroupCreator(), async (req, res) => {
    const { id }    = req.params;
    const { userSub, userOrgId } = req.body;
    const addedBy  = req.headers['x-user-id'];
    const tenantId = req.headers['x-tenant-id'];
    if (!userSub) return res.status(400).json({ error: 'userSub required' });
    try {
        await db.query(
            `INSERT INTO group_members (group_id, user_sub, user_org_id, added_by)
             VALUES ($1, $2, $3, $4)
             ON CONFLICT (group_id, user_sub) DO NOTHING`,
            [id, userSub, userOrgId || null, addedBy]
        );
        if (permify.configured()) {
            await permify.addGroupMember(id, userSub);
        }
        await Promise.all([
            invalidateUserAccess(redis, [userSub]),
            redis.incr(permVersionKey(tenantId)),
        ]);
        res.status(201).json({ ok: true, groupId: id, userSub });
    } catch (err) {
        console.error('[POST /api/groups/:id/members]', err.message);
        sendSafeError(req, res, err);
    }
});

app.delete('/api/groups/:id/members/:sub', authMiddleware, shareAuthz.requireGroupCreator(), async (req, res) => {
    const { id, sub } = req.params;
    const tenantId    = req.headers['x-tenant-id'];
    try {
        // A3-M1: Permify exact delete first (throws → row kept, retry works), then the row; idempotent on retry.
        const { alreadyRemoved } = await removeGroupMemberAccess({ db, permify, groupId: id, userSub: sub });
        await Promise.all([
            invalidateUserAccess(redis, [sub]),
            redis.incr(permVersionKey(tenantId)),
        ]);
        res.json({ ok: true, alreadyRemoved });
    } catch (err) {
        console.error('[DELETE /api/groups/:id/members/:sub]', err.message);
        sendSafeError(req, res, err);
    }
});

// ─── Group Invitations ────────────────────────────────────────────────────────
// Unified invite endpoint: resolves email → adds directly if Clerk user exists,
// creates a pending group_invitation + sends email if not.

app.post('/api/groups/:id/invite', authMiddleware, shareAuthz.requireGroupCreator(), async (req, res) => {
    const { id } = req.params;
    const { email } = req.body;
    const orgId    = req.headers['x-tenant-id'];
    const addedBy  = req.headers['x-user-id'];
    const issuerSub = req.headers['x-raw-user-id'] || addedBy;
    if (!email) return res.status(400).json({ error: 'email required' });
    const normalizedEmail = email.toLowerCase().trim();

    try {
        // Verify group belongs to this org
        const { rows: [group] } = await db.query(
            `SELECT group_id, name FROM groups WHERE group_id = $1 AND org_id = $2`,
            [id, orgId]
        );
        if (!group) return res.status(404).json({ error: 'Group not found' });

        // Try to resolve the email in Clerk
        const clerkUsers = await clerkClient.users.getUserList({ emailAddress: [normalizedEmail] });
        if (clerkUsers.data.length > 0) {
            // User exists — add directly as a member
            const userSub = clerkUsers.data[0].id;
            await db.query(
                `INSERT INTO group_members (group_id, user_sub, user_org_id, added_by, email)
                 VALUES ($1, $2, $3, $4, $5)
                 ON CONFLICT (group_id, user_sub) DO NOTHING`,
                [id, userSub, orgId, addedBy, normalizedEmail]
            );
            if (permify.configured()) await permify.addGroupMember(id, userSub);
            await Promise.all([
                invalidateUserAccess(redis, [userSub]),
                redis.incr(permVersionKey(orgId)),
            ]);
            const u = clerkUsers.data[0];
            return res.status(201).json({
                added: true,
                member: {
                    user_sub: userSub,
                    email: normalizedEmail,
                    display_name: `${u.firstName || ''} ${u.lastName || ''}`.trim() || null,
                    added_at: new Date().toISOString(),
                },
            });
        }

        // User not in Clerk — create pending invitation
        const { rows: [inv] } = await db.query(
            `INSERT INTO invitations (org_id, invitation_type, resource_id, invited_email, invited_by)
             VALUES ($1, 'group', $2, $3, $4)
             ON CONFLICT (invitation_type, resource_id, invited_email) WHERE status = 'pending'
             DO UPDATE SET invited_at = now(), invited_by = $4
             RETURNING invitation_id, invited_at`,
            [orgId, id, normalizedEmail, addedBy]
        );

        const inviterName = await inviteDelivery.inviterDisplayName(issuerSub, addedBy);
        const delivery = await inviteDelivery.deliverInvite({
            email: normalizedEmail, inviterName, invitationType: 'group', resourceId: id });

        res.status(201).json({
            invited: true,
            ...deliveryFields(delivery),
            invitation: {
                invitation_id: inv.invitation_id,
                invited_email: normalizedEmail,
                invited_at: inv.invited_at,
                status: 'pending',
            },
        });
    } catch (err) {
        console.error('[POST /api/groups/:id/invite]', err.message);
        sendSafeError(req, res, err);
    }
});

// List pending invitations for a group
app.get('/api/groups/:id/invitations', authMiddleware, shareAuthz.requireGroupCreator(), async (req, res) => {
    const { id } = req.params;
    const orgId  = req.headers['x-tenant-id'];
    try {
        const { rows: [group] } = await db.query(
            `SELECT group_id FROM groups WHERE group_id = $1 AND org_id = $2`, [id, orgId]
        );
        if (!group) return res.status(404).json({ error: 'Group not found' });
        const { rows } = await db.query(
            `SELECT invitation_id, invited_email AS pending_email, invited_by, invited_at, status
             FROM invitations
             WHERE invitation_type = 'group' AND resource_id = $1 AND status = 'pending'
             ORDER BY invited_at DESC`,
            [id]
        );
        res.json(rows);
    } catch (err) {
        console.error('[GET /api/groups/:id/invitations]', err.message);
        sendSafeError(req, res, err);
    }
});

// Resend a group invitation email
app.post('/api/groups/:id/invitations/:inv_id/resend', authMiddleware, shareAuthz.requireGroupCreator(), async (req, res) => {
    const { id, inv_id } = req.params;
    const issuerSub = req.headers['x-raw-user-id'] || req.headers['x-user-id'];
    const orgId     = req.headers['x-tenant-id'];
    try {
        const { rows: [inv] } = await db.query(
            `SELECT i.invited_email AS pending_email, g.name AS group_name
             FROM invitations i
             JOIN groups g ON g.group_id::text = i.resource_id
             WHERE i.invitation_id = $1 AND i.resource_id = $2 AND g.org_id = $3
               AND i.invitation_type = 'group' AND i.status = 'pending'`,
            [inv_id, id, orgId]
        );
        if (!inv) return res.status(404).json({ error: 'Invitation not found' });

        const inviterName = await inviteDelivery.inviterDisplayName(issuerSub, issuerSub);
        const delivery = await inviteDelivery.deliverInvite({
            email: inv.pending_email, inviterName, invitationType: 'group', resourceId: id });
        if (!delivery.emailSent) return res.status(502).json({ error: INVITE_EMAIL_FAILED_ERROR, ...deliveryFields(delivery) });
        res.json({ ok: true, ...deliveryFields(delivery) });
    } catch (err) {
        console.error('[POST /api/groups/:id/invitations/:inv_id/resend]', err.message);
        sendSafeError(req, res, err);
    }
});

// Cancel a group invitation
app.delete('/api/groups/:id/invitations/:inv_id', authMiddleware, shareAuthz.requireGroupCreator(), async (req, res) => {
    const { id, inv_id } = req.params;
    const orgId = req.headers['x-tenant-id'];
    try {
        const { rows } = await db.query(
            `UPDATE invitations SET status = 'cancelled'
             WHERE invitation_id = $1 AND resource_id = $2 AND invitation_type = 'group'
               AND resource_id IN (SELECT group_id::text FROM groups WHERE org_id = $3)
             RETURNING invitation_id, invited_email`,
            [inv_id, id, orgId]
        );
        if (!rows.length) return res.status(404).json({ error: 'Invitation not found' });
        if (rows[0].invited_email) {
            removeFromClerkAllowlist(rows[0].invited_email).catch(() => {});
        }
        res.json({ ok: true });
    } catch (err) {
        console.error('[DELETE /api/groups/:id/invitations/:inv_id]', err.message);
        sendSafeError(req, res, err);
    }
});

// ─── Graph Island Sharing ─────────────────────────────────────────────────────

// Share all visible graph nodes with a user, group, or pending email.
// Uses findOrCreateGrant for dedup. Audience tracked in role_assignments.
// D-42 step 2: authorization runs in the route after classification (display-only ids never reach the engine).
app.post('/api/share/graph-island', authMiddleware, requireCapability('share', 'You cannot share from this account.'), async (req, res) => {
    const { targetSub, groupId, pendingEmail, expiresAt } = req.body;
    let { nodeIds } = req.body;
    const tenantId  = req.headers['x-tenant-id'];
    const issuedBy  = req.headers['x-user-id'];
    const issuerSub = req.headers['x-raw-user-id'] || issuedBy;

    if (!Array.isArray(nodeIds) || nodeIds.length === 0) {
        return res.status(400).json({ error: 'nodeIds (non-empty array) required' });
    }
    const recipientCount = [targetSub, groupId, pendingEmail].filter(Boolean).length;
    if (recipientCount !== 1) {
        return res.status(400).json({ error: 'Provide exactly one of targetSub, groupId, or pendingEmail' });
    }
    let selection;
    try { selection = await shareSelection.classify({ nodeIds, userId: issuedBy, tenantId }); }
    catch (err) { console.error('[/api/share/graph-island] classify:', err.message); return sendSafeError(req, res, err); }
    if (!selection.ok) {
        return res.status(selection.status).json({ error: selection.error,
            ...(selection.denied ? { denied: selection.denied } : {}), ...(selection.ignored ? { ignored_display_only: selection.ignored } : {}),
            ...(selection.count != null ? { count: selection.count, limit: selection.limit } : {}) });
    }
    nodeIds = selection.nodeIds;   // real organization items only

    try {
        const rootNodeId = nodeIds[0];
        const { grantId, reused } = await findOrCreateGrant(
            issuedBy, rootNodeId, nodeIds, 'graph_island', expiresAt
        );

        if (pendingEmail) {
            const normalizedEmail = pendingEmail.toLowerCase().trim();
            await db.query(
                `INSERT INTO invitations
                   (org_id, invitation_type, resource_id, invited_email, invited_by, expires_at)
                 VALUES ($1, 'share', $2, $3, $4, $5)
                 ON CONFLICT (invitation_type, resource_id, invited_email) WHERE status = 'pending'
                 DO UPDATE SET invited_at = now(), expires_at = $5`,
                [tenantId, grantId, normalizedEmail, issuedBy, expiresAt || null]
            );
            const sharerName = await inviteDelivery.inviterDisplayName(issuerSub, issuedBy);
            const delivery = await inviteDelivery.deliverInvite({
                email: normalizedEmail, inviterName: sharerName, invitationType: 'share', resourceId: grantId });
            return res.json({ pending: true, grantId, totalNodes: nodeIds.length, reused, ...deliveryFields(delivery) });
        }

        // Write Permify tuples for the new audience member
        await shareAccess.grantShareAccess({ grant_type: 'graph_island', root_node_id: rootNodeId, child_node_ids: nodeIds, authz_model: 'legacy' },
                                           targetSub ? { type: 'user', id: targetSub } : { type: 'group', id: groupId }, expiresAt || null);

        const assigneeType = targetSub ? 'user' : 'group';
        const assigneeId   = targetSub || groupId;
        let   assigneeEmail = null;
        if (targetSub) {
            try {
                const u = await clerkClient.users.getUser(targetSub);
                assigneeEmail = u.emailAddresses?.[0]?.emailAddress || null;
            } catch { /* non-fatal */ }
        }

        await db.query(
            `INSERT INTO role_assignments
               (resource_type, resource_id, assignee_type, assignee_id, assignee_email, assigned_by, expires_at)
             SELECT 'grant', $1, $2, $3, $4, $5, $6
             WHERE NOT EXISTS (
               SELECT 1 FROM role_assignments
               WHERE resource_type = 'grant' AND resource_id = $1
                 AND assignee_type = $2 AND assignee_id = $3 AND status = 'active'
             )`,
            [grantId, assigneeType, assigneeId, assigneeEmail, issuedBy, expiresAt || null]
        );
        await Promise.all([
            invalidateUserAccess(redis, [targetSub]),
            redis.incr(permVersionKey(tenantId)),
        ]);
        res.json({ grantId, totalNodes: nodeIds.length, reused });
    } catch (err) {
        console.error('[/api/share/graph-island]', err.message);
        sendSafeError(req, res, err);
    }
});

// --- Public Graph Links (Loom-style) ---

// Live graph-view links (unified shares phase 1, 2026-10-29; utils/share_links.js). A link is a Permify
// audience (share_link:<id>) with one tuple per root; its page reads the nodes live through the link's
// permissions. Until 2026-10-29 this stored a frozen copy of the graph in Cloud SQL (graph_share_links).
const graphLinkRequest = req => ({
    nodeIds: (req.body && req.body.nodeIds) || [], userId: req.headers['x-user-id'], tenantId: req.headers['x-tenant-id'],
});
const sendShareRefusal = (res, p) => res.status(p.status).json({
    error: p.error, ...(p.denied ? { denied: p.denied } : {}), ...(p.everyone_visible ? { everyone_visible: true } : {}),
    ...(Number.isInteger(p.excluded) ? { excluded: p.excluded } : {}),   // S3-7: organization/Private items left out
});
// What a share would include, before the sharer confirms (design §3).
app.post('/api/share/graph-link/preview', authMiddleware, requireCapability('share', 'You cannot share from this account.'), async (req, res) => {
    try {
        const p = await shareLinks.plan(graphLinkRequest(req));
        if (!p.ok) return sendShareRefusal(res, p);
        // S3-7: the dialog shows "N of M items are public and will be visible; K won't be included".
        res.json({ roots: p.grantRoots, totalNodes: p.totalNodes, dropped: p.dropped, publicCount: p.publicCount, excluded: p.excluded });
    } catch (err) {
        console.error('[/api/share/graph-link/preview]', err.message);
        res.status(err.status || 503).json({ error: 'Could not check what would be shared' });
    }
});
app.post('/api/share/graph-link', authMiddleware, requireCapability('share', 'You cannot share from this account.'), async (req, res) => {
    const { title, expiresAt, linkType, capabilities } = req.body || {};
    try {
        const r = await shareLinks.createGraphLink({ ...graphLinkRequest(req), title, expiresAt, linkType, capabilities });
        if (!r.ok) return sendShareRefusal(res, r);
        res.json({ shareUrl: r.shareUrl, linkId: r.linkId, roots: r.plan.roots.length, totalNodes: r.plan.totalNodes,
                   publicCount: r.plan.publicCount, excluded: r.plan.excluded });
    } catch (err) {
        console.error('[/api/share/graph-link POST]', err.message);
        res.status(err.status || 500).json({ error: 'Could not create the link' });
    }
});
// Public: anyone with the link (phase 1 keeps today's audience; link policies arrive in phase 4).
app.get('/api/share/graph-link/:token', guestLinkGuard.rateLimit, async (req, res) => {
    try {
        const r = await shareLinks.viewGraphLink(req.params.token);
        if (!r) return res.status(404).json({ error: 'Link not found or expired' });
        let ownerName = 'CortexDrive';
        try {
            const owner = await clerkClient.users.getUser(r.link.owner_sub);
            ownerName = `${owner.firstName || ''} ${owner.lastName || ''}`.trim() || ownerName;
        } catch {}
        res.json({
            // More layout ids than one read returns: the first 500 are shown and the page says more are not shown (B2).
            meta: { title: r.link.title, ownerName, createdAt: r.link.created_at, nodeCount: r.graph.nodes.length, live: true,
                    ...(r.graph.capped ? { capped: true } : {}),   // never a count: ids requested can include nodes this viewer may not see
                    linkType: r.link.link_type, capabilities: r.link.capabilities || {},
                    // Neo4j paused: this is the saved copy, as of capturedAt (design 2026-12-01 §5).
                    ...(r.paused ? { paused: true, capturedAt: r.capturedAt } : {}),
                    // A node link opens on its node with the details panel open (design §7b-1).
                    ...(r.link.link_type === LINK_TYPES.NODE ? { focusNodeId: (r.link.root_node_ids || [])[0] || (r.link.layout_node_ids || [])[0] } : {}) },
            nodes: r.graph.nodes,
            links: r.graph.links,
        });
    } catch (err) {
        if (isFatalToolError(err)) {   // paused and no saved copy yet: the sharer has been emailed (design §5)
            return res.status(503).json({ error: 'This shared graph is starting up. Please try again in a few minutes.', code: 'graph_unavailable' });
        }
        if (isNodeIdsLimit(err)) return res.status(413).json({ error: LINK_TOO_LARGE_MESSAGE, code: 'too_many_nodes' });
        console.error('[/api/share/graph-link/:token]', err.message);
        res.status(500).json({ error: 'Failed to load graph' });
    }
});
// Node details on a link page, through the LINK's permissions (not the viewer's own).
app.post('/api/share/graph-link/:token/node_details', guestLinkGuard.rateLimit, async (req, res) => {
    try {
        const link = res.locals.guestLink || await shareLinks.resolveToken(req.params.token);   // the guard already verified it
        if (!link) return res.status(404).json({ error: 'Link not found or expired' });
        const b = req.body || {};
        if ((b.node_id != null && typeof b.node_id !== 'string') || (b.node_name != null && typeof b.node_name !== 'string')) {
            return res.status(400).json({ error: 'node_id and node_name must be text' });
        }
        // Guest L1: with "explore further" off, only nodes in the link's view and their direct neighbours; a name-only
        // request is resolved to an id inside the view. Paused graph: only the saved copy answers (never fail open).
        const access = await shareLinks.authorizeNodeDetails(link, { nodeId: b.node_id, nodeName: b.node_name });
        if (access.saved) return res.json([access.saved]);
        if (!access.ok) return res.status(access.status).json({ error: access.error || DETAILS_UNAVAILABLE_ERROR });
        const detailNodeId = access.nodeId || b.node_id;
        const bentoOidcToken = await getCloudRunToken(bentoServerUrl);
        const bentoResponse = await fetchWithColdStartRetry(`${bentoServerUrl}/get_node_details`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-tenant-id': link.org_id,
                'x-user-id': shareLinks.linkPrincipal(link.link_id),
                ...(bentoOidcToken ? { Authorization: bentoOidcToken } : {}),
            },
            // visible_node_ids: the nodes on screen, for the panel summary. Not trusted: Bento keeps only
            // ids the link's permissions can open (design 2026-11-03 §3.3).
            body: JSON.stringify({ node_id: detailNodeId, node_name: b.node_name,
                                   visible_node_ids: guestLinkGuard.capVisibleIds(b.visible_node_ids) }),
        }, { label: '/api/share/graph-link/node_details' });
        if (!bentoResponse.ok) {
            const text = await bentoResponse.text();
            let parsed = null; try { parsed = JSON.parse(text); } catch {}
            if (isGraphUnavailableResult(parsed)) {   // Neo4j paused: the saved card, if there is one (design §5)
                const saved = await shareLinks.savedDetails(link, detailNodeId);
                if (saved) return res.json([saved]);
                return res.status(503).json({ error: 'Details will be available shortly.', code: 'graph_unavailable' });
            }
            // Never relay Bento's text to an anonymous viewer: it can carry internal error detail (security review M1).
            console.warn(`[SHARE-LINK] node_details upstream ${bentoResponse.status} link=${link.link_id}: ${String(text).slice(0, 300)}`);
            return res.status(bentoResponse.status === 404 ? 404 : 502).json({ error: DETAILS_UNAVAILABLE_ERROR });
        }
        const details = await bentoResponse.json();
        // A grouper (Category / Company) lists its items, so the panel is never empty (S2-100 B).
        try {
            const members = await shareLinks.groupMembers(link, detailNodeId);
            // Bento returns the details as a one-item list; the members belong on that item (a property on the
            // array itself would be dropped by JSON).
            const target = Array.isArray(details) ? details[0] : details;
            if (members.length && target && typeof target === 'object' && !target.error) target.members = members;
        } catch (e) { console.warn('[/api/share/graph-link/node_details] members:', e.message); }
        res.json(details);
    } catch (err) {
        console.error('[/api/share/graph-link/node_details]', err.message);
        res.status(500).json({ error: 'Failed to load node details' });
    }
});
// Is the live graph back? Polled by the link page while it shows the saved copy (design 2026-12-01 §5).
app.get('/api/share/graph-link/:token/status', guestLinkGuard.rateLimit, async (req, res) => {
    try {
        const r = await shareLinks.linkStatus(req.params.token);
        if (!r) return res.status(404).json({ error: 'Link not found or expired' });
        res.json(r);
    } catch (err) {
        console.error('[/api/share/graph-link/status]', err.message);
        res.status(500).json({ error: 'Could not check the link' });
    }
});
// Double-click expand on a link page (S2-100 C): one hop, as the link, only if the link allows it; rate-limited.
app.post('/api/share/graph-link/:token/expand', guestLinkGuard.rateLimit, async (req, res) => {
    try {
        const nodeId = req.body && req.body.node_id;
        if (typeof nodeId !== 'string' || !nodeId.trim()) return res.status(400).json({ error: 'node_id is required' });   // fail loudly (M-15)
        const r = await shareLinks.expandNode(req.params.token, nodeId);
        if (!r.ok) return res.status(r.status).json({ error: r.error });
        res.json(r.graph);
    } catch (err) {
        if (isFatalToolError(err)) return res.status(503).json({ error: 'The graph is starting up; please try again shortly.', code: 'graph_unavailable' });
        if (isNodeIdsLimit(err)) return res.status(413).json({ error: LINK_TOO_LARGE_MESSAGE, code: 'too_many_nodes' });
        console.error('[/api/share/graph-link/expand]', err.message);
        res.status(500).json({ error: 'Could not expand this node' });
    }
});
// "Shared with me" (unified shares phase 2, utils/received_shares.js): what this user has received,
// checked live against their own permissions, with deterministic suggested questions. Every signed-in
// user; guests have no account to receive shares.
const { createReceivedShares, InvalidSeenTimeError } = require('./utils/received_shares');
const receivedShares = createReceivedShares({
    db,
    redis,   // the "N new" badge count is cached per user under a key carrying perm_gen (utils/received_shares.js)
    bento: {
        nodesByIds: (nodeIds, tenantId, principalId) => bentoNodesByIds('received_shares', nodeIds, tenantId, principalId),
        // Open: the live reach of a grant's roots as the CALLER (shared-with-me design 2026-12-11).
        sharedView: (rootIds, tenantId, principalId) => bentoPost('/shared_view', tenantId, { root_ids: rootIds }, principalId),
    },
    userName: async sub => {
        const u = await clerkClient.users.getUser(sub);
        return `${u.firstName || ''} ${u.lastName || ''}`.trim() || u.emailAddresses?.[0]?.emailAddress || '';
    },
});
// Steward review of transferred content (S2-50 §3b): routes (the module is created with the other services above).
function transferRoute(handler) {
    return async (req, res) => {
        if (req.guestAuth === true) return res.status(403).json({ error: 'Not available for guest links' });
        try {
            res.json(await handler(req.headers['x-user-id'], req));
        } catch (err) {
            if (err instanceof TransferError) return res.status(err.status).json({ error: err.message });
            if (isNodeIdsLimit(err)) return res.status(413).json({ error: TOO_MANY_NODES_MESSAGE, code: 'too_many_nodes' });
            console.error(`[TRANSFER] ${req.method} ${req.path} failed:`, err.message);
            res.status(500).json({ error: 'Could not complete that. Nothing was changed if this was a delete that failed before it started; refresh to see the current state.' });
        }
    };
}
app.get('/api/transfers', authMiddleware, transferRoute(userSub => transfers.list(userSub)));
app.get('/api/transfers/:id/items', authMiddleware, transferRoute((userSub, req) => transfers.items(userSub, req.params.id)));
app.get('/api/transfers/:id/graph', authMiddleware, transferRoute((userSub, req) =>
    transfers.graph(userSub, req.params.id, typeof req.query.source === 'string' && req.query.source ? req.query.source : null)));
app.post('/api/transfers/:id/keep', authMiddleware, transferRoute((userSub, req) =>
    transfers.keep(userSub, req.params.id, Array.isArray(req.body && req.body.source_ids) ? req.body.source_ids : null)));
app.post('/api/transfers/:id/delete', authMiddleware, transferRoute((userSub, req) =>
    transfers.remove(userSub, req.params.id, req.body && req.body.source_ids, { confirm: Boolean(req.body && req.body.confirm === true) })));
app.post('/api/transfers/:id/purge-history', authMiddleware, transferRoute((userSub, req) =>
    transfers.purgeHistory(userSub, req.params.id, { confirm: Boolean(req.body && req.body.confirm === true) })));

// People you can remove (S2-50 build 2b, design §5 step 2): members of your organization (owner / org admin) and the
// outside people you shared with. Names from people_directory; ids only otherwise. Never anyone protected or yourself.
app.get('/api/people', authMiddleware, async (req, res) => {
    if (req.guestAuth === true) return res.status(403).json({ error: 'Not available for guest links' });
    try {
        const me = req.headers['x-user-id'];
        const tenantId = req.headers['x-tenant-id'];
        const caps = capabilitiesFor(principalFromRequest(req, isOwner));
        const members = caps.admin && tenantId ? (await permify.listOrgRelations(tenantId)).map(r => r.userId) : [];
        const { rows: collab } = await db.query(
            `SELECT DISTINCT ra.assignee_id AS id FROM role_assignments ra
               JOIN share_grants sg ON ra.resource_type = 'grant' AND ra.resource_id = sg.grant_id::text
              WHERE sg.issued_by = $1 AND sg.status = 'active' AND ra.status = 'active' AND ra.assignee_type = 'user'
             UNION SELECT gm.user_sub FROM group_members gm JOIN groups g ON g.group_id = gm.group_id WHERE g.created_by = $1`, [me]);
        const memberSet = new Set(members);
        const ids = [...new Set([...members, ...collab.map(r => r.id)])]
            .filter(id => id && id !== me && !isProtectedFromOffboarding(id, process.env));
        const { rows: names } = ids.length ? await db.query('SELECT user_sub, display_name FROM people_directory WHERE user_sub = ANY($1)', [ids]) : { rows: [] };
        const nameOf = new Map(names.map(n => [n.user_sub, n.display_name]));
        res.json(ids.map(id => ({ userSub: id, name: nameOf.get(id) || null, kind: memberSet.has(id) ? 'member' : 'collaborator' })));
    } catch (err) {
        console.error('[/api/people]', err.message);
        res.status(503).json({ error: 'Could not load people' });
    }
});
function removeRoute(handler) {
    return async (req, res) => {
        if (req.guestAuth === true) return res.status(403).json({ error: 'Not available for guest links' });
        try {
            res.json(await handler(req.headers['x-user-id'], req.headers['x-tenant-id'], req.params.userSub, req.body && req.body.confirm === true));
        } catch (err) {
            if (err instanceof RemoveError) return res.status(err.status).json({ error: err.message });
            console.error(`[REMOVE-PERSON] ${req.path} failed:`, err.message);
            res.status(500).json({ error: 'Could not remove this person. Refresh to see what changed, then retry.' });
        }
    };
}
// confirm:false (or absent) → preview counts only; confirm:true → do it.
app.post('/api/people/:userSub/remove-member', authMiddleware, requireCapability('admin', 'Only an organization admin can remove members.'),
    removeRoute((me, tenantId, target, confirm) => confirm ? removePerson.removeMember(me, tenantId, target) : removePerson.previewMember(me, tenantId, target)));
app.post('/api/people/:userSub/remove-collaborator', authMiddleware, requireCapability('share', 'You cannot share from this account.'),
    removeRoute((me, _tenantId, target, confirm) => confirm ? removePerson.removeCollaborator(me, target) : removePerson.previewCollaborator(me, target)));


// "This is me" (design 2026-12-15 §3.2b, D-68): the user's own link only; identity from gateway headers (AP-23), never the body.
// Guest links are refused. An unknown, invisible or ineligible node gets the same 403.
async function personLinkContext(req) {
    const userId = req.headers['x-user-id'];
    const tenantId = req.headers['x-tenant-id'];
    const { allowedIds } = await resolveAndCachePermissions(userId, tenantId);
    const lookups = buildRoutingLookups(await entityCatalogStore.getCatalog(routingTenantFor(req.headers['x-user-type'], tenantId)),
                                        { isOwner: isOwner(userId), allowedIds, userId });
    return { userSub: userId, orgId: tenantId, lookups, viewer: { userId, isOwner: isOwner(userId) } };
}
const personLinkLimiter = require('./utils/rate_limit').createResilientLimiter({ redis });
const PERSON_LINK_CFG = require('./config/user_person_link.json');
function personLinkRoute(handler) {
    return async (req, res) => {
        if (req.guestAuth === true) return res.status(403).json({ error: 'Not available for guest links' });
        const { allowed } = await personLinkLimiter.hit(`ratelimit:person_link:${req.headers['x-user-id']}`, PERSON_LINK_CFG.rate_limit_per_minute);
        if (!allowed) return res.status(429).json({ error: PERSON_LINK_CFG.rate_limited_text });
        try {
            res.json(await handler(await personLinkContext(req), req));
        } catch (err) {
            if (err instanceof LinkError) return res.status(err.status).json({ error: err.message });
            console.error(`[/api/me/person] ${req.method} failed:`, err.message);
            res.status(503).json({ error: PERSON_LINK_CFG.unavailable_text });
        }
    };
}
app.get('/api/me/person/search', authMiddleware, requireCapability('linkProfile', 'You cannot link a profile from this account.'), personLinkRoute((ctx, req) => userPersonLink.search({ q: req.query.q, lookups: ctx.lookups, viewer: ctx.viewer }).then(results => ({ results }))));
app.get('/api/me/person', authMiddleware, personLinkRoute(ctx => userPersonLink.get(ctx)));
app.put('/api/me/person', authMiddleware, requireCapability('linkProfile', 'You cannot link a profile from this account.'), personLinkRoute((ctx, req) => userPersonLink.set({ ...ctx, nodeId: req.body && req.body.node_id })));
// Removal is always allowed to any signed-in non-guest (AP-31: a grant's removal is never gated by the capability that gates the grant).
app.delete('/api/me/person', authMiddleware, personLinkRoute(ctx => userPersonLink.clear(ctx)));

// Starter questions under the empty chat (S2-102 §3.3): built from the titles this user can open (AP-30), no LLM.
// ?page=N is "More ideas". Guest links have no chat box.
app.get('/api/suggestions/starters', authMiddleware, async (req, res) => {
    if (req.guestAuth === true) return res.json({ questions: [] });
    try {
        const userId = req.headers['x-user-id'];
        const tenantId = req.headers['x-tenant-id'];
        const { allowedIds } = await resolveAndCachePermissions(userId, tenantId);
        const lookups = buildRoutingLookups(await entityCatalogStore.getCatalog(routingTenantFor(req.headers['x-user-type'], tenantId)),
                                            { isOwner: isOwner(userId), allowedIds, userId });
        const page = Number.parseInt(req.query.page, 10) || 0;
        res.json({ questions: starterQuestions(lookups, { userId, page }), page, pages: STARTER_PAGES });
    } catch (err) {
        console.error('[/api/suggestions/starters]', err.message);
        res.status(503).json({ error: 'Could not load suggested questions' });
    }
});
// Shared-with-me routes: always uncached (no /query cache entry, no HTTP cache), so a revoke, expiry or group removal
// shows on the next request. Identity comes only from the gateway-assigned headers (AP-23); the only body field read is the seen
// route's `upTo` timestamp.
const noStore = (req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); };
app.get('/api/share/received', authMiddleware, noStore, async (req, res) => {
    if (req.guestAuth === true) return res.json([]);
    try {
        res.json(await receivedShares.list({ userId: req.headers['x-user-id'], tenantId: req.headers['x-tenant-id'] }));
    } catch (err) {
        if (isNodeIdsLimit(err)) return res.status(413).json({ error: TOO_MANY_NODES_MESSAGE, code: 'too_many_nodes' });
        console.error('[/api/share/received]', err.message);
        res.status(503).json({ error: 'Could not load what was shared with you' });
    }
});
// The "N new" badge: {new, total}. Guests have no account to receive shares.
app.get('/api/share/received/summary', authMiddleware, noStore, async (req, res) => {
    if (req.guestAuth === true) return res.json({ new: 0, total: 0 });
    try {
        res.json(await receivedShares.summary({ userId: req.headers['x-user-id'], tenantId: req.headers['x-tenant-id'] }));
    } catch (err) {
        console.error('[/api/share/received/summary]', err.message);
        res.status(503).json({ error: 'Could not load the shared-with-me count' });
    }
});
// Opening the "Shared with me" tab clears the badge (what the page showed, up to `upTo`). The user is the verified caller only.
app.post('/api/share/received/seen', authMiddleware, noStore, async (req, res) => {
    if (req.guestAuth === true) return res.status(404).json({ error: 'Not found' });
    try {
        // The only thing read from the body is a timestamp (the newest arrival the page showed); the user is the verified caller.
        const upTo = req.body && req.body.upTo !== undefined ? req.body.upTo : null;
        await receivedShares.markSeen({ userId: req.headers['x-user-id'], tenantId: req.headers['x-tenant-id'], upTo });
        res.json({ ok: true });
    } catch (err) {
        if (err instanceof InvalidSeenTimeError) {
            console.warn(`[/api/share/received/seen] refused: ${err.message}`);
            return res.status(400).json({ error: 'upTo must be an ISO timestamp' });
        }
        console.error('[/api/share/received/seen]', err.message);
        res.status(503).json({ error: 'Could not save that' });
    }
});
// Open one received share: its LIVE items under the caller's own permissions. Every refusal is the same neutral 404.
app.get('/api/share/received/:grantId/view', authMiddleware, noStore, async (req, res) => {
    if (req.guestAuth === true) return res.status(404).json({ error: 'This share is not available' });
    try {
        const v = await receivedShares.view({ userId: req.headers['x-user-id'], tenantId: req.headers['x-tenant-id'], grantId: req.params.grantId });
        if (!v) return res.status(404).json({ error: 'This share is not available' });
        res.json(v);
    } catch (err) {
        if (isFatalToolError(err)) return res.status(503).json({ error: 'The graph is starting up; please try again shortly.', code: 'graph_unavailable' });
        if (isNodeIdsLimit(err)) return res.status(413).json({ error: TOO_MANY_NODES_MESSAGE, code: 'too_many_nodes' });
        console.error('[/api/share/received/:grantId/view]', err.message);
        res.status(500).json({ error: 'Could not open this share' });
    }
});
app.get('/api/share/graph-links', authMiddleware, async (req, res) => {
    try {
        res.json(await shareLinks.listLinks(req.headers['x-user-id'], { nodeId: req.query.nodeId || null }));
    } catch (err) {
        console.error('[/api/share/graph-links]', err.message);
        res.status(err.status || 500).json({ error: 'Could not list links' });
    }
});
app.delete('/api/share/graph-link/:linkId', authMiddleware, async (req, res) => {
    try {
        const ok = await shareLinks.revokeLink(req.params.linkId, req.headers['x-user-id']);
        if (!ok) return res.status(404).json({ error: 'Link not found' });
        res.json({ ok: true });
    } catch (err) {
        console.error('[/api/share/graph-link DELETE]', err.message);
        res.status(500).json({ error: 'Could not revoke the link' });
    }
});




// List all active grants issued by the current user — grouped shape (one grant, N audience rows).
app.get('/api/share/grants', authMiddleware, async (req, res) => {
    const issuedBy = req.headers['x-user-id'];
    try {
        const { rows: grants } = await db.query(
            `SELECT sg.grant_id, sg.root_node_id, sg.grant_type, sg.authz_model, sg.access_node_ids,
                    array_length(sg.child_node_ids, 1) AS node_count,
                    sg.issued_at, sg.expires_at, sg.status
             FROM share_grants sg
             WHERE sg.issued_by = $1 AND sg.status = 'active'
             ORDER BY sg.issued_at DESC`,
            [issuedBy]
        );

        if (grants.length === 0) return res.json([]);

        const grantIds = grants.map(g => g.grant_id);

        const { rows: audience } = await db.query(
            `SELECT ra.assignment_id, ra.resource_id AS grant_id,
                    ra.assignee_type, ra.assignee_id, ra.assignee_email, ra.status,
                    ra.assigned_at, ra.expires_at,
                    g.name AS group_name,
                    (SELECT COUNT(user_sub)::int FROM group_members WHERE group_id::text = ra.assignee_id) AS member_count
             FROM role_assignments ra
             LEFT JOIN groups g ON ra.assignee_type = 'group' AND g.group_id::text = ra.assignee_id
             WHERE ra.resource_type = 'grant' AND ra.resource_id = ANY($1) AND ra.status = 'active'`,
            [grantIds]
        );

        const { rows: pendingInv } = await db.query(
            `SELECT invitation_id, resource_id AS grant_id,
                    invited_email, invited_at, expires_at
             FROM invitations
             WHERE invitation_type = 'share' AND resource_id = ANY($1) AND status = 'pending'`,
            [grantIds]
        );

        const audienceByGrant = {};
        for (const row of audience) {
            if (!audienceByGrant[row.grant_id]) audienceByGrant[row.grant_id] = [];
            audienceByGrant[row.grant_id].push(row);
        }
        const pendingByGrant = {};
        for (const row of pendingInv) {
            if (!pendingByGrant[row.grant_id]) pendingByGrant[row.grant_id] = [];
            pendingByGrant[row.grant_id].push(row);
        }

        const result = grants.map(g => ({
            ...g,
            audience:        audienceByGrant[g.grant_id] || [],
            pending_audience: pendingByGrant[g.grant_id]  || [],
        }));

        res.json(result);
    } catch (err) {
        console.error('[GET /api/share/grants]', err.message);
        sendSafeError(req, res, err);
    }
});

// List all pending invites issued by the current user (reads from pending_invites view)
app.get('/api/share/pending', authMiddleware, async (req, res) => {
    const issuedBy = req.headers['x-user-id'];
    try {
        const { rows } = await db.query(
            `SELECT invitation_id,
                    invitation_type        AS record_type,
                    invitation_id::text    AS id,
                    CASE WHEN invitation_type = 'share' THEN resource_id ELSE NULL END AS grant_id,
                    invitation_id::text    AS invitation_id_col,
                    CASE WHEN invitation_type = 'group' THEN resource_id ELSE NULL END AS group_id,
                    group_name,
                    invited_email          AS pending_email,
                    invited_at             AS issued_at,
                    expires_at,
                    grant_type,
                    node_count,
                    email_status,
                    email_last_attempt_at
             FROM pending_invites
             WHERE invited_by = $1
             ORDER BY invited_at DESC`,
            [issuedBy]
        );
        res.json(rows);
    } catch (err) {
        console.error('[GET /api/share/pending]', err.message);
        sendSafeError(req, res, err);
    }
});

// Resend invite email for a pending share invitation
app.post('/api/share/resend-invite/:grant_id', authMiddleware, shareAuthz.requireGrantIssuer(), async (req, res) => {
    const { grant_id } = req.params;
    const issuerSub = req.headers['x-raw-user-id'] || req.headers['x-user-id'];
    const issuedBy  = req.headers['x-user-id'];
    try {
        const { rows } = await db.query(
            `SELECT i.invited_email, sg.grant_type, sg.child_node_ids, sg.authz_model, sg.access_node_ids
             FROM invitations i
             JOIN share_grants sg ON sg.grant_id::text = i.resource_id
             WHERE i.resource_id = $1 AND i.invitation_type = 'share'
               AND i.status = 'pending' AND i.invited_by = $2
             LIMIT 1`,
            [grant_id, issuedBy]
        );
        if (!rows.length) return res.status(404).json({ error: 'Pending invitation not found' });
        const { invited_email, grant_type, child_node_ids } = rows[0];

        const sharerName = await inviteDelivery.inviterDisplayName(issuerSub, issuerSub);
        const delivery = await inviteDelivery.deliverInvite({
            email: invited_email, inviterName: sharerName, invitationType: 'share', resourceId: grant_id });
        if (!delivery.emailSent) return res.status(502).json({ error: INVITE_EMAIL_FAILED_ERROR, ...deliveryFields(delivery) });
        res.json({ ok: true, ...deliveryFields(delivery) });
    } catch (err) {
        console.error('[POST /api/share/resend-invite]', err.message);
        sendSafeError(req, res, err);
    }
});

// Cancel a pending share invitation
app.delete('/api/share/cancel-invite/:grant_id', authMiddleware, shareAuthz.requireGrantIssuer(), async (req, res) => {
    const { grant_id } = req.params;
    const issuedBy = req.headers['x-user-id'];
    try {
        const { rows } = await db.query(
            `UPDATE invitations SET status = 'cancelled'
             WHERE resource_id = $1 AND invitation_type = 'share'
               AND status = 'pending' AND invited_by = $2
             RETURNING invitation_id, invited_email`,
            [grant_id, issuedBy]
        );
        if (!rows.length) return res.status(404).json({ error: 'Pending invitation not found or already resolved' });
        for (const { invited_email } of rows) {
            removeFromClerkAllowlist(invited_email).catch(() => {});
        }
        res.json({ ok: true });
    } catch (err) {
        console.error('[DELETE /api/share/cancel-invite]', err.message);
        sendSafeError(req, res, err);
    }
});

// --- LLM Orchestration Section ---

// MCP transport (2026-11-12). 'http' (default): one stateless POST per tool call to MCP_HTTP_PATH, so Cloud Run can send it
// to any MCP instance. 'sse' (fallback, MCP_TRANSPORT=sse): the old GET /sse + POST /messages handshake, which hangs
// 60 s whenever the POST lands on a different instance than the stream (404 "Could not find session").
// MCP_HTTP_PATH mirrors src/mcp_server/domain_registry.py MCP_HTTP_PATH.
const MCP_HTTP_PATH = '/mcp';
const MCP_TRANSPORT = (process.env.MCP_TRANSPORT || 'http').toLowerCase();
const MCP_CALL_TIMEOUT_MS = 60000;
const MCP_INVALID_JSON_PREVIEW_CHARS = 100;

// A tool result that is not JSON is wrapped as an in-band error so the caller never crashes on a SyntaxError.
function mcpInvalidJsonResult(toolCallId, raw) {
    return {
        jsonrpc: "2.0",
        id: toolCallId,
        result: {
            content: [{ type: "text", text: JSON.stringify({ error: `Backend returned invalid JSON: ${raw.substring(0, MCP_INVALID_JSON_PREVIEW_CHARS)}...` }) }]
        }
    };
}

async function callMcpToolHttp(mcpHeaders, toolName, toolArgs, toolCallId) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MCP_CALL_TIMEOUT_MS);
    try {
        const res = await fetch(`${mcpServerUrl}${MCP_HTTP_PATH}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'Accept': 'application/json, text/event-stream', ...mcpHeaders },
            body: JSON.stringify({ jsonrpc: "2.0", id: toolCallId, method: "tools/call", params: { name: toolName, arguments: toolArgs } }),
            signal: controller.signal,
        });
        const raw = await res.text();
        if (!res.ok) throw new Error(`MCP ${toolName} returned HTTP ${res.status}: ${raw.substring(0, MCP_INVALID_JSON_PREVIEW_CHARS)}`);
        try {
            const msg = JSON.parse(raw);
            console.log(`[GATEWAY] SUCCESS: Received tool result for ${toolName}`);
            return msg;
        } catch (e) {
            console.error("[GATEWAY] Error parsing tool result JSON:", e.message);
            return mcpInvalidJsonResult(toolCallId, raw);
        }
    } catch (err) {
        if (err.name === 'AbortError') throw new Error(`Orchestration timeout calling ${toolName} after ${MCP_CALL_TIMEOUT_MS / 1000}s`);
        throw err;
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Every MCP tool call goes through here. A Neo4j outage comes back in-band ({"error_code": "graph_unavailable"}, MCP
 * expert_tools) and is raised as GraphUnavailableError, so no path turns an outage into "No data found" (S2-90).
 */
async function callMcpTool(...args) {
    const mcp = await callMcpToolRaw(...args);
    const text = mcp && mcp.result && mcp.result.content && mcp.result.content[0] && mcp.result.content[0].text;
    if (typeof text === 'string' && text.includes('"error_code"')) {
        let parsed = null;
        try { parsed = JSON.parse(text); } catch { /* not JSON: an ordinary result */ }
        if (isGraphUnavailableResult(parsed)) throw new GraphUnavailableError(String(parsed.error || '').slice(0, 200));
    }
    return mcp;
}

async function callMcpToolRaw(tenantId, toolName, toolArgs, userId = '', schemaReadable = false, reqHeaders = {}) {
    console.log(`[GATEWAY] Calling MCP tool ${toolName} for tenant ${tenantId}, user ${userId} (${MCP_TRANSPORT})`);

    const toolCallId = Math.floor(Math.random() * 1000000);
    const initId = Math.floor(Math.random() * 1000000);

    // MCP server resolves allowed_ids from Redis directly — no x-allowed-ids header needed.
    const oidcToken = await getCloudRunToken(mcpServerUrl);
    const mcpHeaders = {
        "x-tenant-id": tenantId,
        "x-user-id": userId,
        "x-schema-readable": schemaReadable ? "true" : "false",
        "x-user-type": reqHeaders['x-user-type'] || '',
        "x-guest-share-anchor": reqHeaders['x-guest-share-anchor'] || '',
        ...(oidcToken ? { "Authorization": oidcToken } : {}),
    };

    if (MCP_TRANSPORT !== 'sse') return callMcpToolHttp(mcpHeaders, toolName, toolArgs, toolCallId);

    // SSE fallback. The stream is aborted on every exit (result, timeout, error) so no MCP session is left open.
    const sseAbort = new AbortController();
    const sseResponse = await fetch(`${mcpServerUrl}/sse`, { headers: mcpHeaders, signal: sseAbort.signal });

    if (!sseResponse.ok) {
        throw new Error(`Failed to connect to SSE: ${sseResponse.statusText}`);
    }

    return new Promise(async (resolve, reject) => {
        let absoluteEndpoint = null;
        let initialized = false;
        let buffer = '';
        const decoder = new TextDecoder();

        // 60 second timeout for the entire orchestration step
        const timeout = setTimeout(() => {
            sseAbort.abort();
            reject(new Error(`Orchestration timeout calling ${toolName} after ${MCP_CALL_TIMEOUT_MS / 1000}s`));
        }, MCP_CALL_TIMEOUT_MS);

        const postJson = async (url, body) => {
            const res = await fetch(url, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...mcpHeaders },
                body: JSON.stringify(body)
            });
            return res;
        };

        try {
            console.log(`[GATEWAY] SSE Connection established.`);
            for await (const chunk of sseResponse.body) {
                buffer += decoder.decode(chunk, { stream: true });
                
                let lines = buffer.split(/\r?\n/);
                buffer = lines.pop(); // Keep partial line

                for (let i = 0; i < lines.length; i++) {
                    const line = lines[i];
                    
                    if (line.startsWith('event: endpoint')) {
                        // The data: line should be either the next line or still in the buffer
                        let dataLine = lines[i + 1] || buffer;
                        if (dataLine && dataLine.startsWith('data: ')) {
                            const relative = dataLine.replace('data: ', '').trim();
                            absoluteEndpoint = `${new URL(mcpServerUrl).origin}${relative.startsWith('/') ? '' : '/'}${relative}`;
                            console.log(`[GATEWAY] Discovered endpoint: ${absoluteEndpoint}. Initializing...`);
                            
                            await postJson(absoluteEndpoint, {
                                jsonrpc: "2.0",
                                id: initId,
                                method: "initialize",
                                params: {
                                    protocolVersion: "2024-11-05",
                                    capabilities: {},
                                    clientInfo: { name: "Cortex-Gateway", version: "1.0.0" }
                                }
                            });
                        }
                    }

                    if (line.startsWith('data: ') && line.includes(`"id":${initId}`)) {
                        console.log(`[GATEWAY] MCP Initialized response received. Sending notification.`);
                        initialized = true;
                        
                        // Send notifications/initialized
                        await postJson(absoluteEndpoint, {
                            jsonrpc: "2.0",
                            method: "notifications/initialized"
                        });

                        console.log(`[GATEWAY] Handshake complete. Calling tool: ${toolName}`);
                        // Send actual tool call
                        await postJson(absoluteEndpoint, {
                            jsonrpc: "2.0",
                            id: toolCallId,
                            method: "tools/call",
                            params: {
                                name: toolName,
                                arguments: toolArgs
                            }
                        });
                    }

                    if (line.startsWith('data: ') && (line.includes(`"id":${toolCallId}`) || (line.includes(`"result"`) && line.includes(`"id":${toolCallId}`)))) {
                        const jsonStr = line.replace('data: ', '').trim();
                        try {
                            const msg = JSON.parse(jsonStr);
                            console.log(`[GATEWAY] SUCCESS: Received tool result for ${toolName}`);
                            clearTimeout(timeout);
                            resolve(msg);
                            return; 
                        } catch (e) {
                            console.error("[GATEWAY] Error parsing tool result JSON:", e.message);
                            // If we fail to parse, it might be a raw string error. 
                            // Wrap it so the UI doesn't crash on SyntaxError.
                            clearTimeout(timeout);
                            resolve(mcpInvalidJsonResult(toolCallId, jsonStr));
                            return;
                        }
                    }
                }
            }
        } catch (err) {
            clearTimeout(timeout);
            if (!sseAbort.signal.aborted) console.error(`[GATEWAY] Orchestration Error for ${toolName}:`, err.message);
            reject(err);
        }
    });
}

const mcpToolsDefinitions = [
    // Phase B M5: offered only when ENABLE_DOCUMENT_DOMAIN is on, never to guests (utils/tool_policy.js).
    {
        type: "function",
        function: {
            name: "search_document_blocks",
            description: "Search the passages of ingested documents (PDF, DOCX, PPTX). Returns evidence blocks, each with its text, page, section and a citation (source name, version date, page, cite_url). Use for any question about what a document says. Cite every document fact with its citation; never construct a link yourself.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string", description: "The question to answer from document passages." },
                    top_k: { type: "integer", description: "Maximum passages (default and maximum 8)." }
                },
                required: ["question"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "get_context",
            description: "Gets the context for how to use & access podcast episode data. Always run this first.",
            parameters: { type: "object", properties: {}, required: [] }
        }
    },
    {
        type: "function",
        function: {
            name: "get_tool_statistics",
            description: "Get statistics about episodes in the database (total episodes, topics, chunks, etc.).",
            parameters: { type: "object", properties: {}, required: [] }
        }
    },
    {
        type: "function",
        function: {
            name: "find_episodes_by_people",
            description: "Search for episodes that feature specific people (hosts, guests, or listeners).",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string", description: "The name or partial name of the person to search for." }
                },
                required: ["question"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "find_episodes_by_concept",
            description: "Search for episodes that discuss specific concepts or ideas.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string" }
                },
                required: ["question"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "find_episodes_by_topic",
            description: "Search for episodes that contain specific topics or keywords.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string" }
                },
                required: ["question"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "find_episodes_by_technology",
            description: "Search for episodes that discuss specific technologies or tools.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string" }
                },
                required: ["question"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "find_episodes_by_reference",
            description: "Find episodes with reference links containing a specific string.",
            parameters: {
                type: "object",
                properties: {
                    reference_string: { type: "string" }
                },
                required: ["reference_string"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "find_episodes_by_mentions",
            description: "Find episodes mentioning a search term in their reference links.",
            parameters: {
                type: "object",
                properties: {
                    search_terms: { type: "string" }
                },
                required: ["search_terms"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "search_episodes_gds_by_question_tool",
            description: "Advanced semantic search combining vector search with Graph Data Science (GDS). Use this for any complex questions.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string" },
                    k: { type: "integer", default: 5 },
                    limit: { type: "integer", default: 10 }
                },
                required: ["question"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "search_episodes_by_question_tool",
            description: "Search for relevant episodes using vector similarity search on chunk embeddings. Returns actual transcript text (chunks). Use this for summarization, detailed questions, or specific quotes.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string" },
                    k: { type: "integer", default: 5 }
                },
                required: ["question"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "get_people_by_episode_tool",
            description: "Find all people (hosts, guests, etc.) associated with a specific episode. Use this when you have an episode and need to know who the guest or host is.",
            parameters: {
                type: "object",
                properties: {
                    episode_name: { type: "string" }
                },
                required: ["episode_name"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "hybrid_discovery_tool",
            description: "Advanced Native Hybrid Search (GraphRAG). Finds relevant chunks via vector search and automatically enriches them with Episode metadata and Participant names (Hosts/Guests) from the graph. Use this for general content questions.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string", description: "The semantic query or question to search for." },
                    k: { type: "integer", default: 5 }
                },
                required: ["question"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "get_node_details",
            description: "Fetch all properties and labels for a specific node by its 'name'. Use this to 'enrich' your knowledge of an entity once you have its name from a search.",
            parameters: {
                type: "object",
                properties: {
                    node_name: { type: "string", description: "The 'name' property of the node." }
                },
                required: ["node_name"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "search_enterprise_graph",
            description: "Search for entities across the Universal Enterprise Graph, explicitly crossing boundaries between domains (Podcast/Resume/Federated). Use this for broad technical discovery or background checks.",
            parameters: {
                type: "object",
                properties: {
                    keyword: { type: "string", description: "The search term to find across the graph (e.g., 'startup', 'Iceberg', 'Kafka')." },
                    // "document" is removed from this enum by toolsOfferedFor() unless ENABLE_DOCUMENT_DOMAIN (M5).
                    domain_intent: { type: "string", enum: ["all", "professional", "podcast", "website", "federated", "document"], default: "all", description: "The domain sandbox to search within." },
                    wants_visual_map: { type: "boolean", description: "Set to true if the user asks for a map, graph, overview, or visual landscape." }
                },
                required: ["keyword"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "get_cluster_context",
            description: "Fetch the semantic neighbors and relationships for a specific node to expand the graph view. Use this for DIRECTED AUTONOMY to proactively discover related context.",
            parameters: {
                type: "object",
                properties: {
                    node_name: { type: "string", description: "The 'name' property of the seed node." },
                    depth: { type: "integer", default: 1, description: "Traverse distance (1 or 2)." }
                },
                required: ["node_name"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "explore_graph_schema",
            description: "Introspect the Neo4j database to find exactly what Node Labels and Relationships exist. Call this tool whenever you don't know the exact schema needed to write a Cypher query.",
            parameters: {
                type: "object",
                properties: {}
            }
        }
    },
    {
        type: "function",
        function: {
            name: "get_episodes_with_cast",
            description: "List all available podcast episodes along with their hosts and guests. Use this for broad discovery of the podcast catalog and identifying participants.",
            parameters: { type: "object", properties: {}, required: [] }
        }
    },
    {
        type: "function",
        function: {
            name: "query_relevant_chunks_hybrid_tool",
            description: "High-Fidelity search for specific context or 'deep' knowledge within podcast transcripts. Use this when the user asks content questions (e.g. 'What did X say about Y?'). It combines keyword precision with conceptual depth.",
            parameters: {
                type: "object",
                properties: {
                    question: { type: "string", description: "The natural language question or topic to search for." },
                    top_k: { type: "integer", default: 10, description: "Number of candidate chunks to retrieve for fusion." }
                },
                required: ["question"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "connect_knowledge_on_demand",
            description: `Discover virtual cross-domain knowledge bridges for a specific node WITHOUT writing to Neo4j. Finds the shortest weighted path from the source node to each candidate node in the target domain — every relationship type is eligible (no relationship-type whitelist), so the source can be a ThoughtLeadership piece, a Company, a Person, a Project, etc. Path weight penalizes traversal through high-degree hub nodes, so prefer a specific, well-connected source (e.g. a ThoughtLeadership node from search_enterprise_graph) over a broad one (e.g. a Company) when one is available — the bridge is more likely to rank near the top of the results. source_node_name accepts a partial/paraphrased name (CONTAINS fallback), not just an exact match. If the user's question names a specific target (a project, system, or company by name — e.g. "...to the zero-trust architecture of Cortex-Drive"), pass that name as target_node_name so it's guaranteed to appear in the results even if it wouldn't otherwise rank near the top. Returns session-only ghost links rendered as GOLD DASHED connections in the graph.`,
            parameters: {
                type: "object",
                properties: {
                    source_node_name: { type: "string", description: "The name of the source node to find bridges from." },
                    source_node_id: { type: "string", description: "The node_id (UUID, preferred) or elementId of the source node (optional, use with source_node_name)." },
                    target_domain: { type: "string", enum: ["podcast", "professional", "all"], default: "all", description: "The domain to search for bridge targets in." },
                    min_anchors: { type: "integer", default: 1, description: "Accepted for backward compatibility; no longer used (bridges are single weighted paths, not anchor-count matches)." },
                    limit: { type: "integer", default: BRIDGE_DEFAULT_LIMIT, description: `Max number of bridge targets to return. Default ${BRIDGE_DEFAULT_LIMIT} (env-var configurable), capped at ${BRIDGE_MAX_LIMIT}.` },
                    target_node_name: { type: "string", description: "If the user's question names a specific target node (a project, system, or company by name), pass its name here so it's guaranteed to be included in the results." }
                },
                required: ["source_node_name"]
            }
        }
    },
    {
        type: "function",
        function: {
            name: "infer_context_on_demand",
            description: `Explain WHY a node matters by reciting its structural position in the graph — which relationships it participates in, the named entities on the other end (with types and dates), and how central it is. Use when a node has no authored narrative or description, or when the user asks "why does this matter", "why did this come up", "what is this connected to". Returns FACTS ONLY, no interpretation: cite context_summary and phrase it naturally, but state nothing not present in the result. Reads only — writes nothing to Neo4j and renders nothing new on the graph. Distinct from connect_knowledge_on_demand: that tool answers cross-domain "how does A relate to B" (multi-hop, gold dashed bridge lines); this tool answers single-node "what is A and why is it here" (1-hop, renders nothing new).`,
            parameters: {
                type: "object",
                properties: {
                    node_name: { type: "string", description: "The name of the node to explain." },
                    node_id:   { type: "string", description: "The node_id or element_id of the node (optional, use with node_name)." },
                    query_context: { type: "string", description: "The user's original question, verbatim." }
                },
                required: ["node_name"]
            }
        }
    }
];

/**
 * HR Security Policy: Whitelist of labels safe for Guest/Trial traversal.
 */
const HR_SAFE_LABELS = [
    'Category', 'Project', 'Role', 'Hackathon', 'ThoughtLeadership', 
    'Achievement', 'Outcome', 'Company', 'Person', 'Education', 
    'Certification', 'OpenSource', 'SocialLearning', 'Publication'
];

/**
 * Guest turns (req.guestAuth, set only by gateway code; dormant until chat over links, phase 4) get the
 * guest security prompt. The prompt is guidance only: the binding guest restriction is the tool allowlist in
 * utils/tool_policy.js (S2-20). Replaces a securityMiddleware that was never mounted on any route
 * and keyed on 'trial-user' instead of the guest identity.
 */
function securityPromptFor(req) {
    return req.guestAuth === true ? "\n" + gatewaySecurityPrompt : '';
}

// --- Conversation History Endpoints ---
// Private to the creating user — gated by a plain user_sub match, not routed through
// Permify (this is personal chat transcript data, not a shareable knowledge-graph node).
// Delete is soft delete (status='deleted' + deleted_at), matching share_grants/
// role_assignments/invitations elsewhere in this schema. See migration 008 and
// documents/architecture/security-and-auth-architecture-diagram-2026-07-27.md.

/**
 * Best-effort persistence of one chat turn. Never throws into the caller — a Cloud SQL
 * write failure must not prevent the chat response from reaching the user. Call without
 * awaiting; callers attach a .catch() for logging only.
 */
// A5-M1: utils/conversation_persist.js inserts messages only into a conversation owned by the caller (user, org, active).
const { persistConversationTurn } = require('./utils/conversation_persist').createConversationPersister({ db });

app.get('/api/conversations', authMiddleware, async (req, res) => {
    const tenantId = req.headers['x-tenant-id'];
    const userId = req.headers['x-user-id'];
    try {
        const { rows } = await db.query(
            `SELECT c.conversation_id, c.title, c.updated_at,
                    (SELECT COUNT(*) FROM conversation_messages m WHERE m.conversation_id = c.conversation_id)::int AS message_count,
                    (SELECT m.content FROM conversation_messages m
                     WHERE m.conversation_id = c.conversation_id AND m.role = 'user'
                     ORDER BY m.created_at DESC LIMIT 1) AS last_question
             FROM conversations c
             WHERE c.user_sub = $1 AND c.org_id = $2 AND c.status = 'active'
             ORDER BY c.updated_at DESC`,
            [userId, tenantId]
        );
        res.json(rows);
    } catch (err) {
        console.error('[/api/conversations]', err.message);
        sendSafeError(req, res, err);
    }
});

app.get('/api/conversations/:id', authMiddleware, async (req, res) => {
    const userId = req.headers['x-user-id'];
    try {
        const { rows: convRows } = await db.query(
            `SELECT conversation_id, title, domain_signal, latest_graph_snapshot, created_at, updated_at
             FROM conversations
             WHERE conversation_id = $1 AND user_sub = $2 AND status = 'active'`,
            [req.params.id, userId]
        );
        if (convRows.length === 0) return res.status(404).json({ error: 'Conversation not found' });

        const { rows: messages } = await db.query(
            `SELECT role, content, created_at
             FROM conversation_messages
             WHERE conversation_id = $1
             ORDER BY created_at ASC`,
            [req.params.id]
        );
        res.json({ ...convRows[0], messages });
    } catch (err) {
        console.error('[/api/conversations/:id]', err.message);
        sendSafeError(req, res, err);
    }
});

app.delete('/api/conversations/:id', authMiddleware, async (req, res) => {
    const userId = req.headers['x-user-id'];
    try {
        const { rows } = await db.query(
            `UPDATE conversations SET status = 'deleted', deleted_at = now()
             WHERE conversation_id = $1 AND user_sub = $2 AND status = 'active'
             RETURNING org_id`,
            [req.params.id, userId]
        );
        if (rows.length === 0) return res.status(404).json({ error: 'Conversation not found' });
        // Owner decision 2026-12-04 (answer-cache design §2.8): deleting a conversation also removes the cached answer
        // it produced. Best effort: a cache error is logged, the delete still succeeds (the TTL is the backstop).
        let cacheEntriesRemoved = 0;
        try {
            const { rows: messages } = await db.query(
                `SELECT role, content FROM conversation_messages WHERE conversation_id = $1 ORDER BY created_at ASC`,
                [req.params.id]);
            // Every routing tag the asker could have been cached under (a kill switch flip must not revive a deleted answer).
            const keys = (await Promise.all(ROUTING_CFG_TAGS.map(routingCfg =>
                queryCache.keysForConversation({ tenantId: rows[0].org_id, userId, messages, routingCfg })))).flat();
            cacheEntriesRemoved = await queryCache.del(...keys);
        } catch (cacheErr) {
            console.warn(`${LOG_QUERY_CACHE} conversation delete: cache entries not removed:`, cacheErr.message);
        }
        res.json({ ok: true, cache_entries_removed: cacheEntriesRemoved });
    } catch (err) {
        console.error('[/api/conversations/:id delete]', err.message);
        sendSafeError(req, res, err);
    }
});

// One question-answering route (2026-11-13): the old GET /sse chat endpoint was removed. It was a second copy of the
// tool loop without domain classification (Invariant 8), "No data found" enforcement (AP-25) or the code-written
// answers, and the UI never sent questions to it. Streaming is done by /query itself (text/event-stream for cross
// mode) and /api/bridges/stream. tests/verify_wording_grounding.js fails if a second tool loop appears.

// --- Cross-domain bridge-context helpers for the /query orchestration loop ---
// Extracted 2026-08-29, named per the 2026-08-26 code-quality audit finding — the
// 2026-08-24/25 query-routing fix added this logic directly inline in the already-large
// /query handler instead of as named helpers. Scoped to this feature's own code, not a
// decomposition of the pre-existing handler as a whole (a larger, separate effort).

// Bridge context (added 2026-08-24) — only resolved when domainSignal is cross_domain via
// the classifier's Phase B (bridge-entity match), not the existing regex-triggered
// cross_domain path (named-target "how did X influence Y" questions). Kept separate so
// classifyDomain()'s own contract is untouched — see
// website-domain-cross-domain-routing-design-2026-08-24.md §2.3.
function resolveBridgeContext(domainSignal, question, routingLookups) {
    const bridgeContext = domainSignal === 'cross_domain' ? getBridgeContext(question, routingLookups) : null;
    if (bridgeContext) {
        console.log(`[QUERY] bridge_entity="${bridgeContext.bridge_entity}" candidate_domains=${bridgeContext.candidate_domains}`);
    }
    return bridgeContext;
}

// Same flag Python's domain_registry.ENABLE_SEMANTIC_CANDIDATE_SEARCH reads (plain OS env var,
// shared across both processes) — kept in lockstep so "flag off" is a single, honest guarantee:
// pre-Phase-2 behavior, prompt included, not just retrieval behavior. Without this, the citation
// block would be added to every cross_domain response regardless of the flag, breaking the
// byte-identical-when-disabled claim the rest of Phase 2 relies on for its regression story.
const SEMANTIC_CANDIDATE_SEARCH_ENABLED = (process.env.ENABLE_SEMANTIC_CANDIDATE_SEARCH || '').toLowerCase() === 'true';

function buildCrossDomainInstruction(bridgeContext) {
    return bridgeContext
        ? gatewayCrossDomainBridgePrompt
            .replace(/\{bridge_entity\}/g, bridgeContext.bridge_entity)
            .replace('{candidate_domains_joined}', bridgeContext.candidate_domains.join(' and '))
            .replace('{domain_1}', bridgeContext.candidate_domains[0])
            .replace('{domain_2}', bridgeContext.candidate_domains[1])
        : gatewayCrossDomainTier7Prompt;
}

/**
 * Dedicated, single-purpose call that appends a <citations> block to an already-finished
 * cross_domain answer. Mirrors buildQ2WriterCall's isolation principle above.
 *
 * SUPERSEDES an earlier approach (2026-09-08) that appended the citation instruction onto the
 * main orchestration loop's system prompt (buildCrossDomainInstruction, when the flag was on).
 * That was verified live, twice, to never produce a <citations> block — the instruction was one
 * paragraph competing against ~4,000+ tokens of unrelated rules in gateway_system_assistant.md,
 * and GPT-4o consistently deprioritized it even with a "MANDATORY" framing and a worked example.
 * The main-loop instruction has been removed entirely (see buildCrossDomainInstruction above) —
 * this isolated call is now the sole citation-generation mechanism, same pattern already proven
 * reliable for Q2 prose quality: a system prompt with nothing else in it for the model to weigh
 * the instruction against.
 *
 * Returns the citations block text (including <citations>...</citations> tags) or '' if the
 * model found nothing citable / the call failed — never throws, caller treats '' as a no-op.
 * auditResponseCitations() still runs on the result afterward — this call is a generator, not a
 * trusted source; the existing node-name backstop polices it exactly like any other citation.
 */
async function buildCitationWriterCall(answerText, nodeNames, openaiClient) {
    if (!answerText || nodeNames.size === 0) return '';
    try {
        const response = await withUsage(OPENAI_FEATURES.CITATION_WRITER, openaiClient.chat.completions.create({
            model: "gpt-4o",
            messages: [
                { role: "system", content: gatewayCitationWriterPrompt },
                {
                    role: "user",
                    content: `Response:\n${answerText}\n\nAvailable node names (cite only these, exact spelling):\n${[...nodeNames].join('\n')}`
                }
            ],
            max_tokens: 400,
            temperature: 0.2
        }));
        const block = response.choices[0].message.content?.trim() || '';
        console.log(`[QUERY] Citation writer call returned ${block.length} chars, hasCitationsTag=${block.includes('<citations>')}: ${block.slice(0, 200)}`);
        return block.includes('<citations>') ? block : '';
    } catch (e) {
        console.warn('[QUERY] Citation writer call failed:', e.message);
        return '';
    }
}

// Returns the corrective nudge message to push onto `messages` (and re-loop) when an
// entity-bridge cross_domain query hasn't yet searched all candidate domains, or null if
// nothing is missing / not applicable. Caller owns the push/continue and the MAX_LOOPS
// bound — this stays a pure constructor, no side effects on the loop.
function checkBridgeCompletion(domainSignal, bridgeContext, bridgeDomainsSearched, question) {
    if (domainSignal !== 'cross_domain' || !bridgeContext) return null;
    const missingDomains = bridgeContext.candidate_domains.filter(d => !bridgeDomainsSearched.has(d));
    if (missingDomains.length === 0) return null;
    console.log(`[QUERY] Bridge incomplete — missing domain(s): ${missingDomains.join(', ')}. Forcing another loop iteration.`);
    return gatewayBridgeCompletionNudgePrompt
        .replace('{missing_domains_joined}', missingDomains.join('" or "'))
        .replace('{question}', question)
        .replace('{searched_domains_joined}', bridgeContext.candidate_domains.filter(d => !missingDomains.includes(d)).join(', '));
}

// Bridge-source candidate injection (added 2026-09-14) — deterministic replacement for Tier 7
// Step a's prompt-only "call search_enterprise_graph(keyword='thought leadership', ...)"
// instruction. Live-confirmed 2026-09-12 the LLM can skip that step and fabricate a
// source_node_name instead (the Q2 "regression" report, root-caused to this, not a code
// defect — see documents/daily_logs/daily_log-2026-09-12.md). Runs BEFORE the LLM's first
// turn, not as a post-hoc nudge like checkBridgeCompletion above — there must be no window
// where the LLM has already attempted (and can fabricate) a bridge call. bridge_source_labels
// is config (domain_registry.py), not a literal keyword — see
// auth-derived-identity-and-bridge-source-config-design-2026-09-12.md §4. Mutates `messages`
// directly, matching this file's existing push/continue convention for injected turns.
async function injectBridgeSourceCandidates(domainSignal, bridgeContext, tenantId, userId, question, messages) {
    if (domainSignal !== 'cross_domain') return;
    // domainSignal === 'cross_domain' covers TWO unrelated mechanisms, distinguished by
    // bridgeContext: (1) the career/ThoughtLeadership bridge flow this function serves (Tier 7,
    // connect_knowledge_on_demand), where bridgeContext is null, and (2) the separate
    // website<->podcast entity-bridge flow (resolveBridgeContext/getBridgeContext, triggered by
    // a registered bridge_entity like "apache iceberg"), where bridgeContext is set. Found live
    // 2026-09-15: this function fired unconditionally, injecting an irrelevant "verified
    // ThoughtLeadership candidates" message into an Apache Iceberg entity-bridge query that has
    // nothing to do with career bridging — wasteful (an unneeded Cypher call every turn) and a
    // latent risk (a future LLM could act on the irrelevant injected context). Skip entirely when
    // bridgeContext is already set — that path never calls connect_knowledge_on_demand, so this
    // function has nothing to contribute there.
    if (bridgeContext) return;
    try {
        const enumMcp = await callMcpTool(tenantId, 'enumerate_bridge_sources', { domain: 'professional' }, userId, false, {});
        const enumText = enumMcp?.result?.content?.[0]?.text;
        if (!enumText) return;
        const parsed = JSON.parse(enumText);
        const names = (parsed.sources || []).map(s => s.name).filter(Boolean);
        if (names.length === 0) return;
        const injected = gatewayBridgeSourceCandidatesPrompt
            .replace('{candidate_names_joined}', names.map(n => `"${n}"`).join(', '))
            .replace('{question}', question);
        messages.push({ role: "user", content: injected });
        console.log(`[QUERY] Injected ${names.length} verified bridge-source candidate(s) before LLM turn`);
    } catch (e) {
        console.warn('[QUERY] Bridge-source candidate injection failed (non-fatal):', e.message);
    }
}

/**
 * /query response-cache invalidation — manual override for a stale answer.
 *   { question }      → drop the caller's own cached answer for that question (any signed-in user)
 *   { scope: 'all' }  → flush every cached answer in the caller's tenant (org admin only; e.g. after an outage)
 * Per-query bypass without deleting anything already exists: forceRefresh / the UI's ↻ button.
 * The cache lives in Redis, so both forms take effect on every gateway instance. Access and source changes no longer need
 * this: they change the key's version counters (utils/query_cache.js, D-32).
 */
app.post('/api/cache/invalidate', authMiddleware, async (req, res) => {
    const { question, scope } = req.body || {};
    const tenantId = req.headers['x-tenant-id'];
    try {
        if (scope === 'all') {
            if (req.guestAuth === true || req.headers['x-schema-readable'] !== 'true') {
                return res.status(403).send({ error: 'Flushing the whole cache requires an org admin.' });
            }
            const flushed = await queryCache.flushTenant(tenantId);
            console.log(`${LOG_QUERY_CACHE} tenant flush by admin — ${flushed} entries (tenant ${tenantId})`);
            return res.send({ flushed });
        }
        if (typeof question !== 'string' || !question.trim()) {
            return res.status(400).send({ error: "Provide 'question' (string) or scope: 'all'." });
        }
        // Same key as /query under the caller's current versions (design §2.6): the standalone-question entry.
        const keys = await Promise.all(ROUTING_CFG_TAGS.map(routingCfg =>
            queryCache.keyFor({ tenantId, userId: req.headers['x-user-id'] || 'trial-user', question, routingCfg })));
        if (keys.some(k => !k)) throw new Error('version counters unavailable');
        const deleted = await queryCache.del(...keys);
        console.log(`${LOG_QUERY_CACHE} invalidated — keys …${keys.map(shortCacheKey).join(",")} (deleted=${deleted})`);
        return res.send({ deleted });
    } catch (err) {
        console.error(`${LOG_QUERY_CACHE} invalidation failed:`, err.message);
        return res.status(503).send({ error: 'Cache store unavailable — nothing was invalidated.' });
    }
});

/**
 * Non-streaming Orchestration Endpoint
 * Used by the Dashboard for backward compatibility.
 */
app.post('/query', authMiddleware, openaiPause.guard, async (req, res) => {
    const { question, history, forceRefresh, conversationId, clarify_choice: clarifyChoice } = req.body;
    const tenantId = req.headers['x-tenant-id'];
    const userId = req.headers['x-user-id'] || 'trial-user';

    if (!question) return res.status(400).send({ error: "Missing 'question' in body" });
    // An over-long picked-people list is refused where the body is read, before cache and authorization (always, not only with routing v2).
    try { assertPicksWithinCap(clarifyChoice); } catch (e) { if (e instanceof PicksError) return res.status(e.status).json({ error: e.message }); throw e; }

    let isAborted = false;
    res.on('close', () => {
        // Only abort if the response hasn't been written yet — req.on('close') fires
        // prematurely when the HTTP client half-closes (sends FIN after request body)
        // while still waiting for the response. This guard prevents false aborts.
        if (!res.writableEnded) {
            console.log(`[QUERY] Client disconnected before response. Aborting orchestration...`);
            isAborted = true;
        }
    });

    try {
        console.log(`[QUERY] Starting orchestration for: ${question}`);

        // Cache lookup — keyed per tenant AND user (permission-scoped answers are never shared) and per version of
        // everything that decides what this user may see (utils/query_cache.js, D-32): a share, revoke, transfer or
        // source change makes older entries unreachable. A clarify choice (routing v2, design §4.5) is part of the key.
        // Only standalone questions use the cache (option B): a turn with history depends on its conversation.
        // cacheKey === null → this turn neither reads nor writes the cache.
        const cacheEligible = isCacheEligible({ history });
        const cacheKey = cacheEligible ? await queryCache.keyFor({ tenantId, userId, question, clarifyChoice,
                                                                 routingCfg: routingCfgFor(userId, { guest: req.guestAuth === true }) }) : null;
        if (!cacheEligible) console.log(`${LOG_QUERY_CACHE} skipped — turn has conversation history`);
        if (cacheKey && !forceRefresh) {
            const cached = await queryCache.get(cacheKey);
            if (cached) {
                console.log(`${LOG_QUERY_CACHE} hit — key …${shortCacheKey(cacheKey)}`);
                return res.send(cached);
            }
        }

        // Seed Redis permission cache — MCP server reads from Redis per tool call.
        const { allowedIds, permVersion: _queryPV } = await resolveAndCachePermissions(userId, tenantId);
        const accessScope = allowedIds !== null && allowedIds.length === 0 ? 'restricted' : 'normal';
        console.log(`[AUTHZ/QUERY] access_scope=${accessScope} allowed_ids_count=${allowedIds !== null ? allowedIds.length : 'legacy'} user=${userId}`);

        // confident=false means domain_signal is AP-21's safe-default fallback, not a genuine
        // match — used only to pick the LLM's tool-calling instruction below (universal
        // discovery vs. the strict per-domain requirement). domain_signal itself is still the
        // real, bounded value used everywhere else (graph-rendering domain guard, bridge
        // context, response payload) — unchanged. See
        // documents/architecture/universal-discovery-fallback-design-2026-09-18.md.
        // Names route only for sources this asker can open (S2-60 §8, AP-30).
        const routingTenant = routingTenantFor(req.headers['x-user-type'], tenantId);
        const routingLookups = buildRoutingLookups(await entityCatalogStore.getCatalog(routingTenant),
                                                   { isOwner: isOwner(userId), allowedIds, userId });
        // People picked in earlier clarifying questions: one helper for routing and bridge mode; an over-long list is a 400.
        let personPicks;
        try { personPicks = resolvePersonPicks(clarifyChoice, routingLookups); } catch (e) {
            if (e instanceof PicksError) return res.status(e.status).json({ error: e.message });
            throw e;
        }
        if (routingLookups.withheld) console.log(`[CLASSIFY] ${routingLookups.withheld} catalog name(s) withheld (not visible to this user)`);
        let { domain: domainSignal, confident: domainConfident } = await classifyDomain(question, openai, routingLookups);
        console.log(`[QUERY] domain_signal=${domainSignal} confident=${domainConfident}`);

        // Routing v2 (cross-domain design 2026-11-09 §4.1, §4.5), behind ROUTING_V2. Deterministic: no LLM. Clarify and
        // "no data" answer here without search or LLM; single/bridge replace today's signal; cross and plain discovery
        // keep today's routing until cross mode (step 4) and the §4.5 overview exist. A failed coverage check never
        // becomes "no data" (it falls back to today's routing).
        let routingV2 = null;
        const fullRoutingV2 = routingV2For(userId);
        if (fullRoutingV2 || earlyAnswersFor(userId)) {
            // Without full routing v2 only the simple answers are taken (S2-102 §3.4); any other mode keeps today's
            // routing. No coverage check then: the simple answers are pattern-detected, so nothing extra is called.
            // System One starts in parallel with routing v2 (latency = max, not sum); it never rejects.
            const useSystemOne = fullRoutingV2 && systemOneConfiguredFor(userId, { guest: req.guestAuth === true })
                && !hasConversationHistory(history) && !clarifyChoice && !isSmallTalk(question);
            const systemOnePending = useSystemOne
                ? Promise.resolve()   // a synchronous throw (e.g. in delexicalise) also becomes the v2 fallback
                    .then(() => systemOne.decide({ text: delexicalise(question, routingLookups).text },
                                                 { isOwner: isOwner(userId), userType: req.headers['x-user-type'],
                                                   budget: systemOneBudget }))
                    .catch(err => { console.warn('[SYSTEM1] fallback (wiring error):', err.message);
                                    return { source: 'fallback', action: 'fallback_v2', reason: 'error' }; })
                : null;
            let routed = await routeQuestion(question, routingLookups, fullRoutingV2 ? {
                coverage: terms => domainCoverage({ tenantId, userId, guestAnchor: req.headers['x-guest-share-anchor'] || '' }, terms),
                resolvedPersons: personPicks.names, resolvedNodeIds: personPicks.nodeIds,
                history,   // a person pronoun is resolved from the conversation (§4.5)
            } : {});
            if (systemOnePending) {
                const decision = await systemOnePending;
                const applied = applySystemOne(routed, decision);
                if (applied !== routed) console.log(`[SYSTEM1] route ${routed.mode} → ${applied.mode} (${applied.domains.join(',')})`);
                routed = applied;
            }
            if (fullRoutingV2 || EARLY_ANSWER_MODES.has(routed.mode)) routingV2 = routed;
        }
        if (routingV2) {
            console.log(`[ROUTING_V2] mode=${routingV2.mode} domains=${routingV2.domains.join(',')} subject=${routingV2.roles.subject.length} topics=${routingV2.roles.topic.length}${routingV2.no_data ? ' no_data' : ''}${routingV2.coverage_unavailable ? ' coverage_unavailable' : ''}`);
            const suggestions = EARLY_ANSWER_MODES.has(routingV2.mode)
                ? suggestedQuestions(routingLookups, { userId, excludeKinds: routingV2.mode === 'overview' ? ['overview'] : [] }) : [];
            let early = routingV2EarlyResponse(routingV2, domainSignal, { suggestions });
            if (!early && routingV2.mode === 'overview') {
                // §4.5 open discovery: an overview of what this user can see, written by code (no search, no LLM).
                let overview = { domains: [], recent_sources: [], recent_episodes: [] };
                try {
                    overview = await bentoOverview({ tenantId, userId, guestAnchor: req.headers['x-guest-share-anchor'] || '' });
                } catch (e) { console.warn('[ROUTING_V2] overview unavailable:', e.message); }
                early = { answer: overviewAnswer(overview, suggestions), raw_data: null, domain_signal: domainSignal,
                          routing: routingSummary(routingV2), suggestions };
            }
            if (early) {
                const gapKind = gapKindFor(routingV2);
                if (gapKind && routingV2.source === 'system_one') console.log(`[CONTENT_GAPS] kind=${gapKind} source=system_one`);   // column: follow-up (needs a migration)
                if (gapKind) contentGaps().record({ orgId: tenantId, userType: req.headers['x-user-type'], kind: gapKind,
                                                    question, topics: routingV2.roles.topic });
                persistConversationTurn({ tenantId, userId, conversationId, userContent: question, assistantContent: early.answer,
                                          domainSignal: early.domain_signal, graphSnapshot: null })
                    .catch(err => console.error('[CONV_HISTORY] persist failed (non-fatal):', err.message));
                return res.send(early);
            }
            if (routingV2.mode === 'single' || routingV2.mode === 'bridge') {
                domainSignal = routingV2.domain;
                domainConfident = true;
            }
            // Cross mode (design §4.2): each domain searched separately, merged, bridged; progress streamed when the
            // browser asks for text/event-stream (one request, one auth, one audit entry; §4.2 decision).
            if (routingV2.mode === 'cross') {
                const stream = String(req.headers.accept || '').includes('text/event-stream');
                if (stream) {
                    res.setHeader('Content-Type', 'text/event-stream');
                    res.setHeader('Cache-Control', 'no-cache');
                    res.setHeader('Connection', 'keep-alive');
                    res.flushHeaders();
                }
                const send = event => { if (stream && !isAborted) res.write(`data: ${JSON.stringify(event)}\n\n`); };
                const cross = await answerCrossMode({ req, question, history, routing: routingV2, tenantId, userId, accessScope, send });
                if (cross.payload.answer === NO_DATA_FOUND_ANSWER(question)) {
                    contentGaps().record({ orgId: tenantId, userType: req.headers['x-user-type'], kind: 'no_data', question,
                                           topics: routingV2.roles.topic });
                }
                if (cacheKey && cross.cacheable) await queryCache.set(cacheKey, cross.payload);
                persistConversationTurn({ tenantId, userId, conversationId, userContent: question,
                                          assistantContent: cross.payload.answer, domainSignal: 'cross_domain',
                                          graphSnapshot: cross.graph })
                    .catch(err => console.error('[CONV_HISTORY] persist failed (non-fatal):', err.message));
                if (stream) { send({ type: 'result', ...cross.payload }); return res.end(); }
                return res.send(cross.payload);
            }
            // Bridge mode without a model (design 2026-11-13 §4.2), behind BRIDGE_PLAN. Progress streamed per source.
            if (routingV2.mode === 'bridge' && req.guestAuth !== true && bridgePlanFor(BRIDGE_PLAN_MODE, isOwner(userId))) {   // guests never (AP-26: bridge mode calls tools outside the guest allowlist)
                const stream = String(req.headers.accept || '').includes('text/event-stream');
                let started = false;
                const send = event => {
                    if (!stream || isAborted) return;
                    if (!started) {
                        res.setHeader('Content-Type', 'text/event-stream');
                        res.setHeader('Cache-Control', 'no-cache');
                        res.setHeader('Connection', 'keep-alive');
                        res.flushHeaders();
                        started = true;
                    }
                    res.write(`data: ${JSON.stringify(event)}\n\n`);
                };
                const bridge = await answerBridgeMode({ req, question, routing: routingV2, routingLookups, clarifyChoice,
                                                        tenantId, userId, accessScope, send });
                if (bridge) {
                    if (cacheKey && bridge.cacheable) await queryCache.set(cacheKey, bridge.payload);
                    persistConversationTurn({ tenantId, userId, conversationId, userContent: question,
                                              assistantContent: bridge.payload.answer, domainSignal: 'cross_domain',
                                              graphSnapshot: bridge.graph })
                        .catch(err => console.error('[CONV_HISTORY] persist failed (non-fatal):', err.message));
                    if (started) { send({ type: 'result', ...bridge.payload }); return res.end(); }
                    return res.send(bridge.payload);
                }
                if (started) {
                    // No visible source after progress began (cannot happen: progress starts only with a plan). Close cleanly.
                    send({ type: 'result', answer: NO_DATA_FOUND_ANSWER(question), raw_data: null, domain_signal: 'cross_domain',
                           routing: routingSummary(routingV2), access_scope: accessScope });
                    return res.end();
                }
                logEvent(LOG_EVENTS.BRIDGE_PLAN_MODEL_FALLBACK, { reason: 'no_visible_source', user_type: req.headers['x-user-type'] });
            }
        }

        const bridgeContext = resolveBridgeContext(domainSignal, question, routingLookups);
        const crossDomainInstruction = buildCrossDomainInstruction(bridgeContext);

        // Low-confidence override (2026-09-18): when nothing actually matched and domain_signal
        // is just the safe default, the strict per-domain instruction below (e.g. "career" ->
        // domain_intent="professional" only) directly contradicts the system prompt's own Tier 3
        // (UNIVERSAL DISCOVERY) guidance for exactly this class of query — a broad topic with no
        // clear single domain. Explicitly tell the LLM to disregard the per-domain branch and
        // search everywhere instead, preserving the same grounding requirement (still must call
        // a tool) without wrongly narrowing the search scope.
        const lowConfidenceOverride = domainConfident ? '' :
            `NOTE: The domain classification above is a low-confidence safe default, not a genuine match for this query's topic — disregard the per-domain instruction below and instead treat this as universal discovery: you MUST call search_enterprise_graph(domain_intent="all", keyword=<specific topic from user query>) before answering. Early stop is NOT allowed here either — grounding is still required, just not restricted to one domain.\n`;

        const domainInstruction = gatewayDomainInstructionPrompt
            .replace('{domain_signal}', domainSignal)
            .replace('{low_confidence_override}', lowConfidenceOverride)
            .replace('{cross_domain_instruction}', crossDomainInstruction)
            + (domainSignal === 'document' ? '\n' + gatewayDocumentInstructionPrompt : '');

        const restrictionNote = accessScope === 'restricted'
            ? 'NOTE: This query is executing with restricted node access. If you cannot find data, explicitly state that access is unavailable. Do not synthesize from prior knowledge.\n\n'
            : '';
        const systemPrompt = restrictionNote + gatewaySystemPrompt.replace('{req_securityPrompt_replacement_token}', securityPromptFor(req)) + domainInstruction;
        let messages = [
            { role: "system", content: systemPrompt },
            ...(history || []),
            { role: "user", content: question }
        ];

        // Deterministic bridge-source enumeration — before the LLM's first turn, so it never
        // gets a chance to search for or fabricate a source name itself. See
        // injectBridgeSourceCandidates above.
        await injectBridgeSourceCandidates(domainSignal, bridgeContext, tenantId, userId, question, messages);

        let loopCount = 0;
        const MAX_LOOPS = 5;
        // Tools this turn may use (S2-20): guests get the read-only allowlist; raw query tools never.
        // Routing v2 single mode: only the routed domain's tools (utils/turn_grounding.js, validation 2026-11-12).
        const offeredTools = toolsForRoute(toolsOfferedFor({ isGuest: req.guestAuth === true }, mcpToolsDefinitions), routingV2);
        const offeredNames = offeredToolNames(offeredTools);

        // Set when any tool call in this turn fails/times out (see the catch around
        // callMcpTool below) OR returns an in-band {"error": ...} result (isToolErrorResult —
        // added 2026-09-29, the more common failure shape; see AP-22). A tool failure still
        // lets the LLM produce a natural-language apology as finalAnswer — that text is
        // non-empty, so without this flag it would be cached identically to a real grounded
        // answer and replayed to the same question for up to the query cache's TTL
        // (QUERY_CACHE_TTL_SECONDS) even after the underlying failure (e.g. Neo4j Aura
        // paused) recovers. Found live 2026-09-25: a Neo4j-pause-induced timeout answer kept
        // being served long after Neo4j resumed, until the gateway process was restarted to
        // clear the in-memory cache. Guards the cache write below instead of pattern-matching
        // the answer text, which would be fragile against prompt wording changes.
        let hadToolFailure = false;

        // Empty-evidence backstop (AP-25, Invariant 11): how many data-tool calls ran this turn,
        // and how many returned evidence the LLM could ground an answer in. If calls > 0 and
        // evidence === 0, the LLM's answer can only have come from training data.
        let dataToolCalls = 0;
        // Bridge chains found by connect_knowledge_on_demand this turn; the gateway writes "How these connect" from them
        // (utils/bridge_section.js, validation 1.3 2026-11-12), never the LLM.
        const turnBridges = [];
        // Bridge mode answers are written entirely by code (2026-11-13): notes from each bridge search, how many
        // searches returned a result, and whether one failed.
        const turnBridgeNotes = [];
        const turnGroupingIds = new Set();   // bridge targets the tool marked as grouping sections
        let bridgeSearches = 0;
        let bridgeSearchFailed = false;
        // Grounding guard (Invariant 11): a new, non-small-talk question must call a data tool first.
        const groundThisTurn = mustGround(question, history);
        let groundingEvidence = 0;
        // Phase B M5 (M5-7): documents cited this turn → stored with the cached answer, so revision-based
        // cache eviction (Flow 1 steps 2b/13c, planned) can be built later without changing the tool.
        const citedSources = new Map();

        // Accumulate graph data from ALL tool calls so every tool's nodes/links reach the UI.
        // Previously only the last tool's result was forwarded (Gap #1 fix).
        const accumulatedGraph = { nodes: [], links: [], virtual_links: [] };
        const seenNodeIds = new Set();
        const seenLinkKeys = new Set();
        const querySeenUrls = new Set(); // accumulate tool-result URLs for grounding audit (AP-15)
        let q2RankedNodes = null; // ranked node list captured from search_enterprise_graph for Q2 override
        let isTargetedCareer = false; // true when domainSignal=career but keyword ≠ "Sangeetha" (targeted lookup, not broad map)
        const targetedCareerKeywords = []; // the keywords those targeted searches used (centre of the curated graph)
        const bridgeDomainsSearched = new Set(); // domain_intent values actually searched via search_enterprise_graph, for the bridge auto-inject below

        const mergeGraphData = (parsed, sourceDomain) => {
            if (!parsed || typeof parsed !== 'object') return;
            const inNodes = parsed.nodes || (Array.isArray(parsed) ? parsed : []);
            const inLinks = parsed.links || [];
            const inVirtual = parsed.virtual_links || [];

            inNodes.forEach(n => {
                const id = n.element_id || n.id || n.name;
                if (id && !seenNodeIds.has(id)) {
                    seenNodeIds.add(id);
                    // Tags which domain_intent call produced this node — used by the
                    // entity-bridge VIRTUAL_BRIDGE construction below to tell apart a
                    // same-domain name coincidence from an actual cross-domain bridge.
                    // Undefined/absent for tool calls that don't pass a domain (harmless).
                    if (sourceDomain) n.__bridgeDomain = sourceDomain;
                    accumulatedGraph.nodes.push(n);
                }
            });
            [...inLinks, ...inVirtual].forEach(l => {
                const key = `${l.source}-${l.target}-${l.type || ''}`;
                if (l.source && l.target && !seenLinkKeys.has(key)) {
                    seenLinkKeys.add(key);
                    if (inVirtual.includes(l) || l.type === 'VIRTUAL_BRIDGE') {
                        accumulatedGraph.virtual_links.push(l);
                    } else {
                        accumulatedGraph.links.push(l);
                    }
                }
            });
        };

        while (loopCount < MAX_LOOPS && !isAborted) {
            loopCount++;

            const response = await withUsage(OPENAI_FEATURES.CHAT, openai.chat.completions.create({
                model: "gpt-4o",
                messages: messages,
                tools: offeredTools,
                tool_choice: toolChoiceFor(loopCount, groundThisTurn),
                temperature: ANSWER_TEMPERATURE,
            }));

            const assistantMessage = response.choices[0].message;
            messages.push(assistantMessage);

            if (assistantMessage.tool_calls && assistantMessage.tool_calls.length > 0) {
                for (const toolCall of assistantMessage.tool_calls) {
                    const toolName = toolCall.function.name;
                    if (!offeredNames.has(toolName)) {
                        console.warn(`[SECURITY] Refused tool not offered this turn: ${toolName} (guest=${req.guestAuth === true})`);
                        messages.push(refusedToolMessage(toolCall));
                        continue;
                    }
                    const toolArgs = JSON.parse(toolCall.function.arguments);

                    // Career domain: wants_visual_map=true returns backbone-only skeleton nodes
                    // (Category groupers), not Company/Role/Project content nodes. The Q2 writer
                    // needs content nodes; backbone visualization is handled by the auto-inject below.
                    if (domainSignal === 'career' && toolName === 'search_enterprise_graph' && toolArgs.wants_visual_map) {
                        toolArgs.wants_visual_map = false;
                        console.log('[QUERY] Career override: wants_visual_map→false for Q2 content fetch');
                    }

                    // Enforce a confident single-domain classification at the Cypher level (AP-25,
                    // AP-20 pattern). The domain instruction only *asks* the LLM to pass the matching
                    // domain_intent; found live 2026-09-29, it passed "all" for a website-classified
                    // query, and the per-call domain guard then stripped every node — the guard acting
                    // as primary filter, the reverse of Invariant 7. Only "all"/missing is rewritten:
                    // an explicit LLM domain choice, low-confidence universal discovery (Flow 4) and
                    // cross-domain/bridge turns are left alone.
                    const enforcedIntent = enforcedSearchIntent(toolName, toolArgs, { domainSignal, domainConfident, bridgeContext });
                    if (enforcedIntent) {
                        console.log(`[QUERY] Domain-intent override: ${toolArgs.domain_intent || '(none)'}→${enforcedIntent} (confident domain_signal=${domainSignal})`);
                        toolArgs.domain_intent = enforcedIntent;
                    }

                    // Bridge/cross-domain entity queries: cap search_enterprise_graph's anchor-
                    // expansion fan-out (documents/architecture/search-enterprise-graph-expansion-cap-2026-08-27.md).
                    // Deterministic — set by the gateway based on bridgeContext, never left to the
                    // LLM (AP-20 pattern, same rationale as the wants_visual_map override above).
                    // Q1/Q2/Q3 (bridgeContext null) never set this, so their call args — and the
                    // resulting Cypher parameter value — are unchanged from before this fix.
                    if (bridgeContext && toolName === 'search_enterprise_graph') {
                        toolArgs.scoped_expansion = true;
                    }

                    // Cross-domain bridge query-aware ranking (2026-07-23), and node-context
                    // inference query-aware ranking (2026-08-03): always supply the user's
                    // original question as query_context, overriding anything the LLM passed.
                    // Deterministic — doesn't depend on the LLM remembering to pass it, same
                    // rationale as the wants_visual_map override above (AP-20 pattern).
                    if (toolName === 'connect_knowledge_on_demand' || toolName === 'infer_context_on_demand') {
                        toolArgs.query_context = question;
                    }

                    if (toolName === 'search_enterprise_graph' && toolArgs.domain_intent) {
                        bridgeDomainsSearched.add(toolArgs.domain_intent);
                    }

                    console.log(`[QUERY LOOP ${loopCount}] Executing ${toolName}`, JSON.stringify(toolArgs));

                    try {
                        const mcpData = await callMcpTool(tenantId, toolName, toolArgs, userId, req.headers['x-schema-readable'] === 'true', req.headers);

                        let toolContent = JSON.stringify(mcpData);
                        if (mcpData.result && mcpData.result.content && mcpData.result.content[0]) {
                            toolContent = mcpData.result.content[0].text;
                        }

                        // Accumulate graph data from every tool that returns nodes/links
                        try {
                            const parsed = JSON.parse(toolContent);
                            // In-band tool failure ({"error": ...} returned, not thrown) — must
                            // block the cache write exactly like a thrown failure. See isToolErrorResult().
                            if (isToolErrorResult(parsed)) {
                                console.error(`[GATEWAY] Tool returned error — ${toolName}: ${parsed.error}`);
                                hadToolFailure = true;
                                if (toolName === 'connect_knowledge_on_demand') bridgeSearchFailed = true;
                            } else if (toolName === 'connect_knowledge_on_demand') {
                                bridgeSearches++;
                                turnBridges.push(...bridgesFromConnectResult(parsed));
                                turnBridgeNotes.push(...notesFromConnectResult(parsed));
                                groupingIdsFromConnectResult(parsed).forEach(id => turnGroupingIds.add(id));
                            }

                            // Domain guard: inclusion filter — only keep nodes in this domain's manifest.
                            // AP-3: manifest-driven, not exclusion lists. cross_domain passes all through.
                            //
                            // Keyed off the ACTUAL domain_intent THIS search_enterprise_graph call used,
                            // not the outer domainSignal — found live 2026-09-25: a low-confidence/
                            // universal-discovery turn (confident=false, safe_default domainSignal=
                            // 'career') can still have the LLM correctly search domain_intent='website'
                            // per Flow 4's own instruction; keying the guard off domainSignal='career'
                            // silently stripped the correctly-Cypher-scoped WebsiteSource/SourceSnapshot
                            // results before they ever reached the LLM's compact summary — Invariant 7's
                            // "backstop, not primary logic" violated by accident, not design. domain_intent
                            // 'all' (or a tool other than search_enterprise_graph) falls back to the
                            // existing domainSignal-keyed behavior, unchanged.
                            //
                            // Applied to THIS call's parsed.nodes only, BEFORE merging — never re-filter
                            // the already-accumulated array by the current call's domain. Found live in
                            // the same pass: a Phase-B bridge turn makes two calls with DIFFERENT
                            // domain_intent values (website, then podcast); re-filtering the whole
                            // accumulated set on the second call by 'podcast' alone silently erased the
                            // first call's correctly-kept WebsiteSource/SourceSnapshot nodes.
                            // mergeGraphData() is purely additive (dedups by id, never removes), so
                            // filtering each call's own fresh nodes before it runs is sufficient and
                            // correctly generalizes to N-way multi-domain accumulation.
                            const _domainIntentKey = (toolName === 'search_enterprise_graph' && toolArgs.domain_intent && toolArgs.domain_intent !== 'all')
                                ? (externalSignal(toolArgs.domain_intent) || toolArgs.domain_intent)
                                : domainSignal;
                            const _allowedForDomain = DOMAIN_ALLOWED_TYPES[_domainIntentKey];
                            if (_allowedForDomain && parsed.nodes) {
                                parsed.nodes = parsed.nodes.filter(n => _allowedForDomain.has(n.type));
                                toolContent = JSON.stringify(parsed);
                            }

                            mergeGraphData(parsed, toolName === 'search_enterprise_graph' ? toolArgs.domain_intent : undefined);
                            // Accumulate tool-result URLs for grounding audit (AP-15).
                            extractToolUrls(parsed).forEach(u => querySeenUrls.add(u));
                            if (toolName === DOCUMENT_SEARCH_TOOL && Array.isArray(parsed.cited_sources)) {
                                parsed.cited_sources.forEach(c => c && c.source_id && citedSources.set(c.source_id, c.current_snapshot_id));
                            }
                            // Orphaned-Person filter (career domain only).
                            // Person is a shared label — podcast guests/hosts and career people both use it.
                            // Podcast guests reach career search results via [*0..2] taxonomy expansion
                            // through shared SYSTEM Concept/Technology nodes, but their podcast-domain
                            // edges (HOSTS, GUEST_ON, INTERVIEWED_BY → Episode) are stripped by the
                            // neighbor label filter (Episode not in career authorized labels), leaving
                            // them with zero edges. Sangeetha always has career-domain edges (HELD_ROLE,
                            // CURRENTLY_BUILDING, etc. → Role/Company/Project). Remove edgeless Person
                            // nodes — they are podcast guests that leaked through the taxonomy expansion.
                            if (domainSignal === 'career') {
                                const personNodes = accumulatedGraph.nodes.filter(n => n.type === 'Person');
                                if (personNodes.length > 0) {
                                    const linkedIds = new Set(
                                        accumulatedGraph.links.flatMap(l => [l.source, l.target])
                                    );
                                    const before = accumulatedGraph.nodes.length;
                                    accumulatedGraph.nodes = accumulatedGraph.nodes.filter(n =>
                                        n.type !== 'Person' || linkedIds.has(n.id || n.element_id)
                                    );
                                    const removed = before - accumulatedGraph.nodes.length;
                                    if (removed > 0) console.log(`[DOMAIN] Removed ${removed} orphaned Person node(s) (podcast guests) from career graph`);
                                }
                            }
                            // Capture ranked nodes for Q2 gateway response override.
                            // Q2 writer is for BROAD career map queries only (keyword="Sangeetha Ramadurai").
                            // Targeted career queries (keyword="InfoQ", "Cortex-Drive", etc.) must let
                            // the LLM answer directly from the specific tool result — firing Q2 for them
                            // produces the same generic 6-section career narrative regardless of the question.
                            // get_cluster_context is always Q2-eligible (backbone tool, only called for maps).
                            const isQ2Tool = (toolName === 'search_enterprise_graph' || toolName === 'get_cluster_context');
                            const isBroadCareerKeyword = toolName !== 'search_enterprise_graph' ||
                                (toolArgs.keyword || '').toLowerCase().includes('sangeetha');
                            if (isQ2Tool && !isBroadCareerKeyword && domainSignal === 'career') {
                                isTargetedCareer = true;
                                if (toolArgs.keyword) targetedCareerKeywords.push(toolArgs.keyword);
                            }
                            if (isQ2Tool && isBroadCareerKeyword && domainSignal === 'career' && parsed.nodes) {
                                // S2-94: keep every career node from this turn's career tool calls; the chronology module
                                // merges repeats and orders by date (these nodes carry no relevance score to sort by).
                                q2RankedNodes = careerChronology.mergeNodes([...(q2RankedNodes || []), ...parsed.nodes]);
                            }
                        } catch (e) { /* non-graph tool result, skip */ }

                        // toolContent here is post-domain-guard — exactly what the LLM receives.
                        dataToolCalls++;
                        if (countsAsEvidenceOnTurn(domainSignal, toolName) && toolResultHasEvidence(toolName, toolContent)
                            && discoveryEvidence({ routing: routingV2, unrecognised: !domainConfident, toolArgs, question, toolContent })) groundingEvidence++;

                        messages.push({
                            role: "tool",
                            tool_call_id: toolCall.id,
                            name: toolName,
                            content: buildLlmToolContent(toolName, toolContent, toolArgs)
                        });

                    } catch (err) {
                        if (isFatalToolError(err)) throw err;   // Neo4j down → safe "unavailable" answer, not "No data found"
                        console.error(`[GATEWAY] Tool call failed — ${toolName}:`, err.message);
                        hadToolFailure = true;
                        dataToolCalls++;
                        messages.push({
                            role: "tool",
                            tool_call_id: toolCall.id,
                            name: toolName,
                            content: `Error: ${err.message}`
                        });
                    }
                }
                continue;
            } else {
                // Entity-bridge cross_domain: the LLM is instructed to search BOTH candidate
                // domains, but prompt instructions alone are not reliable (AP-20 precedent —
                // "never rely on the LLM remembering, override deterministically"). Found live
                // 2026-08-25: the LLM searched only 1 of 2 candidate domains and answered from
                // that alone. Rather than let the turn end incomplete, force one more loop
                // iteration with an explicit correction — bounded by MAX_LOOPS, so this can
                // only ever add one extra round-trip, never loop indefinitely.
                if (loopCount < MAX_LOOPS) {
                    const nudge = checkBridgeCompletion(domainSignal, bridgeContext, bridgeDomainsSearched, question);
                    if (nudge) {
                        messages.push({ role: "user", content: nudge });
                        continue;
                    }
                }
                // For career queries: auto-inject the backbone from get_cluster_context so the
                // graph visualizer still shows the subject + Category backbone even though the
                // LLM didn't call the tool (per Q2 instructions to call only
                // search_enterprise_graph). Whose backbone to show is resolved, not hardcoded
                // (2026-09-14): if the question names a specific known person, use that name
                // directly (same catalog lookup Fix 2 uses); otherwise omit node_name entirely
                // and let get_cluster_context's own _resolve_primary_subject fallback pick the
                // tenant's default subject. For the current single-tenant, single-person state
                // this still resolves to the same name every time — see
                // auth-derived-identity-and-bridge-source-config-design-2026-09-12.md §3.4.
                if (domainSignal === 'career' && accumulatedGraph.nodes.length > 0) {
                    try {
                        const namedPerson = classifyNamedPerson(question, routingLookups);
                        const backboneMcp = await callMcpTool(tenantId, 'get_cluster_context', {
                            ...(namedPerson ? { node_name: namedPerson } : {}),
                            backbone_only: true,
                            depth: 1,
                            domain: 'professional'
                        }, userId, false, {});
                        const backboneText = backboneMcp?.result?.content?.[0]?.text;
                        if (backboneText) {
                            const backboneParsed = JSON.parse(backboneText);
                            if (isToolErrorResult(backboneParsed)) {
                                console.warn('[QUERY] Career backbone auto-inject returned error:', backboneParsed.error);
                                hadToolFailure = true;
                            }
                            mergeGraphData(backboneParsed);
                            console.log('[QUERY] Auto-injected career backbone nodes:', backboneParsed.nodes?.length);
                        }
                    } catch (e) {
                        // Non-fatal for the response, but the graph is incomplete — don't cache it.
                        console.warn('[QUERY] Career backbone auto-inject failed (non-fatal):', e.message);
                        hadToolFailure = true;
                    }
                }
                // Targeted career graph curation.
                // search_enterprise_graph returns 30-40 nodes via 2-hop taxonomy expansion.
                // Sending all of them with backboneOnly=false causes graph explosion.
                // For targeted queries (keyword ≠ "Sangeetha Ramadurai") we curate raw_data
                // to: answer node + its direct 1-hop neighbors + backbone (Person + Category).
                // The frontend renders this curated set (~5-10 nodes) without explosion.
                // The answer node carries highlighted:true so it renders with a visual cue.
                if (isTargetedCareer) {
                    // The node the question searched for first, then type order (utils/targeted_career.js).
                    const answerNode = pickTargetedAnswerNode(accumulatedGraph.nodes, targetedCareerKeywords);
                    if (answerNode) {
                        const answerId = answerNode.element_id || answerNode.id || answerNode.name;
                        // Collect IDs of nodes directly connected to the answer node (1 hop only)
                        const keep = new Set([answerId]);
                        accumulatedGraph.links.forEach(l => {
                            if (l.source === answerId) keep.add(l.target);
                            if (l.target === answerId) keep.add(l.source);
                        });
                        // Always keep backbone nodes (Person with name, Category) regardless of hop count.
                        // Person nodes with null/empty names are podcast co-authors or phantom references —
                        // they must not be kept here; the orphaned Person filter handles them separately.
                        accumulatedGraph.nodes.forEach(n => {
                            if (n.type === 'Category') {
                                keep.add(n.element_id || n.id || n.name);
                            } else if (n.type === 'Person' && n.name) {
                                keep.add(n.element_id || n.id || n.name);
                            }
                        });
                        // Filter to curated set; also strip noise types and null-named nodes.
                        const GRAPH_NOISE_TYPES = new Set(['Year', 'PreparatoryNote', 'Chunk', 'Source', '__MetaContext__']);
                        accumulatedGraph.nodes = accumulatedGraph.nodes.filter(n =>
                            keep.has(n.element_id || n.id || n.name) &&
                            !GRAPH_NOISE_TYPES.has(n.type) &&
                            n.name != null  // never send null-named nodes to the canvas
                        );
                        // Recompute kept IDs after noise removal, then filter links against actual nodes.
                        const finalIds = new Set(accumulatedGraph.nodes.map(n => n.element_id || n.id || n.name));
                        accumulatedGraph.links = accumulatedGraph.links.filter(l =>
                            finalIds.has(l.source) && finalIds.has(l.target)
                        );
                        // Mark the answer node for visual highlight in the graph
                        answerNode.highlighted = true;
                        console.log(`[QUERY] Targeted career graph: curated to ${accumulatedGraph.nodes.length} nodes (answer: ${answerNode.name})`);
                        console.log(`[QUERY] Curated nodes: ${accumulatedGraph.nodes.map(n => `${n.name}(${n.type})`).join(' | ')}`);
                    }
                }

                // Q2 Option A: section-based assembly. Gateway owns structure; writer calls own prose.
                // Six sections: Currently Building / Career Timeline / What She Built /
                // Thought Leadership / Hackathons / Education.
                // Writer calls: currently building items + top-1 past project (max 3 parallel).
                // Falls back to Option B (buildCareerMapResponse) if writer calls fail.
                let finalAnswer = assistantMessage.content;
                if (domainSignal === 'career' && q2RankedNodes && q2RankedNodes.length > 0) {
                    const model = careerChronology.buildCareerModel(q2RankedNodes);
                    if (careerChronology.hasCareerContent(model)) {
                        try {
                            // Writer targets: current projects + the newest past project (capped at 3).
                            const pastProject = (model.sections.projects || []).find(n => !n.span.current);
                            const writerTargets = [...model.current, ...(pastProject ? [pastProject] : [])]
                                .filter(isWriterEligible).slice(0, 3);

                            // Pre-fetch PreparatoryNote narratives in parallel, then run writer calls.
                            const enriched = await Promise.all(writerTargets.map(async n => {
                                const bentoNarrative = await fetchNodeNarratives(n, tenantId, userId, req.headers['x-guest-share-anchor'] || '');
                                return bentoNarrative ? { ...n, text: bentoNarrative } : n;
                            }));
                            const writerResults = await Promise.all(enriched.map(n => buildQ2WriterCall(n, openai)));
                            const proseByName = new Map();
                            enriched.forEach((n, i) => {
                                const rawNarrative = sanitizeNarrative(n.text);
                                // Guard: reject narratives with ### headers (structured docs) so headings don't leak into prose.
                                const safeNarrative = rawNarrative && !rawNarrative.includes('###') ? rawNarrative : null;
                                const prose = writerResults[i] || safeNarrative;
                                if (prose) proseByName.set(n.name, prose);
                            });
                            console.log('[QUERY] Q2 Option A writer calls completed:', writerTargets.length, 'employers:', model.employers.length);

                            finalAnswer = careerChronology.renderCareerMap(model, { proseFor: n => proseByName.get(n.name) || null });
                        } catch (e) {
                            console.warn('[QUERY] Q2 Option A failed, falling back to Option B:', e.message);
                            const fallback = buildCareerMapResponse(q2RankedNodes);
                            if (fallback) finalAnswer = fallback;
                        }
                    }
                }
                // Empty-evidence backstop (AP-25, Invariant 11 layer 2): data tools ran but none
                // returned anything the LLM could ground in, so any substantive answer came from
                // training data. Deterministic — no prompt instruction can override it. Turns that
                // called no tool at all (greetings, follow-ups answered from history) are untouched.
                if (dataToolCalls > 0 && groundingEvidence === 0) {
                    console.warn(`[GROUNDING] ${dataToolCalls} data tool call(s), 0 with evidence — answer replaced with "No data found"`);
                    finalAnswer = NO_DATA_FOUND_ANSWER(question);
                }
                // Grounding guard (Invariant 11, 2026-11-10): a new question answered with no data tool at all.
                if (groundThisTurn && dataToolCalls === 0) {
                    console.warn('[GROUNDING] new question answered with no data tool — answer replaced with "No data found"');
                    finalAnswer = NO_DATA_FOUND_ANSWER(question);
                }
                // Bridge mode (thought-leadership bridge flow: cross_domain, no entity-bridge context): when a bridge
                // search ran, the whole answer is written by code from its results — items, chains, session-only note,
                // the tool's own notes. The model's prose is dropped: it kept claiming influence the graph does not
                // record, whatever the prompt said (validation 1.3, 2026-11-12/13). Invariant 11.
                const bridgeSearchRan = bridgeSearches > 0 || bridgeSearchFailed;
                let answerWrittenByCode = false;
                // "No data found" (AP-25) keeps precedence.
                if (domainSignal === 'cross_domain' && !bridgeContext && bridgeSearchRan && finalAnswer !== NO_DATA_FOUND_ANSWER(question)) {
                    finalAnswer = bridgeModeAnswer({ bridges: turnBridges, notes: turnBridgeNotes, failed: bridgeSearchFailed });
                    answerWrittenByCode = true;
                    // The graph shows the same connections the answer lists (grouping sections are in neither).
                    dropGroupingBridges(accumulatedGraph, turnGroupingIds);
                } else if (turnBridges.length && finalAnswer !== NO_DATA_FOUND_ANSWER(question)) {
                    // Any other turn that happened to run a bridge search: "How these connect" is written by code from the
                    // chains the tool found, with the session-only note. Any connection section the model wrote is replaced.
                    const seenBridge = new Set();
                    const unique = turnBridges.filter(b => { const k = `${b.from}|${b.to}`; if (seenBridge.has(k)) return false; seenBridge.add(k); return true; });
                    finalAnswer = withConnectionsSection(finalAnswer, unique);
                }
                if (finalAnswer === NO_DATA_FOUND_ANSWER(question)) {
                    // The graph must not show what the answer says does not exist.
                    clearGraph(accumulatedGraph);
                    contentGaps().record({ orgId: tenantId, userType: req.headers['x-user-type'], kind: 'no_data', question,
                                           topics: routingV2 ? routingV2.roles.topic : [] });
                }
                // Audit response for hallucinated URLs before sending.
                let auditedAnswer = auditResponseUrls(finalAnswer, querySeenUrls);
                // Structured-citation groundedness backstop (Phase 2).
                // Generation: buildCitationWriterCall(), a dedicated isolated call (see its doc
                // comment for why the main-loop-instruction approach was replaced). Scoped to
                // cross_domain + flag on, same risk scope as connect_knowledge_on_demand's
                // semantic widening that this backstop exists for.
                // Validation: auditResponseCitations() always runs on the result — the writer
                // call is a generator, not a trusted source, so it gets policed the same as any
                // other citation.
                // Not for an answer written by code (bridge mode, 2026-11-13): every line of it already is a claim
                // built from the tool result's own nodes, so the writer call only restated those lines (one model call
                // per bridge turn, and the last model-written text in the answer).
                const queryNodeNames = new Set(accumulatedGraph.nodes.map(n => n.name).filter(Boolean));
                if (domainSignal === 'cross_domain' && SEMANTIC_CANDIDATE_SEARCH_ENABLED && !answerWrittenByCode) {
                    const citationsBlock = await buildCitationWriterCall(auditedAnswer, queryNodeNames, openai);
                    if (citationsBlock) auditedAnswer = `${auditedAnswer}\n\n${citationsBlock}`;
                }
                auditedAnswer = auditResponseCitations(auditedAnswer, queryNodeNames);

                // Entity-bridge path (bridgeContext !== null): the two (or more, as domains are
                // added) search_enterprise_graph calls each return their own internally-linked
                // subgraph, but nothing connects the domains to each other — the shared
                // bridge_entity that caused them to appear together is never rendered. Construct
                // session-only VIRTUAL_BRIDGE links (same zero-write, gold-dashed mechanism
                // connect_knowledge_on_demand already uses — see
                // documents/architecture/ontology-persistence-vs-virtual-bridges.md) connecting
                // every pair of nodes, FROM DIFFERENT DOMAINS, whose name matches the bridge
                // entity. Domain membership comes from mergeGraphData's __bridgeDomain tag (set
                // from toolArgs.domain_intent), not node type — an earlier version tried
                // inferring domain from each domain's broad anchor_labels type set, but several
                // types (Technology, Publication, Person, Concept) legitimately belong to more
                // than one domain's manifest, which produced a combinatorial explosion of
                // unrelated nodes all wired to one match. Matching by literal name AND requiring
                // different __bridgeDomain tags is what actually scales to N domains: however
                // many domains contribute a same-named match, every cross-domain pair gets one
                // link, same-domain duplicates (e.g. a WebsiteSource and a Technology node both
                // named "Apache Iceberg" from the *same* website call) are skipped as noise, not
                // a real bridge. See documents/architecture/backbone-graph-rendering-2026-08-28.md
                // Addendum 3.
                if (bridgeContext && bridgeContext.bridge_entity) {
                    const bridgeEntityLower = bridgeContext.bridge_entity.toLowerCase();
                    const matchingNodes = accumulatedGraph.nodes.filter(n =>
                        n.name && n.name.toLowerCase().includes(bridgeEntityLower)
                    );
                    const seenVirtualKeys = new Set(accumulatedGraph.virtual_links.map(l => `${l.source}-${l.target}-${l.type || ''}`));
                    for (let i = 0; i < matchingNodes.length; i++) {
                        for (let j = i + 1; j < matchingNodes.length; j++) {
                            const a = matchingNodes[i];
                            const b = matchingNodes[j];
                            if (!a.__bridgeDomain || !b.__bridgeDomain || a.__bridgeDomain === b.__bridgeDomain) continue;
                            const key = `${a.id}-${b.id}-VIRTUAL_BRIDGE`;
                            const keyRev = `${b.id}-${a.id}-VIRTUAL_BRIDGE`;
                            if (seenVirtualKeys.has(key) || seenVirtualKeys.has(keyRev)) continue;
                            seenVirtualKeys.add(key);
                            accumulatedGraph.virtual_links.push({
                                source: a.id,
                                target: b.id,
                                type: 'VIRTUAL_BRIDGE',
                                discovery_reason: `shared entity: ${bridgeContext.bridge_entity}`,
                            });
                        }
                    }
                }

                // cross_domain (Tier-7 / connect_knowledge_on_demand path only): only
                // bridge participants should reach the frontend. When a bridge IS found,
                // prune to virtual_link endpoints only. When no bridge is found, clear
                // entirely — the career/podcast backbone from the intermediate
                // search_enterprise_graph call must not pollute the canvas.
                //
                // Does NOT apply to the entity-bridge path (bridgeContext !== null, added
                // 2026-08-24) — that path never calls connect_knowledge_on_demand, so
                // virtual_links is always empty by construction, not because "no bridge was
                // found." Its accumulatedGraph already IS the correct graph view (every
                // node contributing to the synthesized answer, from both domains' direct
                // search_enterprise_graph calls) and must reach the frontend as-is — see
                // website-domain-cross-domain-routing-design-2026-08-24.md §2.5. Found live
                // 2026-08-25: without this guard, a real, correct 2-node WebsiteSource
                // result was being silently wiped to raw_data:null by this exact branch.
                if (domainSignal === 'cross_domain' && !bridgeContext) {
                    if (accumulatedGraph.virtual_links.length > 0) {
                        const bridgeIds = new Set();
                        accumulatedGraph.virtual_links.forEach(l => {
                            if (l.source) bridgeIds.add(l.source);
                            if (l.target) bridgeIds.add(l.target);
                        });
                        accumulatedGraph.nodes = accumulatedGraph.nodes.filter(n => {
                            const id = n.element_id || n.id || n.name;
                            return bridgeIds.has(id);
                        });
                        accumulatedGraph.links = accumulatedGraph.links.filter(l =>
                            bridgeIds.has(l.source) && bridgeIds.has(l.target)
                        );
                    } else {
                        // No virtual bridge found — clear accumulated nodes so the canvas
                        // stays empty and matches the "no bridge" chat response.
                        accumulatedGraph.nodes = [];
                        accumulatedGraph.links = [];
                    }
                }

                const hasGraph = accumulatedGraph.nodes.length > 0;
                const responsePayload = {
                    answer: auditedAnswer,
                    raw_data: hasGraph ? JSON.stringify(accumulatedGraph) : null,
                    domain_signal: domainSignal,
                    ...(routingV2 ? { routing: routingSummary(routingV2) } : {}),
                    is_targeted_career: isTargetedCareer,
                    access_scope: accessScope,
                    ...(citedSources.size ? { cited_sources: [...citedSources].map(([source_id, current_snapshot_id]) => ({ source_id, current_snapshot_id })) } : {})
                };
                // Cache the response for repeated identical questions (per tenant+user,
                // QUERY_CACHE_TTL_SECONDS). Only a confirmed, grounded success is cached — see
                // isCacheableResponse(). A tool failure (thrown OR in-band) or an empty graph
                // means the answer may be an artifact of a transient outage (Neo4j paused,
                // OpenAI 429) and must be recomputed next time, not replayed for the TTL.
                // cacheKey is null for a turn with history or unreadable versions: nothing is stored then.
                if (cacheKey && isCacheableResponse({ auditedAnswer, hadToolFailure, hasGraph })) {
                    await queryCache.set(cacheKey, responsePayload);
                } else if (cacheKey) {
                    console.log(`${LOG_QUERY_CACHE} NOT stored — toolFailure=${hadToolFailure} hasGraph=${hasGraph} (key …${shortCacheKey(cacheKey)})`);
                }
                // Best-effort conversation history persistence — never blocks the response.
                persistConversationTurn({
                    tenantId, userId, conversationId,
                    userContent: question,
                    assistantContent: auditedAnswer,
                    domainSignal,
                    graphSnapshot: hasGraph ? accumulatedGraph : null
                }).catch(err => console.error('[CONV_HISTORY] persist failed (non-fatal):', err.message));
                return res.send(responsePayload);
            }
        }

        res.status(500).send({ error: "Maximum orchestration loops reached" });

    } catch (err) {
        console.error("[QUERY] Error:", err);
        sendSafeError(req, res, err);
    }
});


const bentoServerUrl = process.env.BENTO_SERVER_URL || 'http://localhost:8000';

// Bento Proxy (Fast Hydration)
const bentoProxy = createProxyMiddleware({
    target: bentoServerUrl,
    changeOrigin: true,
    pathRewrite: {
        '^/api': '',
    },
    onProxyReq: (proxyReq, req, res) => {
        if (req.headers['x-tenant-id']) proxyReq.setHeader('x-tenant-id', req.headers['x-tenant-id']);
        if (req.headers['x-user-id']) proxyReq.setHeader('x-user-id', req.headers['x-user-id']);
        // express.json() consumes the raw body stream before the proxy runs.
        // Re-write req.body onto the proxy request so the Bento server receives it.
        if (req.body && Object.keys(req.body).length > 0) {
            const bodyData = JSON.stringify(req.body);
            proxyReq.setHeader('Content-Type', 'application/json');
            proxyReq.setHeader('Content-Length', Buffer.byteLength(bodyData));
            proxyReq.write(bodyData);
        }
    }
});

// MCP Proxy (Standard Tools/SSE)
const mcpProxy = createProxyMiddleware({
    target: mcpServerUrl,
    changeOrigin: true,
    pathRewrite: {
        '^/api': '',
    },
    onProxyReq: (proxyReq, req, res) => {
        if (req.headers['x-tenant-id']) proxyReq.setHeader('x-tenant-id', req.headers['x-tenant-id']);
        if (req.headers['x-user-id']) proxyReq.setHeader('x-user-id', req.headers['x-user-id']);
    },
    ws: true,
});

// Direct MCP tool endpoints for frontend progressive disclosure.
// These MUST come before the mcpProxy catch-all — the SSE server has no REST routes.
const mcpToolEndpoint = (toolName) => async (req, res) => {
    const tenantId = req.headers['x-tenant-id'];
    const userId = req.headers['x-user-id'] || 'trial-user';
    try {
        const mcpData = await callMcpTool(tenantId, toolName, req.body, userId, req.headers['x-schema-readable'] === 'true', req.headers);
        let toolContent = JSON.stringify(mcpData);
        if (mcpData.result && mcpData.result.content && mcpData.result.content[0]) {
            toolContent = mcpData.result.content[0].text;
        }
        res.json({ content: [{ type: 'text', text: toolContent }] });
    } catch (err) {
        console.error(`[/api/${toolName}] ${err.message}`);
        sendSafeError(req, res, err);
    }
};

app.post('/api/get_cluster_context', authMiddleware, mcpToolEndpoint('get_cluster_context'));
app.post('/api/expand_node_topology', authMiddleware, mcpToolEndpoint('expand_node_topology'));
app.post('/api/connect_knowledge_on_demand', authMiddleware, mcpToolEndpoint('connect_knowledge_on_demand'));
app.post('/api/list_bridge_domains', authMiddleware, mcpToolEndpoint('list_bridge_domains'));
// Content-gaps report (§4.5): org admins see their organization's top gaps; the platform owner may also ask for counts
// per organization (?scope=platform), never question text of other organizations.
let _contentGaps = null;
function contentGaps() { return (_contentGaps = _contentGaps || createContentGaps({ db })); }
app.get('/api/admin/content-gaps', authMiddleware, requireCapability('admin', 'Only organization admins can see content gaps.'), async (req, res) => {
    const days = Math.min(Math.max(parseInt(req.query.days, 10) || 30, 1), 180);
    try {
        if (req.query.scope === 'platform') {
            if (!isOwner(req.headers['x-user-id'])) return res.status(403).json({ error: 'Platform view is for the platform owner only.' });
            return res.json({ days, organizations: await contentGaps().platformCounts(days) });
        }
        res.json({ days, org_id: req.headers['x-tenant-id'], gaps: await contentGaps().orgReport(req.headers['x-tenant-id'], days) });
    } catch (e) {
        console.error('[/api/admin/content-gaps]', e.message);
        res.status(500).json({ error: 'Content gaps unavailable' });
    }
});
// Bento panel bridges on one streamed request (design 2026-11-09 §4.2 decision, step 4c): the gateway searches each
// domain in parallel and streams `progress`, a `partial` per domain, then `result` (utils/bridge_stream.js).
const { runBridgeStream } = require('./utils/bridge_stream');
app.post('/api/bridges/stream', authMiddleware, async (req, res) => {
    const tenantId = req.headers['x-tenant-id'];
    const userId = req.headers['x-user-id'] || 'trial-user';
    const body = req.body || {};
    if (!body.source_node_id && !body.source_node_name) return res.status(400).json({ error: 'source_node_id required' });
    let closed = false;
    res.on('close', () => { if (!res.writableEnded) closed = true; });   // AP-17
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();
    const send = event => { if (!closed) res.write(`data: ${JSON.stringify(event)}\n\n`); };
    const callTool = async (tool, args) => {
        if (closed) throw new Error('client disconnected');
        const mcp = await callMcpTool(tenantId, tool, args, userId, req.headers['x-schema-readable'] === 'true', req.headers);
        const text = mcp?.result?.content?.[0]?.text;
        return text ? JSON.parse(text) : { error: 'empty tool result' };
    };
    try {
        await runBridgeStream({
            callTool, send,
            request: {
                sourceNodeId: body.source_node_id, sourceNodeName: body.source_node_name,
                targetDomains: Array.isArray(body.target_domains) ? body.target_domains : undefined,
                limit: Number.isFinite(body.limit) ? body.limit : undefined,
                visibleNodeIds: Array.isArray(body.visible_node_ids) ? body.visible_node_ids.slice(0, 300) : [],
            },
        });
    } catch (e) {
        sendSafeError(req, res, e, { route: '/api/bridges/stream' });   // streams a safe error event and ends (S2-90)
        return;
    }
    res.end();
});
app.post('/api/infer_context_on_demand', authMiddleware, mcpToolEndpoint('infer_context_on_demand'));
app.post('/api/view_source_live', authMiddleware, mcpToolEndpoint('view_source_live'));

// Who may add sources: utils/capabilities.js (owner, organization admins and members; never
// collaborators, guests or the trial key). Ingested nodes are owned (Permify + owner_id) by whoever
// added them, Private by default. The MCP tools apply the same rule (x-user-type).
const requireSourceWriter = requireCapability('addSource', 'Only members of an organization can add sources.');
// Phase B M3': documents are queued for the ingestion worker; cortex-mcp never parses them.
// Visibility chosen when adding a source (S2-44 / M5-11): private (default) | organization | public.
const requireVisibilityChoice = createVisibilityGuard({ isOwner });
app.post('/api/register_website_source', authMiddleware, requireSourceWriter, requireVisibilityChoice, mcpToolEndpoint('register_website_source'));
app.post('/api/register_document_source', authMiddleware, requireSourceWriter, requireVisibilityChoice, mcpToolEndpoint('register_document_source'));
app.post('/api/get_document_source_status', authMiddleware, requireSourceWriter, mcpToolEndpoint('get_document_source_status'));

// Smart Routing — /api/get_node_details uses a direct fetch (not proxy) because
// app.use() strips the full mount path before the middleware sees req.url, so
// pathRewrite: {'^/api': ''} would match '/' → forward to bento root → 404.
app.post('/api/get_node_details', authMiddleware, async (req, res) => {
    const tenantId = req.headers['x-tenant-id'];
    const userId = req.headers['x-user-id'] || '';
    const guestShareAnchor = req.headers['x-guest-share-anchor'] || '';
    try {
        const bentoOidcToken = await getCloudRunToken(bentoServerUrl);
        // Direct fetch (AP-18). A read, so it waits for a cold start and retries once (S2-33).
        const bentoResponse = await fetchWithColdStartRetry(`${bentoServerUrl}/get_node_details`, {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                'x-tenant-id': tenantId || '',
                'x-user-id': userId,
                ...(guestShareAnchor ? { 'x-guest-share-anchor': guestShareAnchor } : {}),
                ...(bentoOidcToken ? { Authorization: bentoOidcToken } : {}),
            },
            body: JSON.stringify(req.body),
        }, { label: '/api/get_node_details' });
        if (!bentoResponse.ok) {
            const text = await bentoResponse.text();
            return res.status(bentoResponse.status).send(text);
        }
        const data = await bentoResponse.json();
        res.json(data);
    } catch (err) {
        console.error('[/api/get_node_details]', err.message);
        sendSafeError(req, res, err);
    }
});
// The old node link's routes (removed 2026-11-02, design §7b-1) answer 404 instead of reaching the
// catch-all proxy below (where a DELETE with a JSON body hangs: express.json has already read it).
app.all(REMOVED_NODE_LINK_ROUTES, (req, res) => res.status(404).json({ error: 'Not found' }));
app.use('/api', authMiddleware, mcpProxy);

// Warm-up before listening (cold-start fix, 2026-11-12): Cloud Run sends traffic once the port opens, so the classifier
// is built and Bento and MCP are woken first (each pings its own /health, which also warms their Neo4j pool). Capped at
// GATEWAY_WARMUP_MAX_MS so a slow dependency never blocks startup; failures are logged, not fatal.
const GATEWAY_WARMUP_MAX_MS = Number(process.env.GATEWAY_WARMUP_MAX_MS || 20000);
async function warmUp() {
    const ping = async (base) => {
        const token = await getCloudRunToken(base);
        const res = await fetch(`${base}/health`, { headers: token ? { Authorization: token } : {} });
        return `${base} ${res.status}`;
    };
    const started = Date.now();
    const results = await Promise.race([
        Promise.allSettled([classifierReady, ping(bentoServerUrl), ping(mcpServerUrl)]),
        new Promise(r => setTimeout(() => r('timeout'), GATEWAY_WARMUP_MAX_MS)),
    ]);
    const summary = results === 'timeout' ? 'timed out' : results.map(x => x.status === 'fulfilled' ? (x.value || 'ok') : `failed: ${x.reason && x.reason.message}`).join(' | ');
    console.log(`[WARMUP] ${Date.now() - started} ms — ${summary}`);
}

// The pause flag's Redis mirror follows Postgres whenever Redis (re)connects and periodically (a Redis restart never
// resumes spend). On 'ready', not at load: with enableOfflineQueue:false a command before connect fails.
redis.on('ready', () => openaiPause.resync());
setInterval(() => openaiPause.resync(), PAUSE_CONFIG.resync_seconds * 1000).unref();
warmUp().finally(() => app.listen(port, () => {
    console.log(`Cortex Gateway listening at http://localhost:${port}`);
    console.log(`Smart Routing Active:`);
    console.log(`  -> /api/get_node_details -> ${bentoServerUrl}`);
    console.log(`  -> /api/* -> ${mcpServerUrl}`);
}));
