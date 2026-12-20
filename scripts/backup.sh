#!/usr/bin/env bash
set -euo pipefail

# Trident Database Backup Script
# Performs a compressed custom-format pg_dump, calculates a SHA-256 checksum,
# encrypts the archive if BACKUP_ENCRYPTION_KEY or GPG recipient is configured,
# syncs to off-site object storage (AWS S3 / GCS via s3cmd or aws cli if configured),
# and emits the backup success metric for node_exporter textfile collector.

BACKUP_DIR="${1:-/var/backups/trident}"
TIMESTAMP="$(date -u +%Y%m%dT%H%M%SZ)"
FILENAME="trident_db_backup_${TIMESTAMP}.dump"
FILEPATH="${BACKUP_DIR}/${FILENAME}"
METRICS_DIR="${NODE_EXPORTER_TEXTFILE_DIR:-/var/lib/node_exporter/textfile}"
METRIC_FILE="${METRICS_DIR}/trident_backup.prom"

mkdir -p "${BACKUP_DIR}"
mkdir -p "${METRICS_DIR}"

echo "Starting Trident database backup to ${FILEPATH}..."

# Run pg_dump in custom format with maximum compression
if ! pg_dump "${DATABASE_URL}" -Fc --compress=9 -f "${FILEPATH}"; then
    echo "ERROR: pg_dump failed" >&2
    # Emit failure metric or remove success metric
    echo 'trident_db_backup_success 0' > "${METRIC_FILE}"
    exit 1
fi

# Encrypt if key/gpg is available
if [ -n "${BACKUP_ENCRYPTION_KEY:-}" ]; then
    # If symmetric encryption key is provided via openssl
    openssl enc -aes-256-cbc -salt -in "${FILEPATH}" -out "${FILEPATH}.enc" -k "${BACKUP_ENCRYPTION_KEY}"
    mv "${FILEPATH}.enc" "${FILEPATH}"
elif command -v gpg >/dev/null 2>&1 && [ -n "${BACKUP_GPG_RECIPIENT:-}" ]; then
    gpg --encrypt --recipient "${BACKUP_GPG_RECIPIENT}" --output "${FILEPATH}.gpg" "${FILEPATH}"
    mv "${FILEPATH}.gpg" "${FILEPATH}"
fi

# Generate SHA-256 checksum
sha256sum "${FILEPATH}" > "${FILEPATH}.sha256"

# Off-site upload if S3 destination is configured
if [ -n "${BACKUP_S3_BUCKET:-}" ]; then
    if command -v aws >/dev/null 2>&1; then
        aws s3 cp "${FILEPATH}" "s3://${BACKUP_S3_BUCKET}/${FILENAME}"
        aws s3 cp "${FILEPATH}.sha256" "s3://${BACKUP_S3_BUCKET}/${FILENAME}.sha256"
    elif command -v s3cmd >/dev/null 2>&1; then
        s3cmd put "${FILEPATH}" "s3://${BACKUP_S3_BUCKET}/${FILENAME}"
        s3cmd put "${FILEPATH}.sha256" "s3://${BACKUP_S3_BUCKET}/${FILENAME}.sha256"
    fi
fi

# Emit success metric for node_exporter textfile collector and TridentDatabaseBackupFailed alert
cat <<EOF > "${METRIC_FILE}"
# HELP trident_db_backup_success Last backup success status (1 = success, 0 = failure)
# TYPE trident_db_backup_success gauge
trident_db_backup_success 1
# HELP trident_db_backup_last_timestamp_seconds Timestamp of the last successful backup
# TYPE trident_db_backup_last_timestamp_seconds gauge
trident_db_backup_last_timestamp_seconds $(date +%s)
EOF

echo "Backup completed successfully: ${FILEPATH}"
