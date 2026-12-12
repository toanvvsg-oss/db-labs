'use strict';
// A backup only contains known course keys, never SQL session data or unrelated origin storage.
function progressPanel(tracks, entries, render) {
  const panel = element('section', 'learning-record');
  const all = Object.values(tracks);
  const available = all.flatMap(t => entries[t.key].map(l => [t,l]));
  const done = available.filter(([t,l]) => t.completed.has(l.id)).length;
  const title = element('h2','',done+' of '+available.length+' complete');
  const line = element('progress');
  line.max = Math.max(1,available.length);
  line.value = done;
  line.setAttribute('aria-label','Overall progress');
  const resume = readStorage('database-labs:last');
  const recent = available.find(([t,l]) => t.key === resume?.track && l.id === resume.id);
  const next = recent && !recent[0].completed.has(recent[1].id) ? recent :
    available.find(([t,l]) => t===recent?.[0] && !t.completed.has(l.id)) ??
    available.find(([t,l]) => !t.completed.has(l.id));
  const info = element('p','', 'Saved in this browser at '+location.host+'. Export a copy before clearing site data or switching devices. Includes lesson notes, never database contents.');
  const message = element('p','record-status');
  message.setAttribute('role','status');
  const actions = element('div','record-actions');
  const save = button('Export progress','button secondary');
  const restore = button('Import progress','button secondary');
  const picker = element('input');
  picker.type='file';
  picker.accept='.json,application/json';
  picker.hidden=true;
  actions.append(save, restore, picker);
  panel.append(title,line);
  if (next) panel.append(lessonLink(...next,(recent ? 'Continue' : 'Start')+' · '+next[1].title,'record-next'));
  panel.append(info,actions,message);

  const key = (t,field) => storageKey(t,field);
  function snapshot() {
    const data = {format:'db-labs/1',last:resume,tracks:{}};
    for (const t of all) {
      const record = {completed:[...t.completed], recent:t.recent, notes:{}, checks:{}};
      for (const l of entries[t.key]) {
        const note = readStorage(key(t,'notes-'+l.id));
        if (typeof note==='string' && note) record.notes[l.id]=note;
        const checks = readStorage(key(t,'checks-'+l.id));
        if (checks && t.key==='cnpg') record.checks[l.id]=checks;
      }
      data.tracks[t.key]=record;
    }
    return data;
  }
  save.onclick=()=>{
    const link = document.createElement('a');
    link.href=URL.createObjectURL(new Blob([JSON.stringify(snapshot(),null,2)],{type:'application/json'}));
    link.download='database-labs-'+new Date().toISOString().slice(0,10)+'.json';
    link.click();
    setTimeout(()=>URL.revokeObjectURL(link.href),1000);
  };
  restore.onclick=()=>picker.click();
  picker.onchange=async()=>{
    const file = picker.files[0];
    if (!file) return;
    picker.value='';
    try {
      if (file.size>5000000) throw Error('Backup exceeds 5 MB.');
      const data = JSON.parse(await file.text());
      if (data.format!=='db-labs/1'||!data.tracks||!all.some(t=>Array.isArray(data.tracks[t.key]?.completed))) throw Error('Choose a Database Labs backup.');
      const changes=new Map();
      for(const t of all) {
        const incoming=data.tracks[t.key];
        if (!incoming) continue;
        if(!Array.isArray(incoming.completed)) throw Error('Invalid track record.');
        const valid = id=>entries[t.key].some(l=>l.id===id);
        const ids=[...new Set([...t.completed,...incoming.completed.filter(valid)])];
        changes.set(key(t,'completed'),ids);
        if (!t.recent && valid(incoming.recent)) changes.set(key(t,'recent'),incoming.recent);
        for (const l of entries[t.key]) {
          const note=incoming.notes?.[l.id];
          const noteKey=key(t,'notes-'+l.id);
          if(typeof note==='string' && note && note.length<=50000) {
            const local=readStorage(noteKey) || '';
            if (!local.includes(note)) changes.set(noteKey,local ? local+'\n\nImported notes\n'+note : note);
          }
          if(t.key==='cnpg') {
            const checkKey=key(t,'checks-'+l.id);
            const checks=readStorage(checkKey)||{};
            for (const q of [l,...l.checks]) if(incoming.checks?.[l.id]?.[q.question]===q.correct) checks[q.question]=q.correct;
            changes.set(checkKey,checks);
          }
        }
      }
      if (!resume && data.last && available.some(([t,l])=>t.key===data.last.track && l.id===data.last.id)) {
        changes.set('database-labs:last',{track:data.last.track,id:data.last.id});
      }
      for(const [k,v] of changes) localStorage.setItem(k,JSON.stringify(v));
      for(const t of all) {
        t.completed=new Set(readStorage(key(t,'completed'))||[...t.completed]);
        t.recent=readStorage(key(t,'recent'));
      }
      render();
      document.querySelector('.record-status').textContent='Progress merged. Existing completions and notes were kept.';
    } catch(error) {message.textContent='Import failed. '+error.message;}
  };
  try {
    localStorage.setItem('database-labs:storage-test','1');
    localStorage.removeItem('database-labs:storage-test');
  } catch {info.textContent='Browser storage is unavailable. Export progress before leaving this page.';}
  return panel;
}
