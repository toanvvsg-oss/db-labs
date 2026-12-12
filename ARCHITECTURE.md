# Database labs implementation plan

## First milestone

Ship the eight existing MongoDB exercises as a local, single-learner web track.
Use platform-labs as the design reference for a catalog, progress, split lesson
and terminal view, checks, hints and reset. Keep postgres-cnpg independent.
Do not run any existing chaos scripts. Keep the original MongoDB CLI intact.

## Boundaries and ownership

* UI worker owns app/web/{index.html,app.css,app.js}. Use plain HTML/CSS/JS.
* Content worker owns mongodb/lessons/{lessons.json,course.js,test.js}.
  Port ../mongodb-deep-dive/lessons. Retain real shell tasks, fixtures and checks.
* Server worker owns app/server.js and backend tests in tests/server*. Use
  Node built-ins and a persistent, piped mongosh process. No host execution.
* Lead owns kind, Docker, documentation, integration and browser tests.

## Contract

Node runs as uid 999 in a MongoDB container with /usr/local/bin/node, cwd /course,
server /course/app/server.js, static files /course/app/web and lessons
/course/mongodb/lessons. MongoDB is already primary at 127.0.0.1:27017,
database practice. Bind HTTP 127.0.0.1:8710 inside the pod for port-forward.
Serve /, /app.css, /app.js. GET /api/lessons returns the lessons.json array.
Each entry has integer id 1..8, title, level, minutes (integer), summary,
explain (array of paragraphs), diagram (plain multiline text), predict, task,
hint, answer (runnable shell string), experiment and reflect (all strings).
Render as text, never HTML. Store progress locally in the browser.

POST /api/start {id} starts or resets a lesson, terminates old shell, clears
only practice, sets LESSON env, loads course.js and waits for readiness.
POST /api/run {id,code} executes multiline mongosh input in that session.
POST /api/check {id} runs check() and returns a boolean passed in addition
to output. All POSTs return JSON {output:string,passed?:boolean}, errors
non-2xx {error:string}. JSON only, require X-Lab: 1 on POST. Validate Host
(localhost or 127.0.0.1 port 8710) and Origin when present. No CORS.
Serialize actions, bound input, output and wait time. Reject stale lesson IDs.
course.js exposes task(),hint(),answer(),check(),plan() as before, check()
returns boolean. No interactive-only commands needed. Keep test.js runnable
using LESSON=test mongosh practice --quiet --file course.js test.js from
/course/mongodb/lessons. Use no third-party libraries, installs, downloads,
CDNs or package managers. No external services, Git pushes or commits.

## Lifecycle and trust

Dedicated kind cluster db-labs-mongo with separate kubeconfig, pinned cached
images, never pull, no host mounts, service tokens or external service.
Single-member set for transactions and streams. Empty disposable storage.
Only a trusted local learner may use this. mongosh runs arbitrary JavaScript
with container permissions. Do not expose it to a network or use secrets.
Do not assume default kind networking enforces NetworkPolicy.

## Multi-track course

The home catalog links to #mongodb, #postgres and #cnpg. The original
#lesson-N URLs and MongoDB completion keys remain valid. PostgreSQL Fundamentals
and CloudNativePG use #postgres-N and #cnpg-N with separate browser progress.
Each guide contains a worked example, observations and a scored question.
Completion records understanding of an example, never execution of a cluster drill.

GET /api/guides returns two fixed arrays, postgres and cnpg. The course ConfigMap includes the guide JSON and reviewed source text
from postgres-cnpg/lessons. The source viewer renders text only. Run
`python3 postgres-cnpg/pack-sources.py` after editing a lab or helper, review
the resulting sources.json for sensitive data, then run `node --test tests/server.test.js`.
Do not include live credentials, kubeconfigs or runtime logs. Guide routes
make no shell requests. No browser route runs kubectl, accepts a script path or provisions
a cluster. Keep the CNPG cluster and operator lifecycle separate.

## Workshops

The six workshop routes are sql, internals, advanced, incidents, compare
and streams. GET /api/workshops exposes lessons without fixtures and
verification queries. POST /api/{pg,mongo,redis}/{start,run,check} selects
a live lesson by key, such as sql-3. Model lessons use client-side questions.
The B-tree model illustrates a leaf split with bounded capacity. Kafka,
CockroachDB, sharding and elections use models or recorded measurements.

One learner shares one disposable pod. PostgreSQL accepts loopback TCP
for learner on practice only. The privileged socket stays inside the PG
container. Two independent connections keep transactions open across
requests. A fresh connection checks committed results. Redis uses a
restricted command set and a dedicated disposable instance. Advanced
mongosh exercises use workshop, separate from the introductory practice
database. These boundaries support learning with trusted inputs. The
mongosh process can execute arbitrary JavaScript inside its container.

Progress is stored by browser origin under database-labs keys. Preserve
track names and numeric lesson IDs across releases. Append new lessons.
Backups use db-labs/1 and contain known lesson records only. Browser tests
exercise restore after clearing storage and repeat import with newer notes.

Run node --test tests/server.test.js and ./tests/browser locally. Before
forwarding, run ./lab prepare, ./lab deploy and ./lab test against the
dedicated disposable pod. Run ./lab serve after verification. The live
suite resets practice and checks fresh and solved states. Only reviewed
cached image IDs are accepted. Obtain approval before installing software.
