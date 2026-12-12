// Run from this directory against an empty, disposable replica set database:
// LESSON=test mongosh practice --quiet --file course.js test.js
if (db.getName() !== "practice" || db.getCollectionNames().length) {
  throw Error("The regression test requires an empty practice database.")
}

const fs = require("fs")
const os = require("os")
const path = require("path")
const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mongo-lessons-"))
const answerFile = path.join(tempDir, "answer.js")

try {
  for (let n = 1; n <= 8; n++) {
    begin(n)
    if (check() !== false) throw Error("Expected a fresh failure for lesson " + n)
    fs.writeFileSync(answerFile, solutionText)
    load(answerFile)
    if (check() !== true) throw Error("Expected the worked answer to pass lesson " + n)
    if (n === 8) stream.close()
    if (n === 7) s.endSession()
    db.dropDatabase()
  }
} finally {
  fs.rmSync(tempDir, {recursive:true, force:true})
}
