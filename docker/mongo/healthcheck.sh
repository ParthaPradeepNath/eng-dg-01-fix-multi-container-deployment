#!/bin/sh
# Reports healthy only when mongod accepts authenticated commands.
# Uses the same root credentials that docker-compose.yml passes to the API.
set -eu

mongosh --quiet \
  --host 127.0.0.1 \
  --username "$MONGO_INITDB_ROOT_USERNAME" \
  --password "$MONGO_INITDB_ROOT_PASSWORD" \
  --authenticationDatabase admin \
  --eval 'quit(db.adminCommand("ping").ok ? 0 : 2)'
