'use strict';
/**
 * Deadline order check (D-109, guest-grouped design 38.1, 38.2). Each layer's deadline must be shorter than its caller's, or
 * the outer layer only ever sees a timeout (the 2026-12-17 incident). Pure function of config + what Bento reports, so the
 * gateway boot, scripts/check_link_deadline_order.js (the deploy check) and the tests all use the same rule.
 *
 *   Bento link_read_budget_s < live_read_deadline_seconds < ui_link_fetch_wait_seconds
 *   neo4j_health_check_timeout_seconds + confirm_margin_seconds <= confirm_deadline_seconds
 *   probe_deadline_seconds >= link_read_budget_s            (a resumed-but-cold Bento must be able to clear the marker)
 *   probe_deadline_seconds <= ui_link_fetch_wait_seconds     (the status call is also a page call)
 * An unreachable or silent Bento `/health` is a failure too (no silent default).
 * Returns an array of problems; empty = fine.
 */
function deadlineOrderProblems(config, bentoBudgetSeconds) {
    const problems = [];
    const num = (k) => (typeof config[k] === 'number' && config[k] > 0 ? config[k] : problems.push(`config ${k} missing or not positive`) && null);
    const live = num('live_read_deadline_seconds'), ui = num('ui_link_fetch_wait_seconds'), confirm = num('confirm_deadline_seconds');
    const probe = num('probe_deadline_seconds'), health = num('neo4j_health_check_timeout_seconds'), margin = num('confirm_margin_seconds');
    num('graph_paused_ttl_seconds'); num('copy_read_deadline_seconds');
    if (!(bentoBudgetSeconds > 0)) problems.push('Bento /health did not report link_read_budget_s (unreachable, cold or too old): the order cannot be checked');
    else if (live !== null && !(bentoBudgetSeconds < live)) problems.push(`Bento link_read_budget_s ${bentoBudgetSeconds} is not below live_read_deadline_seconds ${live}`);
    if (live !== null && ui !== null && !(live < ui)) problems.push(`live_read_deadline_seconds ${live} is not below ui_link_fetch_wait_seconds ${ui}`);
    if (confirm !== null && health !== null && margin !== null && !(health + margin <= confirm)) problems.push(`confirm_deadline_seconds ${confirm} is below neo4j_health_check_timeout_seconds ${health} + confirm_margin_seconds ${margin}`);
    if (probe !== null && bentoBudgetSeconds > 0 && !(probe >= bentoBudgetSeconds)) problems.push(`probe_deadline_seconds ${probe} is below Bento link_read_budget_s ${bentoBudgetSeconds}`);
    if (probe !== null && ui !== null && !(probe <= ui)) problems.push(`probe_deadline_seconds ${probe} is above ui_link_fetch_wait_seconds ${ui}`);
    return problems;
}

module.exports = { deadlineOrderProblems };
