# ⚠️ RV-15 (2026-11-17): deploys employee-toolbox (not a live service). Names no service account; the default Compute
# account has no permissions, so this fails rather than run with Editor. Use scripts/build-deploy-*.sh.
export PROJECT_ID="<your-project-id>"

#following 3 commands only need to be run once the first time
gcloud iam service-accounts create toolbox-identity

gcloud projects add-iam-policy-binding $PROJECT_ID \
   --member serviceAccount:toolbox-identity@$PROJECT_ID.iam.gserviceaccount.com \
    --role roles/secretmanager.secretAccessor

gcloud secrets create employee-tools --data-file=tools.yaml

# for running a second time uncomment above 3 commands and run below instead
#gcloud secrets versions add employee-tools --data-file=tools.yaml
# Pin the toolbox image by digest (D-88): TOOLBOX_IMAGE=us-central1-docker.pkg.dev/database-toolbox/toolbox/toolbox@sha256:<digest>
export IMAGE="${TOOLBOX_IMAGE:?set TOOLBOX_IMAGE to <repo>@sha256:<digest>; a tag is not deployed}"
[[ "${IMAGE}" =~ @sha256:[0-9a-f]{64}$ ]] || { echo "TOOLBOX_IMAGE must be a digest reference" >&2; exit 1; }

gcloud run deploy employee-toolbox \
    --image $IMAGE \
    --service-account toolbox-identity \
    --region us-central1 \
    --set-secrets "/app/tools.yaml=employee-tools:latest" \
    --args="--tools-file=/app/tools.yaml","--address=0.0.0.0","--port=8080" \
    --allow-unauthenticated # https://cloud.google.com/run/docs/authenticating/public#gcloud



