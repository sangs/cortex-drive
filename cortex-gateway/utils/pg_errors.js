'use strict';
/** Postgres error helpers shared by the modules that tolerate a migration that is not applied yet (deploy order). */
const UNDEFINED_TABLE = '42P01';   // relation does not exist

/** True when the error says a table is missing (e.g. migration 021 / 023 not applied). */
const isUndefinedTable = e => Boolean(e && e.code === UNDEFINED_TABLE);

module.exports = { isUndefinedTable, UNDEFINED_TABLE };
