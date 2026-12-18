# Build context: cortex-drive project root (one level above cortex-gateway/)
# gcloud builds submit --tag ... .  (run from project root, not from cortex-gateway/)
FROM node:20-alpine
WORKDIR /app
COPY cortex-gateway/package*.json ./
RUN npm ci --omit=dev
COPY cortex-gateway/index.js ./
COPY cortex-gateway/config/ ./config/
COPY cortex-gateway/utils/ ./utils/
# The maintenance job (S2-50 build 2c; D-40 share-expiry sweep, scripts/deploy-maintenance-job.sh) runs these from this image.
COPY cortex-gateway/scripts/retention_purge.js cortex-gateway/scripts/reconcile_offboarding.js cortex-gateway/scripts/sweep_expired_shares.js cortex-gateway/scripts/relay_authz_outbox.js cortex-gateway/scripts/authz_outbox_admin.js cortex-gateway/scripts/check_link_copy_freshness.js cortex-gateway/scripts/refresh_link_snapshots.js cortex-gateway/scripts/maintenance_run.js cortex-gateway/scripts/spicedb_schema.js ./scripts/
# The SpiceDB schema job (scripts/spicedb/schema-job.sh) runs scripts/spicedb_schema.js from this image (same SpiceDB client as the adapter).
# prompts are at ../prompts relative to index.js (__dirname = /app, so /prompts)
COPY prompts/ /prompts/
ENV PORT=8080
EXPOSE 8080
CMD ["node", "index.js"]
