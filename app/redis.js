'use strict';
const {createConnection} = require('node:net');
const allowed = new Set('PING SET GET INCR INCRBY DECR DECRBY EXPIRE PERSIST TTL PTTL EXISTS DEL HGET HSET HINCRBY HLEN GETDEL SETNX'.split(' '));
const fail = (message,status=400) => Object.assign(new Error(message),{status});

// Only scalar RESP2 replies are needed for this course. A disposable loopback
// connection carries one command, so no session settings leak between exercises.
function query(parts) {
  return new Promise((resolve,reject)=>{
    const socket=createConnection(6379,'127.0.0.1');
    const finish=(err,result)=>{ socket.destroy(); if(err) reject(err); else resolve(result); };
    const timer=setTimeout(()=>finish(fail('Redis timed out.',504)),3000);
    socket.on('close',()=>clearTimeout(timer));
    socket.on('error',()=>finish(fail('Redis unavailable.',503)));
    socket.on('end',()=>finish(fail('Partial Redis reply.',502)));
    socket.on('connect',()=>socket.write('*'+parts.length+'\r\n'+parts.map(p=>'$'+Buffer.byteLength(p)+'\r\n'+p+'\r\n').join('')));
    let bytes=Buffer.alloc(0);
    socket.on('data',chunk=>{
      bytes=Buffer.concat([bytes,chunk]);
      if(bytes.length>65536) return finish(fail('Reply too large.'));
      const end=bytes.indexOf('\r\n');
      if(end<0) return;
      const header=bytes.toString('utf8',1,end);
      switch(String.fromCharCode(bytes[0])) {
        case '-': return finish(fail(header));
        case '+': return finish(null,header);
        case ':': return finish(null,Number(header));
        case '$':
          if(header==='-1') return finish(null,null);
          if(bytes.length>=end+4+Number(header)) finish(null,bytes.toString('utf8',end+2,end+2+Number(header)));
          break;
        default: finish(fail('Unsupported Redis reply.'));
      }
    });
  });
}
exports.createRedis = () => {
  let current;
  return async (action,key,lesson,code)=>{
    if(action==='start') {
      current=null;
      await query(['FLUSHDB']);
      for(const line of lesson.seed) await query(line.split(' '));
      current=key;
      return {output:'Redis 6.2 ready. Enter one command per line with space-separated arguments.'};
    }
    if(current!==key) throw fail('Start this Redis exercise first.',409);
    if(action==='check') {
      const passed=await lesson.verify(query);
      return {passed,output:passed?'Verified against the live Redis keys.':lesson.hint};
    }
    const lines=code.trim().split(/\r?\n/).filter(s=>s.trim());
    if(lines.length>32) throw fail('Run at most 32 commands at once.');
    const results=[];
    for (const line of lines) {
      const parts=line.trim().split(/\s+/);
      if(!allowed.has(parts[0].toUpperCase())) throw fail('Available commands: '+[...allowed].join(', '));
      const value=await query(parts);
      results.push(value===null?'(nil)':String(value));
      if(results.join('\n').length>65536) throw fail('Reply too large.');
    }
    return {output:results.join('\n')};
  };
};
