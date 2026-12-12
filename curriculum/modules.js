'use strict';
// Commands are learner examples. The server supplies seed and verifier independently.
const advanced = [], streams = [];
function lesson(track, mode, title, summary, explain, stages, task, hint, steps, experiment, reflect, quiz, config={}) {
  const [question,choices,correct,why] = quiz;
  const commands=steps.map(([code,note])=>({session:'A',code,note}));
  track.push({
    id:track.length+1,title,summary,mode,minutes:mode==='model'?15:20,level:'Intermediate',
    explain, nodes:stages.map(x=>x[0]),states:stages.map(([node,label,detail],active)=>({label,detail,active})),
    task,hint,commands,solution:commands.length?commands.map(x=>x.code).join('\n'):why,
    experiment,reflect,question,choices,correct,why,...config
  });
}
const orders='db.orders.insertMany([{_id:1,customer:7,total:12},{_id:2,customer:7,total:9},{_id:3,customer:8,total:30}]);';
lesson(advanced,'mongo','Freeze an invoice address','Separate the address printed at checkout from a mutable customer profile.',
['A customer can move after paying an invoice. Fetching today’s profile to render a historical bill silently changes the document the buyer saw. Retain the customer reference for current contact details and embed the small piece of history that must stay fixed.',
'Keep that copy bounded. An array containing every invoice on the customer record grows forever and makes unrelated purchases contend on one document. Here each invoice is a separate write boundary.'],
[['Profile','Before checkout','Customer 7 lives in Hue. Two orders reference that customer.'],['Invoice','Capture','Only order 1 is being finalized. Copy its billing city into billing.city.'],['Move','After checkout','Update the profile to Hanoi. A reprint should still show Hue.']],
'Read customer 7. Capture the original city under billing.city on order 1. Change the profile city to Hanoi. Keep the customer ID on the order and leave order 2 alone.',
'Use $set with a dotted field name. Copy the value before updating the profile.',
[['db.customers.findOne({_id:7})','Inspect the current address.'],['db.orders.updateOne({_id:1},{$set:{"billing.city":db.customers.findOne({_id:7}).city}})','Embed the immutable snapshot.'],['db.customers.updateOne({_id:7},{$set:{city:"Hanoi"}})','Move the customer.'],['db.orders.find({customer:7})','Compare both orders.']],
'Change the city again. Observe which records change, then restore Hanoi.','If checkout and profile changes race, which business event defines the authoritative snapshot?',
['Which field should a reprint use?',['Current profile','Embedded billing city','Most recent order'],1,'The embedded value captures the fact at checkout. The reference still identifies the customer.'],
{seed:orders+'db.customers.insertOne({_id:7,city:"Hue"});',checkMongo:'db.orders.countDocuments({_id:1,customer:7,"billing.city":"Hue"})===1 && db.customers.countDocuments({_id:7,city:"Hanoi"})===1 && db.orders.countDocuments({_id:2,billing:{$exists:false}})===1'});

const events='db.events.insertMany(Array.from({length:5000},(_,i)=>({_id:i,tenant:i%20,seq:i,state:i%3?"closed":"open",tags:[i%2?"web":"api","v1"]})));';
lesson(advanced,'mongo','Cover the newest five events','Use equality and sort order to avoid fetching documents.',
['An index stores ordered keys. With the tenant fixed, descending sequence keys put the newest event first. Asking only for fields available in the index can avoid fetching full documents. The default _id projection can spoil that plan.',
'Read executionStats instead of comparing elapsed milliseconds on a tiny dataset. Check rows returned, keys examined and documents examined together. Zero examined documents is meaningless if no rows matched.'],
[['Filter','Tenant 7','250 of 5,000 events belong to tenant 7.'],['Index','Newest first','An equality prefix isolates a contiguous segment. Read its first five descending keys.'],['Projection','Covered read','Exclude _id and return just tenant and seq from the index.']],
'Create {tenant:1,seq:-1}. Store the executionStats object for the covered top-five query in result.',
'Use .find({tenant:7},{_id:0,tenant:1,seq:1}).sort({seq:-1}).limit(5).explain("executionStats").executionStats.',
[['db.events.find({tenant:7}).sort({seq:-1}).limit(5).explain("executionStats").executionStats','Read the baseline.'],['db.events.createIndex({tenant:1,seq:-1})','Build the equality and sort index.'],['result=db.events.find({tenant:7},{_id:0,tenant:1,seq:1}).sort({seq:-1}).limit(5).explain("executionStats").executionStats','Look for five returns and zero document fetches.']],
'Include state in the projection and compare document fetches.','What would a wider covering index cost on every insert?',
['What can force a document fetch?',['A limit','Fixing the tenant','Returning a field absent from the index'],2,'The server needs a source for the missing value.'],
{seed:events,checkMongo:'result?.nReturned===5 && result.totalDocsExamined===0 && result.totalKeysExamined===5 && db.events.getIndexes().some(i=>i.key.tenant===1 && i.key.seq===-1)'});

lesson(advanced,'mongo','Index the active queue','Combine a multikey index with a partial filter and inspect its eligibility.',
['A multikey index produces entries for array values. A partial index excludes whole documents before those entries are created. Together they let you index only relevant tags on active work.',
'For the planner to use this partial index safely, the query must imply the filter. A query for every web event could also need closed records that the index omits.'],
[['5,000 events','All rows','Every document contains a two-element tags array.'],['Open only','Partial filter','Only every third sequence is open, leaving 1,667 records.'],['Tag entries','Multikey','Each eligible array contributes separate web or api and v1 entries.']],
'Create a partial index on tags for state open. Count open web events into result. Inspect the winning plan.',
'Use partialFilterExpression:{state:"open"} and match a scalar against tags.',
[['db.events.createIndex({tags:1},{partialFilterExpression:{state:"open"}})','Only index open events.'],['result=db.events.countDocuments({state:"open",tags:"web"})','Open web sequences are 3, 9, 15 and so on.'],['db.events.find({state:"open",tags:"web"}).explain().queryPlanner.winningPlan','Inspect the actual choice. A valid index need not win.']],
'Remove state from the query and explain again.','Can the same partial index return a complete list of closed events?',
['Which query is eligible?',['Open web events','All web events','Closed web events'],0,'Only the first query guarantees that excluded documents are irrelevant.'],
{seed:events,checkMongo:'result===833 && db.events.getIndexes().some(i=>i.key.tags===1 && i.partialFilterExpression?.state==="open")'});

lesson(advanced,'mongo','Expire sessions without losing history','Create a TTL policy and separate logical expiry from physical cleanup.',
['A TTL index uses a BSON date and a background cleanup process. A document can still exist after its deadline. A login check must enforce the deadline when reading it.',
'Use expireAfterSeconds zero to store absolute deadlines. A record without a date on that indexed field will not age out through this policy.'],
[['Issue','Two sessions','One session is already expired. Another is valid for one hour.'],['Read','Reject expired','The filter compares expiresAt to now. Only fresh qualifies.'],['Sweep','Clean later','The background worker may delete the expired session later. Never wait for removal to enforce access.']],
'Index expiresAt for absolute expiry. Save an array of active session documents in result. Keep the audit record without a deadline.',
'Use a single-field date index and query with $gt:new Date().',
[['db.sessions.find()','Inspect types and the missing field.'],['db.sessions.createIndex({expiresAt:1},{expireAfterSeconds:0})','Enable the asynchronous sweep.'],['result=db.sessions.find({expiresAt:{$gt:new Date()}}).toArray()','Enforce the deadline at read time.']],
'Read all records twice during practice. Cleanup timing can vary.','How would a string timestamp behave?',
['Which mechanism enforces a strict deadline?',['Waiting 60 seconds','A read-time date check','A unique index'],1,'TTL removes old data asynchronously. Authorization must reject an expired record even while it remains present.'],
{seed:'db.sessions.insertMany([{_id:"old",expiresAt:new Date(Date.now()-60000)},{_id:"fresh",expiresAt:new Date(Date.now()+3600000)},{_id:"audit"}]);',checkMongo:'result?.length===1 && result[0]._id==="fresh" && db.sessions.countDocuments({_id:"audit"})===1 && db.sessions.getIndexes().some(i=>i.key.expiresAt===1 && Number(i.expireAfterSeconds)===0)'});

lesson(advanced,'mongo','Join orders without losing guests','Trace the changing cardinality of a lookup and unwind.',
['A lookup returns an array, even when the foreign field is unique. An unregistered buyer produces an empty array. By default unwind drops such an order and understates revenue.',
'Keep the original row when its joined array is empty, then supply a display label for missing names. Compare the sum of totals before and after the join.'],
[['Orders','Start','Three orders total 51. Two share customer 7.'],['Profiles','Left join','There is one profile for customer 7 and none for 8.'],['Totals','Keep guests','Mai contributes 21 and Guest contributes 30.']],
'Use $lookup, $unwind and $group. Return {_id:name,revenue:sum} for Mai and Guest as an array in result.',
'Set preserveNullAndEmptyArrays:true. Use $ifNull to label Guest.',
[['db.orders.find()','Check original revenue.'],['result=db.orders.aggregate([{$lookup:{from:"customers",localField:"customer",foreignField:"_id",as:"profile"}},{$unwind:{path:"$profile",preserveNullAndEmptyArrays:true}},{$group:{_id:{$ifNull:["$profile.name","Guest"]},revenue:{$sum:"$total"}}}]).toArray()','Preserve the unmatched order and group by display name.']],
'Remove preserveNullAndEmptyArrays and compare revenue.','What happens if several profiles match the same order?',
['Why could revenue increase after a join?',['Missing profiles','Sorting','Multiple foreign matches per order'],2,'Unwinding multiple matches duplicates the input total.'],
{seed:orders+'db.customers.insertOne({_id:7,name:"Mai"});',checkMongo:'result?.length===2 && result.some(r=>r._id==="Guest" && r.revenue===30) && result.some(r=>r._id==="Mai" && r.revenue===21)'});

lesson(advanced,'mongo','Build a running sales dashboard','Combine window functions and facets on one stream of orders.',
['A group collapses input rows. A window adds context to each row while retaining it. Partition by customer and use a stable sort key for a reproducible running total.',
'A facet sends its input to independent subpipelines. Keep their outputs bounded. A dashboard returning every historical row in one document cannot scale indefinitely.'],
[['Partition','Buyer 7','Amounts 12 and 9 share a partition.'],['Window','Running total','A cumulative sum gives 12 then 21. Buyer 8 starts over at 30.'],['Facet','Two panels','Return one headline count and the latest three rows together.']],
'Use $setWindowFields with running totals per customer and $facet with headline and rows. Store the first output document in result.',
'Use a documents window from unbounded to current and an explicit final sort.',
[['result=db.orders.aggregate([{$setWindowFields:{partitionBy:"$customer",sortBy:{_id:1},output:{running:{$sum:"$total",window:{documents:["unbounded","current"]}}}}},{$facet:{headline:[{$count:"count"}],rows:[{$sort:{_id:-1}},{$limit:3}]}}]).toArray()[0]','Compare the headline count with the three running totals in descending ID order.']],
'Add a fourth order and explain why a bounded panel and headline differ.','Why partition before computing the sum?',
['Which stage retains the row while adding a cumulative sum?',['$setWindowFields','$group','$count'],0,'Window functions compute over neighbors without removing the original rows.'],
{seed:orders,checkMongo:'result?.headline?.[0]?.count===3 && result.rows.map(x=>x.running).join(",")==="30,21,12"'});
lesson(advanced,'mongo','Read WiredTiger cache pressure','Take two live samples and distinguish occupancy from eviction work.',
['WiredTiger caches working pages. Current bytes describe an instantaneous level. Pages read into cache is a counter accumulated since process start. A large cache by itself is not evidence of a slowdown.',
'Read the same range twice. A small synthetic collection can already be hot from insertion. The second scan need not reduce disk reads if another workload competes or the first scan was already cached.'],
[['Sample','Baseline','Save the cache counters before scanning.'],['Range scan','Read','Read 5,000 documents. Returning just the count keeps terminal output small.'],['Delta','Interpret','Subtract read counters. Compare occupancy with the configured limit. Do not subtract capacity.']],
'Save two WiredTiger cache samples in before and after. Put the nonnegative difference of pages read into cache in result.',
'Use db.serverStatus().wiredTiger.cache. The key includes spaces.',
[['before=db.serverStatus().wiredTiger.cache; before["bytes currently in the cache"]','Read the occupancy gauge.'],['db.events.find({seq:{$gte:0}}).itcount()','Consume the cursor.'],['after=db.serverStatus().wiredTiger.cache; result=Number(after["pages read into cache"])-Number(before["pages read into cache"])','A zero delta is a valid observation.']],
'Repeat with an index and compare documents examined as well as cache reads.','Which counters would you correlate with latency before changing the cache limit?',
['What is evidence of cache read activity during an interval?',['Configured capacity','A positive read counter delta','A large document count'],1,'A change in cumulative page reads captures activity during that interval. It does not isolate your query.'],
{seed:events+'globalThis.before=null;globalThis.after=null;',checkMongo:'before!=null && after!=null && result>=0 && result===Number(after["pages read into cache"])-Number(before["pages read into cache"])'});

lesson(advanced,'mongo','Find a write in the oplog','Correlate a majority-acknowledged insert with a real replication log entry.',
['A replica set records a logical history in local.oplog.rs. Its rolling retention window depends on write activity. Journal records help local recovery, while the oplog lets another member fetch changes. A checkpoint persists a consistent storage snapshot.',
'This single-member set can acknowledge a majority on its own. Seeing the entry does not demonstrate replication to another host.'],
[['Client','Insert','Write one marker with a stable ID.'],['Primary','Acknowledge','The only voting member satisfies majority here.'],['Oplog','Locate','Filter the insert namespace and marker ID. The timestamp is an ordering token.']],
'Insert {_id:"probe",n:1} into markers with majority and j:true. Save the newest matching insert oplog entry in result.',
'Use db.getSiblingDB("local").getCollection("oplog.rs") and sort by reverse natural order.',
[['db.markers.insertOne({_id:"probe",n:1},{writeConcern:{w:"majority",j:true}})','Request durable acknowledgment.'],['result=db.getSiblingDB("local").getCollection("oplog.rs").find({op:"i",ns:"workshop.markers","o._id":"probe"}).sort({$natural:-1}).limit(1).toArray()[0]','Match namespace and ID, then read the newest entry.']],
'Update the marker and compare the update entry with the insert.','How could a busy period shorten a recovery window?',
['Can a single-member majority prove a second copy exists?',['Yes, by definition','Only with j:true','No'],2,'One vote is enough in this topology. Journal durability and replica count answer different questions.'],
{seed:'db.createCollection("markers");',checkMongo:'result?.ns==="workshop.markers" && result.op==="i" && result.o._id==="probe" && result.ts!=null && db.markers.countDocuments({_id:"probe",n:1})===1'});

lesson(advanced,'mongo','Rehearse an idempotent backfill','Resume a partial copy safely, then reconcile values instead of trusting row counts.',
['A restart may encounter IDs copied before a crash. An insert-only loop stops on duplicates. A replacement upsert keyed by a stable ID converges for a frozen source, including a stale target row.',
'Real migrations also need an ordered change capture boundary, durable resume tokens, delete handling and a final writer fence. A local snapshot rehearsal does not guarantee a safe live cutover.'],
[['Source','Read','Three immutable records form the expected set.'],['Target','Repair','The first target row has an incorrect amount. Repair it before filling the missing rows.'],['Retry','Replay','Execute the same bulk operation again. A successful retry leaves exactly three matching documents.']],
'Copy orders into archive with replacement upserts. Run the copy twice. Save the second bulkWrite response in result.',
'Construct a replaceOne per source row. Include upsert:true and filter by _id.',
[['db.archive.find()','Inspect the bad partial copy.'],['ops=db.orders.find().toArray().map(d=>({replaceOne:{filter:{_id:d._id},replacement:d,upsert:true}})); db.archive.bulkWrite(ops)','Repair and copy.'],['result=db.archive.bulkWrite(ops)','Inspect matchedCount, modifiedCount and upsertedCount.']],
'Corrupt a target total while preserving row count. Recheck, repair and retry.','Why does this copy fail to remove an extra row deleted from the source?',
['What proves two collections agree?',['Matching keys and values in a stable snapshot','Equal counts alone','An empty write queue'],0,'Counts conceal changed values and substituted keys. A stable boundary is necessary for comparison.'],
{seed:orders+'db.archive.insertOne({_id:1,customer:7,total:900});',checkMongo:'result?.matchedCount===3 && result.modifiedCount===0 && result.upsertedCount===0 && EJSON.stringify(db.orders.find().sort({_id:1}).toArray())===EJSON.stringify(db.archive.find().sort({_id:1}).toArray())'});

function model(title,summary,explain,stages,task,hint,solution,experiment,reflect,quiz) {
  lesson(advanced,'model',title,summary,explain,stages,task,hint,[],experiment,reflect,quiz,{solution});
}
model('Choose a consistency contract','Trace an acknowledged payment through an election in a three-member model.',
['Three voting data-bearing members start on the same history. A network partition isolates the primary before it learns it lost its majority. Assume a write is acknowledged locally and never reaches a secondary. A new majority can elect a different primary whose history excludes that write.',
'A journal helps local crash recovery. It cannot force another voter to receive an operation. A timeout leaves the outcome uncertain. Use a stable business key when retrying and reconcile before issuing another debit.'],
[['Primary A','Local ACK','Only A records payment 42 before separation.'],['B and C','Election','B has the votes to become primary. Neither B nor C has payment 42.'],['Rejoin','Reconcile','A returns to the common history. The unreplicated change can roll back.']],
'Compare w:1 with a majority write under this exact delivery schedule. Predict what each client can know.','Count copies at the moment the response is sent.',
'Only the local write can succeed before the split. A majority acknowledgment needs another voting data-bearing member. A timeout does not prove absence. Check payment 42 on the authoritative history before retrying.',
'Now let B persist the write before the partition. Reconsider which histories can win an election.','What does causal consistency add for a client that reads from a secondary after its own write?',
['Which result is possible for the isolated write?',['It becomes majority committed from a local journal alone','It is rolled back on rejoin','It must appear on C immediately'],1,'The winning majority never received the isolated change.']);
model('Select a shard key under skew','Predict routing and write concentration for a high-volume tenant.',
['Assume three shards with balanced historical ranges and 9,000 writes per second. One customer sends 7,200. Hashing tenant alone distributes different customers, yet every occurrence of that one value still hashes identically.',
'A bucket derived from order ID can spread the large tenant over multiple ranges when the ranges are split and distributed. Reads without the bucket then need several targets. Cardinality, frequency and monotonicity each matter.'],
[['Router','Target','An equality filter with the full shard key identifies a range.'],['Tenant 7','Hot range','7,200 writes per second for one value already exceed a 4,000/s shard budget.'],['Buckets','Distribute','Three equally active buckets on three different shards average 2,400/s each for the hot tenant alone.']],
'Choose between hashed tenant and tenant plus bucket. Compute nominal load and specify which requests fan out.','Hashing cannot split identical values.',
'Use a distributed bucket suffix for the hot tenant if reads can afford fan-out. Under even placement add 600/s per shard from the other tenants for about 3,000/s. Validate placement and demand with real traces.',
'Assign two hot buckets to one shard. Compute its load before considering other tenants.','Which access pattern is harmed by an order-specific bucket?',
['What keeps one hashed tenant hot?',['All identical keys hash to one value','Hashing creates one key per record','A router duplicates each write'],0,'One shard-key value cannot be divided across chunks.']);

lesson(advanced,'mongo','Restore a snapshot without losing BSON types','Rehearse a logical restore into a fresh collection and catch silent date conversion.',
['A JSON round trip can preserve the number of invoices while changing a BSON date to text. A date range query then misses the restored invoice. Compare the two representations before trusting a count.',
'This rehearsal uses a tiny frozen source and an in-memory Extended JSON archive. A real backup needs durable storage outside the failure domain, consistent capture across collections, and separate validation of indexes, permissions and any log replay. This exercise does not provide point-in-time recovery.'],
[['Source','Inspect','Invoice 71 has a BSON date at midnight UTC.'],['JSON','Detect loss','The ISO string looks correct, but its BSON type changes.'],['Restore','Verify','Parse Extended JSON and compare the value, type and date query.']],
'Inspect the flawed import in preview. Restore invoices into restored with the same ID, total and date. Leave the source intact.',
'Use EJSON.stringify and EJSON.parse to preserve the BSON date.',
[['db.preview.aggregate([{$project:{type:{$type:"$paidAt"}}}])','The preview contains a string.'],
['snapshot=EJSON.stringify(db.invoices.find().toArray())','Inspect the $date wrapper.'],
['db.restored.insertMany(EJSON.parse(snapshot))','Load an empty target.'],
['db.restored.find({paidAt:{$gte:ISODate("2026-12-01")}})','Compare this query against preview.']],
'Change the restored date by one day. Count the rows again and rerun the check.','How would you detect writes made after the snapshot was taken?',
['Which test catches a text timestamp?',['Count the invoices','Check the BSON type and a date-range query','Check the collection name'],1,'A string may look identical when printed. Validate the operations your application relies on.'],
{seed:'db.invoices.insertOne({_id:71,total:49,paidAt:ISODate("2026-12-01")}); db.preview.insertMany(JSON.parse(JSON.stringify(db.invoices.find().toArray())));',
checkMongo:'db.restored.countDocuments({})===1 && db.restored.countDocuments({_id:71,total:49,paidAt:ISODate("2026-12-01")})===1 && db.invoices.countDocuments({_id:71,total:49,paidAt:ISODate("2026-12-01")})===1'});

lesson(streams,'redis','Protect a cache entry from a stale fill','Use a conditional set and an expiration in one live Redis command.',
['Two workers see a cache miss. The newer result reaches Redis first. A late writer that blindly sets the key can replace a better value. NX gives first-writer-wins semantics during the lifetime of the key. It cannot tell which result is truly newer.',
'Combining SET and EX avoids a crash window between setting the value and attaching a TTL. All commands in this exercise use space-separated arguments.'],
[['Miss','Inspect','A missing key has TTL -2.'],['Fill','Create','Write fresh with NX EX 600 to attach an expiry atomically.'],['Race','Retry','A second NX returns nil and the original value stays.']],
'Create report with value fresh and a ten-minute TTL. Attempt a second conditional fill with stale. Verify the surviving value and remaining lifetime.',
'SET report fresh NX EX 600 combines the checks in one command.',
[['TTL report','Look for -2.'],['SET report fresh NX EX 600','Create the cache entry.'],['SET report stale NX EX 600','Observe the rejected fill.'],['GET report\nTTL report','Inspect the value and deadline.']],
'Use PERSIST report and inspect TTL again. Reset before retrying.','How does first-writer-wins differ from version-aware caching?',
['What does TTL -1 mean?',['Key absent','One second left','Key exists without an expiry'],2,'A persistent key exists but has no scheduled deadline.'],
{seed:[],verify:async query=>{const ttl=await query(['TTL','report']);return await query(['GET','report'])==='fresh' && ttl>0 && ttl<=600;}});
lesson(streams,'redis','Count work without lost updates','Increment a single hash field atomically while preserving another field.',
['A client-side read followed by a write can lose a concurrent update. HINCRBY applies the increment at Redis, where another command cannot interleave with that one operation.',
'Two increments are still two independent operations. A client retry can double-count an acknowledged increment whose response was lost.'],
[['Queue','Baseline','The hash contains 7 processed jobs and 2 failed jobs.'],['Worker A','Add 4','HINCRBY returns the updated counter of 11.'],['Worker B','Add 3','The following increment sees 11. The result is 14.']],
'Apply worker deltas +4 and +3 to jobs processed. Read the failed count without modifying it.',
'Use HINCRBY jobs processed followed by the delta.',
[['HGET jobs processed','See the starting value.'],['HINCRBY jobs processed 4','Apply the first worker delta.'],['HINCRBY jobs processed 3','Apply the next delta.'],['HGET jobs failed','Verify the independent field.']],
'Replay the last increment. Explain why command atomicity does not provide exactly-once delivery.','Where would you store an idempotency key?',
['How can two successful increments lose a business invariant?',['Redis never serializes writes','An ambiguous retry counts the same job twice','Hashes cannot contain integers'],1,'Atomic increments prevent a lost update, but they do not identify duplicate events.'],
{seed:['HSET jobs processed 7 failed 2'],verify:async query=>await query(['HGET','jobs','processed'])==='14' && await query(['HGET','jobs','failed'])==='2'});
module.exports={sql:require('./postgres.json'),internals:require('./internals.json'),advanced,
  incidents:require('./incidents.json'),compare:require('./compare.json'),streams:[...streams,...require('./kafka.json')]};

