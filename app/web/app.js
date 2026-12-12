'use strict';

const view = document.querySelector('#view');
const catalogLink = document.querySelector('#catalog-link');
const tracks = {
  mongodb: {
    key: 'mongodb', prefix: 'lesson', title: 'MongoDB practice', mode: 'Live database', short: 'BSON', unit: 'labs',
    summary: 'Build from your first BSON document to indexes, transactions, and change streams in a real MongoDB shell.'
  },
  postgres: {
    key: 'postgres', prefix: 'postgres', title: 'PostgreSQL Fundamentals', mode: 'Guided study', short: 'SQL', unit: 'guides',
    summary: 'Trace SQL queries, index plans, row versions, vacuum, locks and write-ahead logging.'
  },
  cnpg: {
    key: 'cnpg', prefix: 'cnpg', title: 'CloudNativePG', mode: 'Recorded experiments', short: 'CNPG', unit: 'guides',
    summary: 'Reason through PostgreSQL operations on Kubernetes, including failover, replication, and recovery.'
  }
};
for (const [key,title,short,mode,summary] of [
  ['sql','PostgreSQL practice','A / B','Two live sessions','See what another transaction can read. Reproduce a lock wait and compare plans in PostgreSQL 17.'],
  ['internals','Database Fundamentals','I/O','Experiments & models','Trace a page read, split a B-tree and explore how databases recover after a crash.'],
  ['advanced','Advanced MongoDB','MQL','Experiments & models','Design a schema, inspect indexes and pipelines, then reason about storage, elections and sharding.'],
  ['incidents','On call','OPS','Incident simulator','Start with an alert. Inspect the evidence, restore service and verify what changed.'],
  ['compare','Engine Comparisons','DB','Comparative studies','Run the same thought experiment against PostgreSQL, MongoDB and CockroachDB.'],
  ['streams','Redis & Kafka','LOG','Live Redis & Kafka models','Practice expiring keys and atomic updates. Trace partition offsets and replay.']
]) tracks[key]={key,title,short,mode,summary,prefix:key,unit:'labs',workshop:true};
const entries = Object.fromEntries(Object.keys(tracks).map(k=>[k,[]]));
let loaded = false;
let currentLab;
let pending = Promise.resolve();

function readStorage(key) {
  try {
    return JSON.parse(localStorage.getItem(key));
  } catch {
    return null;
  }
}

function writeStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Track progress in memory when persistent storage is unavailable.
  }
}

function storageKey(track, name) {
  return `database-labs:${track.key}:${name}`;
}

for (const track of Object.values(tracks)) {
  const saved = readStorage(storageKey(track, 'completed'));
  track.completed = new Set(Array.isArray(saved) ? saved : []);
  track.recent = readStorage(storageKey(track, 'recent'));
}

function finishLesson(track, lesson) {
  track.completed.add(lesson.id);
  writeStorage(storageKey(track, 'completed'), [...track.completed]);
}

function visitLesson(track, lesson) {
  writeStorage('database-labs:last',{track:track.key,id:lesson.id});
  track.recent = lesson.id;
  writeStorage(storageKey(track, 'recent'), lesson.id);
}

function element(tag, className = '', content = '') {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (content) node.textContent = content;
  return node;
}

function button(label, className = 'button') {
  const node = element('button', className, label);
  node.type = 'button';
  return node;
}

function linkTo(path, label, className) {
  const node = element('a', className, label);
  node.href = `#${path}`;
  return node;
}

function lessonLink(track, lesson, label, className) {
  return linkTo(`${track.prefix}-${lesson.id}`, label, className);
}

function heading(content) {
  const node = element('h1', '', content);
  node.tabIndex = -1;
  return node;
}

function lessonMeta(track, lesson) {
  const node = element('span', 'lesson-meta');
  const badge = element('span', 'done-label', '✓ Complete');
  badge.hidden = !track.completed.has(lesson.id);
  node.append(element('span', '', lesson.level), element('span', '', `${lesson.minutes} min`), badge);
  return { node, badge };
}

function exampleDocument() {
  const figure = element('div', 'document-figure');
  const card = element('figure', 'document-card');
  const code = element('pre');
  code.append(
    '{\n  _id: ', element('span', 'value', '"o1"'),
    ',\n  buyer: ', element('span', 'value', '"Mai"'),
    ',\n  total: ', element('span', 'type', '24'),
    ',\n  placedAt: ', element('span', 'type', 'ISODate(…)'), '\n}'
  );
  card.append(element('figcaption', '', 'An order in MongoDB'), code);
  figure.append(card);
  return figure;
}

function overviewFigure() {
  const figure = element('figure', 'overview-figure');
  const collection = element('div', 'overview-sheet overview-document');
  const rows = element('div', 'overview-sheet overview-rows');
  const documentSample = element('pre');
  documentSample.append('{ _id: ', element('span', 'value', '"o1"'), ', total: ', element('span', 'type', '24'), ' }');
  const tableSample = element('pre');
  tableSample.append(element('span', 'type', 'id'), '  │  ', element('span', 'type', 'total'), '\n', element('span', 'value', 'o1'), '  │  24');
  collection.append(element('p', '', 'Document'), documentSample);
  rows.append(element('p', '', 'Table row'), tableSample);
  figure.append(element('figcaption', '', 'One order, two data models'), collection, rows);
  return figure;
}

function trackProgress(track) {
  const lessons = entries[track.key];
  const count = lessons.filter(lesson => track.completed.has(lesson.id)).length;
  const progressGroup = element('div', 'track-progress');
  const progress = element('progress');
  progress.id = `progress-${track.key}`;
  progress.max = lessons.length;
  progress.value = count;
  const label = element('label', 'progress-label', `${count} of ${lessons.length} complete`);
  label.htmlFor = progress.id;
  progressGroup.append(label, progress);
  return progressGroup;
}

function modeLabel(track) {
  return element('span', `mode-label mode-${track.key}`, track.mode);
}

function renderCatalog() {
  const catalog = element('div', 'catalog home-catalog');
  const hero = element('section', 'catalog-hero home-hero');
  const copy = element('div', 'hero-copy');
  const title = heading('Database Labs');
  copy.append(title, element('p', '', 'Explore live databases, practice incident response and follow a write from memory to disk.'));
  hero.append(copy, progressPanel(tracks,entries,renderCatalog));

  const section = element('section', 'catalog-section');
  section.append(element('h2', 'tracks-heading', 'Choose a track'));
  const list = element('ul', 'track-list');
  for (const track of Object.values(tracks)) {
    const item = element('li', 'track-card');
    const top = element('div', 'track-card-top');
    const mark = element('span', `track-mark mark-${track.key}`, track.short);
    mark.setAttribute('aria-hidden', 'true');
    top.append(mark, modeLabel(track));
    const label = element('h3');
    label.append(linkTo(track.key, track.title, 'track-title'));
    item.append(top, label, element('p', 'track-summary', track.summary));
    if (entries[track.key].length) item.append(trackProgress(track));
    list.append(item);
  }
  section.append(list);

  catalog.append(hero, section);
  view.replaceChildren(catalog);
  catalogLink.setAttribute('aria-current', 'page');
  document.title = 'Database Labs';
  return title;
}

function renderTrack(track) {
  const lessons = entries[track.key];
  if (!lessons.length) {
    return renderMessage('Could not load this track', 'Check that the lab is running, then retry.', loadCatalogs);
  }
  const catalog = element('div', 'catalog');
  const hero = element('section', 'catalog-hero track-hero');
  const copy = element('div', 'hero-copy');
  const lastLesson = lessons.find(lesson => lesson.id === track.recent && !track.completed.has(lesson.id));
  const nextLesson = lessons.find(lesson => !track.completed.has(lesson.id));
  const destination = lastLesson ?? nextLesson ?? lessons[0];
  const title = heading(track.title);
  let action = 'Start track';
  if (!nextLesson) action = 'Revisit lessons';
  else if (lastLesson || track.completed.size) action = 'Continue track';
  copy.append(modeLabel(track), title, element('p', '', track.summary), lessonLink(track, destination, action, 'button'));
  const art = track.workshop ? workshopOverview(track,lessons) : track === tracks.mongodb ? exampleDocument() : guideTrackFigure(track);
  hero.append(copy, art);

  const section = element('section', 'catalog-section');
  const header = element('header', 'catalog-section-head');
  const overview = element('div');
  const totalMinutes = lessons.reduce((total, lesson) => total + lesson.minutes, 0);
  overview.append(element('h2', '', 'Lessons'), element('p', 'catalog-time', `${lessons.length} ${track.unit} · ${totalMinutes} min`));
  header.append(overview, trackProgress(track));

  const list = element('ol', 'lesson-list');
  for (const lesson of lessons) {
    const item = element('li');
    const link = lessonLink(track, lesson, '', 'lesson-card');
    const text = element('span');
    text.append(element('strong', 'card-title', lesson.title), element('span', 'card-summary', lesson.summary), lessonMeta(track, lesson).node);
    const arrow = element('span', 'card-action', '›');
    arrow.setAttribute('aria-hidden', 'true');
    link.append(element('span', 'lesson-number', String(lesson.id).padStart(2, '0')), text, arrow);
    item.append(link);
    list.append(item);
  }
  section.append(header, list);
  catalog.append(linkTo('catalog', 'All tracks', 'back-link'), hero, section);
  view.replaceChildren(catalog);
  document.title = `${track.title} | Database Labs`;
  return title;
}

function workshopOverview(track,lessons) {
  const box=element('div','track-map');
  box.append(element('h2','','Your path'));
  lessons.forEach(l=>box.append(lessonLink(track,l,(track.completed.has(l.id)?'✓ ':l.id+' · ')+l.title,'map-step')));
  return box;
}

function guideTrackFigure(track) {
  const figure = element('div', 'document-figure guide-figure');
  const card = element('figure', 'document-card');
  const isPostgres = track === tracks.postgres;
  const sample = element('pre');
  if (isPostgres) {
    sample.append(element('span', 'type', 'SELECT'), ' customer_id, sum(total)\n', element('span', 'type', 'FROM'), ' orders\n', element('span', 'type', 'GROUP BY'), ' customer_id;');
  } else {
    sample.append('Application\n  │\n', element('span', 'type', '  └── read-write service'), '\n       │\n', element('span', 'value', '       └── primary'), ' ── WAL ── standby');
  }
  card.append(element('figcaption', '', isPostgres ? 'A query groups order totals' : 'Write traffic and WAL replication'), sample);
  figure.append(card);
  return figure;
}

async function post(path, body) {
  const response = await fetch(`/api/${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Lab': '1' },
    body: JSON.stringify(body)
  });
  const result = await response.json();
  if (!response.ok) {
    const error = new Error(result.error || 'The lab request failed.');
    error.status = response.status;
    throw error;
  }
  return result;
}

function buildTerminal(lesson, markComplete) {
  const bench = element('aside', 'bench');
  bench.setAttribute('aria-labelledby', 'terminal-title');
  const header = element('header', 'bench-heading');
  const title = element('h2', '', 'mongosh');
  title.id = 'terminal-title';
  title.append(element('span', '', 'practice'));
  const status = element('span', 'bench-status', 'Waiting to start');
  status.setAttribute('role', 'status');
  header.append(title, status);

  const transcript = element('div', 'transcript');
  transcript.tabIndex = 0;
  transcript.setAttribute('role', 'log');
  transcript.setAttribute('aria-label', 'Shell output');

  const form = element('form', 'shell-form');
  const label = element('label', '', 'Shell input');
  label.htmlFor = 'shell-input';
  const shortcut = element('span', '', '⌘ or Ctrl + Enter to run');
  shortcut.id = 'shell-shortcut';
  label.append(shortcut);
  const input = element('textarea', 'shell-input');
  input.id = 'shell-input';
  input.rows = 3;
  input.placeholder = 'db.getName()';
  input.spellcheck = false;
  input.autocapitalize = 'off';
  input.autocomplete = 'off';
  input.setAttribute('aria-describedby', shortcut.id);
  const controls = element('div', 'bench-actions');
  const run = button('Run');
  run.type = 'submit';
  const check = button('Check work', 'button secondary');
  const reset = button('Reset lab', 'button secondary');
  const feedback = element('p', 'check-feedback');
  feedback.setAttribute('role', 'status');
  controls.append(run, check, reset);
  form.append(label, input, controls, feedback);
  bench.append(header, transcript, form);

  let ready = false;
  let busy = false;
  let answerButton;

  function updateControls() {
    input.readOnly = busy || !ready;
    if (answerButton) answerButton.disabled = busy || !ready;
    check.disabled = busy || !ready;
    run.disabled = busy || !ready || !input.value.trim();
    reset.disabled = busy;
    reset.textContent = ready ? 'Reset lab' : 'Start lab';
  }

  function updateStatus(content, state) {
    status.textContent = content;
    status.dataset.state = state;
  }

  function appendOutput(content, className) {
    if (!content) return;
    transcript.append(element('pre', className, content));
    // Keep the transcript responsive when a long session emits substantial output.
    if (transcript.children.length > 100) transcript.firstElementChild.remove();
    transcript.scrollTop = transcript.scrollHeight;
  }

  function act(path, code) {
    if (busy || (path !== 'start' && !ready)) return;
    busy = true;
    updateControls();
    feedback.textContent = '';
    if (path === 'start') {
      updateStatus(ready ? 'Resetting…' : 'Starting…', 'busy');
    } else if (path === 'check') {
      updateStatus('Checking…', 'busy');
    } else {
      updateStatus('Running…', 'busy');
      appendOutput(`practice> ${code}`, 'command');
      input.value = '';
    }

    // A navigation can queue a new lesson while an earlier command finishes.
    pending = pending.then(async () => {
      if (currentLab?.lesson.id !== lesson.id || currentLab.terminal !== terminal) return;
      try {
        const result = await post(path, code === undefined ? { id: lesson.id } : { id: lesson.id, code });
        if (path === 'start') {
          ready = true;
          input.value = '';
          transcript.replaceChildren();
        }
        appendOutput(result.output);
        if (path === 'check') {
          feedback.textContent = result.passed ? 'Passed. Lesson complete.' : 'Try again. Review the shell output.';
          feedback.dataset.state = result.passed ? 'pass' : 'fail';
          if (result.passed) markComplete();
        }
        updateStatus('Ready', 'ready');
      } catch (error) {
        if (path === 'start' || [404, 409, 502, 504].includes(error.status)) ready = false;
        if (path === 'run') input.value = code;
        const message = error.status ? error.message : 'The lab could not be reached. Check that it is running and try again.';
        appendOutput(message, 'shell-error');
        feedback.textContent = message;
        feedback.dataset.state = 'fail';
        updateStatus(ready ? 'Request failed' : 'Disconnected', 'error');
      } finally {
        busy = false;
        updateControls();
      }
    });
  }

  function focusInput() {
    bench.scrollIntoView({ block: 'nearest' });
    input.focus({ preventScroll: true });
  }

  const terminal = {
    node: bench,
    start: () => act('start'),
    focusInput,
    bindAnswer(control, answer) {
      answerButton = control;
      control.addEventListener('click', () => {
        input.value = answer;
        updateControls();
        focusInput();
      });
      updateControls();
    },
    scrollOutput() {
      transcript.scrollTop = transcript.scrollHeight;
    }
  };

  form.addEventListener('submit', event => {
    event.preventDefault();
    if (!run.disabled) act('run', input.value.trim());
  });
  input.addEventListener('input', updateControls);
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && (event.metaKey || event.ctrlKey) && !run.disabled) {
      event.preventDefault();
      form.requestSubmit();
    }
  });
  check.addEventListener('click', () => act('check'));
  reset.addEventListener('click', terminal.start);
  updateControls();
  return terminal;
}

function section(label, content, className = '') {
  const node = element('section', className);
  node.append(element('h2', '', label), element('p', 'preserve-lines', content));
  return node;
}

function disclosure(label, content) {
  const details = element('details');
  details.append(element('summary', '', label), content);
  return details;
}

function buildLesson(lesson) {
  const layout = element('div', 'lesson-layout');
  const intro = element('header', 'lesson-intro');
  const title = heading(lesson.title);
  const track = tracks.mongodb;
  const meta = lessonMeta(track, lesson);
  intro.append(
    lessonTrail(track, lesson),
    title,
    element('p', 'lesson-summary', lesson.summary),
    meta.node
  );

  const terminal = buildTerminal(lesson, () => {
    finishLesson(track, lesson);
    meta.badge.hidden = false;
  });
  const jump = button('Open terminal', 'button secondary jump-terminal');
  jump.addEventListener('click', terminal.focusInput);
  intro.append(jump);

  const prose = element('article', 'lesson-prose');
  const explanation = element('section');
  explanation.append(element('h2', '', 'How it works'));
  for (const paragraph of lesson.explain) explanation.append(element('p', '', paragraph));
  const diagram = element('pre', 'diagram', lesson.diagram);
  diagram.tabIndex = 0;
  diagram.setAttribute('aria-label', 'Lesson diagram');
  explanation.append(diagram);

  const task = section('Your task', lesson.task, 'task-panel');
  const hint = disclosure('Show hint', element('p', 'preserve-lines', lesson.hint));
  const answer = disclosure('Show answer', element('pre', '', lesson.answer));
  const loadAnswer = button('Put answer in terminal', 'button secondary');
  terminal.bindAnswer(loadAnswer, lesson.answer);
  answer.append(loadAnswer);
  const taskJump = button('Open terminal', 'button secondary jump-terminal');
  taskJump.addEventListener('click', terminal.focusInput);
  task.append(taskJump, hint, answer);

  const nav = lessonNavigation(track, lesson);

  prose.append(explanation, section('Predict', lesson.predict), task, section('Experiment', lesson.experiment), section('Reflect', lesson.reflect), nav);
  layout.append(intro, prose, terminal.node);
  return { lesson, layout, title, terminal };
}

function lessonTrail(track, lesson) {
  const trail = element('p', 'lesson-kicker');
  trail.append(linkTo(track.key, track.title), ` / Lesson ${entries[track.key].indexOf(lesson) + 1} of ${entries[track.key].length}`);
  return trail;
}

function lessonNavigation(track, lesson) {
  const nav = element('nav', 'lesson-nav');
  nav.setAttribute('aria-label', 'Lesson navigation');
  const lessons = entries[track.key];
  const index = lessons.indexOf(lesson);
  const previous = lessons[index - 1];
  const next = lessons[index + 1];
  if (previous) nav.append(lessonLink(track, previous, 'Previous lesson', 'button secondary'));
  nav.append(next ? lessonLink(track, next, 'Next lesson', 'button') : linkTo(track.key, 'Back to track', 'button'));
  return nav;
}

function guideQuiz(track, lesson, badge, onPass) {
  const quiz = element('section', 'quiz');
  const heading = element('h2', '', 'Knowledge check');
  const form = element('form');
  const choices = element('fieldset');
  choices.append(element('legend', '', lesson.question));
  lesson.choices.forEach((choice, index) => {
    const label = element('label', 'quiz-choice');
    const radio = element('input');
    radio.type = 'radio';
    radio.name = 'answer';
    radio.value = String(index);
    radio.required = true;
    label.append(radio, element('span', '', choice));
    choices.append(label);
  });
  const submit = button('Check answer');
  submit.type = 'submit';
  const feedback = element('p', 'quiz-feedback');
  feedback.setAttribute('role', 'status');
  form.append(choices, submit, feedback);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const selected = new FormData(form).get('answer');
    if (selected === null) return;
    const passed = Number(selected) === lesson.correct;
    feedback.dataset.state = passed ? 'pass' : 'fail';
    feedback.textContent = passed ? `Correct. ${lesson.why}` : 'Try again. Review the example and choose another answer.';
    if (passed && onPass) onPass();
    else if (passed) {
      finishLesson(track, lesson);
      badge.hidden = false;
    }
  });
  quiz.append(heading, form);
  return quiz;
}

function experimentControl(id) {
  const batch = id === 8;
  const panel = element('section', 'lab-model');
  const label = element('label', '', batch ? 'Events per batch' : 'Assumed replay speed in MiB/s');
  const slider = element('input');
  slider.type = 'range';
  slider.min = 0;
  const values = batch ? [1, 50, 100, 500, 1000, 2000, 3000, 5000, 10000] : [1, 2, 4, 8, 16, 32, 64];
  slider.max = values.length - 1;
  slider.value = batch ? 5 : 3;
  const setting = element('strong');
  const output = element('output');
  const note = element('p', 'model-note', batch
    ? 'Only the 2,000-row configuration was timed. Larger batches reduce commit count but can increase memory use, waiting time and the amount of work to retry.'
    : 'This example assumes an 8 MiB backlog, constant replay speed and no new WAL. The recorded 14.69 MiB spans the whole run. The actual backlog at failure was not measured.');
  function update() {
    const value = values[slider.value];
    setting.textContent = value.toLocaleString('en-US');
    slider.setAttribute('aria-valuetext', setting.textContent + (batch ? ' events' : ' MiB per second'));
    if (batch) {
      const commits = Math.ceil(100000 / value);
      const remainder = 100000 % value;
      output.textContent = commits.toLocaleString('en-US') + ' commits for 100,000 events. ' +
        (remainder ? 'The last batch holds ' + remainder.toLocaleString('en-US') + ' events.' : 'Every batch is full.');
    } else {
      output.textContent = '8 MiB ÷ ' + value + ' MiB/s = ' + (8/value) + ' s of replay. Detection, election and reconnect time are separate.';
    }
  }
  slider.addEventListener('input', update);
  update();
  label.append(setting, slider);
  panel.append(element('h2', '', batch ? 'Change the batch size' : 'Estimate replay time'), label, output, note);
  return panel;
}

function sourceReader(lesson) {
  const section = element('section', 'study-source');
  section.append(element('h2', '', 'Read the implementation'),
    element('p', '', 'These are current source files and helper excerpts. Line numbers match the repository. The examples above use a recorded run. These scripts can change or delete lab data. There is no run button here.'));
  for (const item of lesson.sources) {
    const pre = element('pre');
    pre.tabIndex = 0;
    pre.setAttribute('aria-label', item.title);
    item.text.split('\n').forEach((line, index) => {
      const number = element('span', 'line-number', String(index + item.first));
      number.setAttribute('aria-hidden', 'true');
      pre.append(number, document.createTextNode(line + '\n'));
    });
    const box = disclosure(item.title, pre);
    box.insertBefore(element('p', 'guide-source', 'postgres-cnpg/' + item.file), pre);
    section.append(box);
  }
  return section;
}

function studyGuide(track, lesson) {
  const layout = element('div', 'study-layout');
  const intro = element('header', 'lesson-intro');
  const title = heading(lesson.title);
  const meta = lessonMeta(track, lesson);
  intro.append(lessonTrail(track, lesson), title, element('p', 'lesson-summary', lesson.summary), meta.node);
  const article = element('article', 'study-text');
  const outline = element('nav', 'study-outline');
  outline.setAttribute('aria-label', 'In this lesson');
  const list = element('ol');
  const status = element('p', 'study-count');
  outline.append(element('h2', '', 'In this lesson'), list, status);
  function add(block, name) {
    const item = element('li');
    const jump = button(name, 'study-jump');
    jump.addEventListener('click', () => {
      block.tabIndex = -1;
      block.focus({preventScroll:true});
      block.scrollIntoView({block:'start'});
    });
    item.append(jump);
    list.append(item);
    article.append(block);
  }
  const diagram = cnpgFigure(lesson.id);
  add(diagram, 'Explore the experiment');
  const predict = section('Make a prediction', lesson.predict);
  predict.className = 'study-predict';
  article.append(predict);
  for (const part of lesson.sections) {
    const block = element('section', 'study-chapter');
    block.append(element('h2', '', part.title));
    for (const text of part.body) block.append(element('p', '', text));
    if (part.code) {
      const code = element('pre', 'study-code', part.code);
      code.tabIndex = 0;
      block.append(code);
    }
    if (part.caption) block.append(element('p', 'study-caption', part.caption));
    add(block, part.title);
  }
  if ([4,8].includes(lesson.id)) article.append(experimentControl(lesson.id));
  const practice = section('Work through the evidence', lesson.exercise.prompt);
  practice.className = 'study-practice';
  practice.append(disclosure('Hint', element('p','preserve-lines',lesson.exercise.hint)),
    disclosure('Compare your reasoning', element('p','preserve-lines',lesson.exercise.solution)));
  const more = element('div');
  const steps = element('ol', 'guide-steps');
  for (const step of lesson.steps) steps.append(element('li', '', step));
  more.append(steps, element('pre','study-code',lesson.example), element('p','',lesson.observe));
  practice.append(disclosure('Inspect the recorded example', more));
  add(practice, 'Practice with the data');
  add(sourceReader(lesson), 'Read the implementation');

  const checks = [lesson, ...lesson.checks];
  const group = element('section', 'study-checks');
  const key = storageKey(track, 'checks-' + lesson.id);
  const answers = readStorage(key) || {};
  function score() {
    const points = checks.filter(q => answers[q.question] === q.correct).length;
    status.textContent = points + ' of ' + checks.length + ' checks passed';
    if (points === checks.length) {
      finishLesson(track, lesson);
      meta.badge.hidden = false;
    }
  }
  checks.forEach((q, index) => {
    const quiz = guideQuiz(track, q, meta.badge, () => {
      answers[q.question] = q.correct;
      writeStorage(key, answers);
      score();
    });
    quiz.querySelector('h2').textContent = 'Check ' + (index+1) + ' of ' + checks.length;
    if (answers[q.question] === q.correct) {
      quiz.querySelectorAll('input')[q.correct].checked = true;
      const feedback = quiz.querySelector('.quiz-feedback');
      feedback.dataset.state = 'pass';
      feedback.textContent = 'Correct. ' + q.why;
    }
    group.append(quiz);
  });
  score();
  add(group, 'Knowledge checks');
  article.append(lessonNavigation(track, lesson));
  layout.append(intro, outline, article);
  view.replaceChildren(layout);
  document.title = lesson.title + ' | Database Labs';
  visitLesson(track, lesson);
  return title;
}

function renderGuide(track, lesson) {
  if (track === tracks.cnpg) return studyGuide(track, lesson);
  const layout = element('div', 'guide-layout');
  const intro = element('header', 'lesson-intro');
  const title = heading(lesson.title);
  const meta = lessonMeta(track, lesson);
  intro.append(lessonTrail(track, lesson), title, element('p', 'lesson-summary', lesson.summary), meta.node);

  const practice = entries.sql.find(item => item.id === lesson.id);
  if (practice) intro.append(lessonLink(tracks.sql, practice, 'Practice in PostgreSQL · '+practice.title, 'record-next'));
  const prose = element('article', 'lesson-prose guide-prose');
  const explanation = element('section');
  explanation.append(element('h2', '', 'How it works'));
  for (const paragraph of lesson.explain) explanation.append(element('p', '', paragraph));
  if (lesson.diagram) {
    const diagram = element('pre', 'diagram', lesson.diagram);
    diagram.tabIndex = 0;
    diagram.setAttribute('aria-label', 'Lesson diagram');
    explanation.append(diagram);
  }

  const walkthrough = element('section', 'guide-example');
  const steps = element('ol', 'guide-steps');
  for (const step of lesson.steps) steps.append(element('li', '', step));
  const example = element('pre', 'example-code', lesson.example);
  example.tabIndex = 0;
  example.setAttribute('aria-label', 'Worked example');
  walkthrough.append(element('h2', '', 'Walk through the example'), steps, example);

  const source = element('p', 'guide-source');
  source.append(element('strong', '', 'Source '), lesson.source);
  prose.append(explanation, section('Predict', lesson.predict), walkthrough, section('What to observe', lesson.observe), source);

  const mode = element('div', 'guide-mode');
  mode.append(modeLabel(track), element('p', '', track === tracks.postgres
    ? 'Read the SQL examples and check your understanding in the browser.'
    : 'Interpret results from a previous run. This quiz does not start a cluster or run a fault drill.'));
  intro.append(mode);
  const sidebar = element('div', 'guide-sidebar');
  sidebar.append(guideQuiz(track, lesson, meta.badge));
  layout.append(intro, prose, sidebar, lessonNavigation(track, lesson));
  view.replaceChildren(layout);
  document.title = `${lesson.title} | Database Labs`;
  visitLesson(track, lesson);
  return title;
}

function renderLiveLesson(lesson) {
  const isNew = currentLab?.lesson.id !== lesson.id;
  if (isNew) currentLab = buildLesson(lesson);
  view.replaceChildren(currentLab.layout);
  document.title = `${lesson.title} | Database Labs`;
  visitLesson(tracks.mongodb, lesson);
  if (isNew) currentLab.terminal.start();
  else currentLab.terminal.scrollOutput();
  return currentLab.title;
}

function renderMessage(titleText, description, retry) {
  const message = element('section', 'load-error');
  const title = heading(titleText);
  message.append(title, element('p', '', description));
  if (retry) {
    const control = button('Retry');
    control.addEventListener('click', retry);
    message.append(control);
  } else {
    message.append(linkTo('catalog', 'All tracks', 'button secondary'));
  }
  view.replaceChildren(message);
  document.title = `${titleText} | Database Labs`;
  return title;
}

function renderRoute(focus = false) {
  if (!loaded) return;
  const hash = location.hash.slice(1);
  const match = hash.match(/^([a-z]+)-(\d+)$/);
  let title;
  catalogLink.removeAttribute('aria-current');
  const track = match && Object.values(tracks).find(item=>item.prefix===match[1]);
  if (track) {
    const lesson = entries[track.key].find(item => item.id === Number(match[2]));
    if (lesson && track.workshop) {
      visitLesson(track,lesson);
      const page = workshop(track,lesson,()=>finishLesson(track,lesson));
      const next = entries[track.key].find(item => item.id === lesson.id + 1);
      if (next) page.querySelector('.ws-footer').append(lessonLink(track,next,'Next lesson','ws-button'));
      view.replaceChildren(page);
      title=page.querySelector('h1')||page;
      title.tabIndex=-1;
      document.title=lesson.title+' | Database Labs';
    } else if (lesson) title = track === tracks.mongodb ? renderLiveLesson(lesson) : renderGuide(track, lesson);
    else if (!entries[track.key].length) title = renderTrack(track);
    else title = renderMessage('Lesson not found', 'Choose a lesson from the catalog.');
  } else if (Object.hasOwn(tracks, hash)) {
    title = renderTrack(tracks[hash]);
  } else {
    title = renderCatalog();
  }
  window.scrollTo(0, 0);
  if (focus) title.focus({ preventScroll: true });
}

async function fetchCatalog(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error('Could not load lessons');
  return response.json();
}

function sortEntries(data) {
  return Array.isArray(data) ? [...data].sort((a, b) => a.id - b.id) : [];
}

async function loadCatalogs() {
  loaded = false;
  view.setAttribute('aria-busy', 'true');
  const loading = element('p', 'loading', 'Loading lessons…');
  loading.setAttribute('role', 'status');
  view.replaceChildren(loading);
  const [live, guides, courses] = await Promise.allSettled([fetchCatalog('/api/lessons'), fetchCatalog('/api/guides'),fetchCatalog('/api/workshops')]);
  if (courses.status==='fulfilled') for(const t of Object.values(tracks)) if(t.workshop) entries[t.key]=sortEntries(courses.value[t.key]);
  if (live.status === 'fulfilled') entries.mongodb = sortEntries(live.value);
  if (guides.status === 'fulfilled') {
    entries.postgres = sortEntries(guides.value?.postgres);
    entries.cnpg = sortEntries(guides.value?.cnpg);
  }
  loaded = true;
  view.setAttribute('aria-busy', 'false');
  renderRoute();
}

window.addEventListener('hashchange', () => renderRoute(true));
loadCatalogs();
