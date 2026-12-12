// The web lesson and shell helpers share the same teaching text and answers.
const lessonFs = require("fs")
const lessonPath = require("path")
const lessonFile = [
  lessonPath.join(process.cwd(), "mongodb/lessons/lessons.json"),
  lessonPath.join(process.cwd(), "lessons.json")
].find(path => lessonFs.existsSync(path))
if (!lessonFile) throw Error("Cannot find lessons.json. Start in the course root or lesson directory.")
const lessons = JSON.parse(lessonFs.readFileSync(lessonFile, "utf8"))

const checks = [
  {
    verify() {
      return db.orders.countDocuments({_id:"o1", buyer:"Mai", total:24, placedAt:{$type:"date"}}) === 1
    },
    feedback: "Check the field names, numeric total and BSON date.",
    takeaway: "A repeated _id raises E11000. The original order stays intact."
  },
  {
    verify() { return rows([{buyer:"An", total:35}, {buyer:"Mai", total:20}]) },
    feedback: "Check the inclusive boundary, unpaid orders, sort direction and extra fields.",
    takeaway: "The unpaid 80 disappears before sorting. An inclusive filter keeps Mai."
  },
  {
    verify() {
      return db.stock.countDocuments({}) === 2 && !!db.stock.findOne({_id:"tea", qty:2}) &&
        !!db.stock.findOne({_id:"coffee", qty:8})
    },
    feedback: "Expect 2 teas, 8 coffees and no discontinued item.",
    takeaway: "The second write no longer matches. A separate read then write leaves a race."
  },
  {
    verify() { return rows([{_id:"B"}]) },
    feedback: "Only B qualifies. Project just _id and consume the cursor.",
    takeaway: "In A, tea satisfies the first predicate and coffee satisfies the second."
  },
  {
    verify() { return rows([{_id:"coffee", revenue:20}, {_id:"tea", revenue:12}]) },
    feedback: "Expect coffee 20 then tea 12. Exclude unpaid lines before grouping.",
    takeaway: "Two paid orders become three lines. After unwind, summing 1 counts lines."
  },
  {
    verify() {
      const p = plan()
      return db.events.getIndexes().some(index => JSON.stringify(index.key) === '{"tenant":1,"seq":-1}') &&
        p.nReturned === 5 && p.totalDocsExamined <= 5 && p.totalKeysExamined <= 6
    },
    feedback: "Check index key order and the number of keys and documents examined.",
    takeaway: "Adjacent keys already have the required order. Maintaining the index adds write work."
  },
  {
    verify() {
      return !!db.accounts.findOne({_id:"A", balance:70}) && !!db.accounts.findOne({_id:"B", balance:50})
    },
    feedback: "The outside reader should see A=70 and B=50. Did you commit?",
    takeaway: "The session sees its own debit. The outside reader sees the updated balances after commit."
  },
  {
    verify() {
      return result?.operationType === "insert" && result.ns?.coll === "orders" &&
        result.documentKey?._id === "late" && result.fullDocument?.total === 42 && !!result._id
    },
    feedback: "Capture the insert event, including its resume token.",
    takeaway: "event._id is the resume token. documentKey._id identifies the order."
  }
]

function rows(expected) {
  return Array.isArray(result) && result.length === expected.length &&
    expected.every((row, i) => result[i] && Object.keys(result[i]).length === Object.keys(row).length &&
      Object.keys(row).every(key => row[key] === result[i][key]))
}

globalThis.plan = function() {
  const stats = db.events.find({tenant:7}).sort({seq:-1}).limit(5).explain("executionStats").executionStats
  const {nReturned, totalDocsExamined, totalKeysExamined} = stats
  return {nReturned, totalDocsExamined, totalKeysExamined}
}

globalThis.begin = function(n) {
  if (db.getName() !== "practice") throw Error("Lessons require the practice database.")
  const lesson = lessons[n - 1]
  const grader = checks[n - 1]
  if (!Number.isInteger(n) || !lesson || !grader) throw Error("Choose a lesson between 1 and 8.")

  globalThis.result = null
  globalThis.stream = null
  if (n === 2) db.orders.insertMany([
    {buyer:"Mai", status:"paid", total:20},
    {buyer:"An", status:"paid", total:35},
    {buyer:"Lan", status:"pending", total:80},
    {buyer:"Bao", status:"paid", total:15},
    {buyer:"Ly", status:"pending", total:26}
  ])
  if (n === 3) db.stock.insertMany([
    {_id:"tea", qty:5},
    {_id:"coffee", qty:8},
    {_id:"cake", qty:1, discontinued:true}
  ])
  if (n === 4 || n === 5) db.orders.insertMany([
    {_id:"A", status:"paid", items:[{sku:"tea", qty:1, price:3}, {sku:"coffee", qty:4, price:5}]},
    {_id:"B", status:"paid", items:[{sku:"tea", qty:3, price:3}]},
    {_id:"C", status:"pending", items:[{sku:"coffee", qty:10, price:5}]}
  ])
  if (n === 6) db.events.insertMany(Array.from({length:10000}, (_, seq) => ({tenant:seq % 100, seq})))
  if (n === 7) {
    db.accounts.insertMany([{_id:"A", balance:100}, {_id:"B", balance:20}])
    globalThis.s = db.getMongo().startSession()
    globalThis.accounts = s.getDatabase("practice").accounts
  }
  if (n === 8) db.createCollection("orders")

  globalThis.task = () => print(n + " / " + lessons.length + "   " + lesson.title + "\n\n" + lesson.task)
  globalThis.hint = () => print(lesson.hint)
  globalThis.answer = () => print(lesson.answer)
  globalThis.check = function() {
    const ok = grader.verify()
    print(ok ? "PASS • " + grader.takeaway : "Try again • " + grader.feedback)
    return ok
  }
  globalThis.solutionText = lesson.answer
  task()
}

if (process.env.LESSON !== "test") begin(Number(process.env.LESSON))
