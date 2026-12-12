#!/bin/bash
set -euo pipefail
cd /course
/usr/local/bin/node --version
mongod --fork --logpath /tmp/mongo.log --bind_ip 127.0.0.1 --replSet practice \
  --dbpath /data/db --oplogSize 50 --wiredTigerCacheSizeGB 0.25 || { tail /tmp/mongo.log; exit 1; }
mongosh --quiet --norc --eval '
try {
  rs.initiate({_id:"practice",members:[{_id:0,host:"localhost:27017"}]})
} catch(err) {
  if (err.codeName !== "AlreadyInitialized") throw err
}
for (let i=0; i<150; i++) {
  if (db.hello().isWritablePrimary) quit(0)
  sleep(100)
}
quit(1)'
exec /usr/local/bin/node app/server.js
