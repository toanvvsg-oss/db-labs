'use strict';

globalThis.workshop = (() => {
  const svgNamespace = 'http://www.w3.org/2000/svg';

  function el(tag, className = '', text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  function action(text, className = 'ws-button') {
    const button = el('button', className, text);
    button.type = 'button';
    return button;
  }

  function content(title, text, className = 'ws-section') {
    const section = el('section', className);
    section.append(el('h2', '', title), el('p', 'ws-copy', text));
    return section;
  }

  function disclosure(title, body) {
    const details = el('details', 'ws-disclosure');
    details.append(el('summary', '', title), body);
    return details;
  }

  function svgEl(parent, name, attributes, text = '') {
    const node = document.createElementNS(svgNamespace, name);
    for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, value);
    node.textContent = text;
    parent.append(node);
    return node;
  }

  function wrapWords(text, limit) {
    const tokens = text.split(/\s+/).flatMap(word => {
      const parts = [];
      for (let i = 0; i < word.length; i += limit) parts.push(word.slice(i, i + limit));
      return parts;
    });
    const lines = [];
    for (const token of tokens) {
      const last = lines.length - 1;
      if (last >= 0 && lines[last].length + token.length < limit) lines[last] += ` ${token}`;
      else lines.push(token);
    }
    return lines;
  }

  function diagram(lesson) {
    const figure = el('figure', 'ws-diagram');
    const caption = el('figcaption', '', 'Explore the sequence');
    const viewport = el('div', 'ws-canvas');
    const field = el('div', 'ws-states');
    field.setAttribute('role', 'group');
    field.setAttribute('aria-label', 'Diagram steps');
    const detail = el('p', 'ws-state-detail');
    detail.setAttribute('role', 'status');
    const width = 430;
    const columns = lesson.nodes.length;
    const step = (width - 20) / columns;
    const nodes = lesson.nodes.map(name => wrapWords(name, Math.max(9, Math.floor(step / 7))));
    const cardHeight = 40 + 15 * Math.max(...nodes.map(lines => lines.length));
    const center = 12 + cardHeight / 2;
    const svg = svgEl(viewport, 'svg', { viewBox: `0 0 ${width} ${cardHeight + 24}`, role: 'img' });
    const buttons = lesson.states.map((state, index) => {
      const button = action(state.label, 'ws-state');
      button.addEventListener('click', () => select(index));
      field.append(button);
      return button;
    });

    function select(index) {
      const state = lesson.states[index];
      figure.dataset.state = index;
      svg.replaceChildren();
      svg.setAttribute('aria-label', `${state.label}. ${lesson.nodes[state.active] ?? ''}`);
      svgEl(svg, 'desc', {}, state.detail);
      nodes.forEach((lines, i) => {
        const x = 10 + i * step;
        const active = i === state.active;
        const group = svgEl(svg, 'g', { class: active ? 'ws-node ws-node-active' : 'ws-node' });
        svgEl(group, 'rect', { x, y: 12, width: step - 10, height: cardHeight, rx: 8 });
        svgEl(group, 'title', {}, lesson.nodes[i]);
        if (i > 0) svgEl(svg, 'path', { d: `M${x - 9} ${center}H${x - 2}m-3 -3 3 3-3 3`, class: 'ws-edge' });
        lines.forEach((line, row) => svgEl(group, 'text', {
          x: x + (step - 10) / 2, y: center + 4 + (row - (lines.length - 1) / 2) * 15,
          'text-anchor': 'middle'
        }, line));
      });
      buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
      detail.textContent = state.detail;
    }

    figure.append(caption, viewport, field, detail);
    select(0);
    return figure;
  }

  async function request(mode, operation, body) {
    const response = await fetch(`/api/${mode}/${operation}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Lab': '1' },
      body: JSON.stringify(body)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'The workshop request failed.');
    return result;
  }

  function makeTerminal(mode, session, initial, runCommand) {
    const section = el('section', 'ws-terminal');
    section.dataset.session = session;
    const title = mode === 'pg' ? `Session ${session}` : mode === 'redis' ? 'Redis shell' : 'MongoDB shell';
    const header = el('header', 'ws-terminal-head');
    const status = el('span', 'ws-terminal-status', 'Waiting to start');
    status.setAttribute('role', 'status');
    header.append(el('h3', '', title), status);
    const output = el('div', 'ws-output');
    output.setAttribute('role', 'log');
    output.setAttribute('aria-label', `${title} output`);
    output.tabIndex = 0;
    const form = el('form', 'ws-shell-form');
    const label = el('label', 'ws-shell-label');
    const input = el('textarea', 'ws-input');
    input.dataset.session = session;
    input.rows = 3;
    input.spellcheck = false;
    input.autocapitalize = 'off';
    input.autocomplete = 'off';
    input.placeholder = mode === 'pg' ? 'SELECT current_database();' : mode === 'redis' ? 'GET example' : 'db.getName()';
    input.value = initial;
    label.append(el('span', '', mode === 'pg' ? 'SQL command' : 'Shell command'), input);
    const controls = el('div', 'ws-shell-controls');
    const run = action('Run', 'ws-button ws-run');
    run.type = 'submit';
    const hotkey = el('span', 'ws-hotkey', 'Ctrl or ⌘ + Enter');
    controls.append(run, hotkey);
    form.append(label, controls);
    section.append(header, output, form);

    let canRun = false;
    let running = false;
    function update() {
      run.disabled = !canRun || running || !input.value.trim();
    }
    function setStatus(text, state) {
      status.textContent = text;
      status.dataset.state = state;
    }
    function append(text, className) {
      if (!text) return;
      output.append(el('pre', className, text));
      if (output.children.length > 80) output.firstElementChild.remove();
      output.scrollTop = output.scrollHeight;
    }
    form.addEventListener('submit', event => {
      event.preventDefault();
      if (!run.disabled) runCommand(session, input.value);
    });
    input.addEventListener('input', update);
    input.addEventListener('keydown', event => {
      if ((event.ctrlKey || event.metaKey) && event.key === 'Enter' && !run.disabled) {
        event.preventDefault();
        form.requestSubmit();
      }
    });
    update();

    return {
      section,
      setStatus,
      append,
      setAvailable(available) {
        canRun = available;
        update();
      },
      setRunning(active) {
        running = active;
        update();
      },
      load(code) {
        input.value = code;
        input.focus({ preventScroll: true });
        section.scrollIntoView({ block: 'nearest' });
        update();
      },
      clearCommand() {
        input.value = '';
        update();
      },
      restoreCommand(code) {
        if (!input.value) input.value = code;
        update();
      },
      reset(restoreDraft) {
        if (restoreDraft) input.value = initial;
        output.replaceChildren();
        update();
      }
    };
  }

  function workbench(track, lesson, onComplete) {
    const { mode } = lesson;
    const key = `${track.key}-${lesson.id}`;
    const bench = el('section', 'ws-bench');
    const title = mode === 'pg' ? 'PostgreSQL workbench' : mode === 'redis' ? 'Redis workbench' : 'MongoDB workbench';
    bench.setAttribute('aria-label', title);
    const header = el('header', 'ws-bench-head');
    const caption = el('div');
    caption.append(el('h2', '', title));
    if (mode === 'pg') caption.append(el('p', '', 'Both sessions connect to the same database. Each session keeps its own transaction state.'));
    if (mode === 'redis') caption.append(el('p', '', 'Enter one Redis command per line.'));
    const toolbar = el('div', 'ws-toolbar');
    const start = action('Start lab', 'ws-button ws-start');
    const verify = action('Check work', 'ws-button ws-verify');
    const feedback = el('p', 'ws-live-feedback');
    feedback.setAttribute('role', 'status');
    toolbar.append(start, verify);
    header.append(caption, toolbar);
    const terminalsNode = el('div', 'ws-terminals');
    const terminals = {};
    const sessions = mode === 'pg' ? ['A', 'B'] : ['A'];
    for (const session of sessions) {
      terminals[session] = makeTerminal(mode, session, lesson.starter?.[session] ?? '', runCommand);
      terminalsNode.append(terminals[session].section);
    }
    bench.append(header, feedback, terminalsNode);

    let ready = false;
    let resetting = false;
    let verifying = false;
    const running = new Set();

    function sync() {
      start.disabled = resetting || verifying || running.size > 0;
      verify.disabled = !ready || resetting || verifying || running.size > 0;
      start.textContent = resetting ? (ready ? 'Resetting…' : 'Starting…') : (ready ? 'Reset lab' : 'Start lab');
      for (const terminal of Object.values(terminals)) terminal.setAvailable(ready && !resetting && !verifying);
    }

    function report(text, state) {
      feedback.textContent = text;
      feedback.dataset.state = state;
    }

    start.addEventListener('click', async () => {
      const reset = ready;
      resetting = true;
      sync();
      report(reset ? 'Resetting the practice database…' : 'Preparing the practice database…', 'busy');
      for (const terminal of Object.values(terminals)) terminal.setStatus(reset ? 'Resetting…' : 'Starting…', 'busy');
      try {
        const result = await request(mode, 'start', { key });
        for (const terminal of Object.values(terminals)) {
          terminal.reset(reset);
          terminal.setStatus('Ready', 'ready');
        }
        terminals.A.append(result.output, 'ws-output-text');
        ready = true;
        report(reset ? 'Lab reset.' : 'Lab ready.', 'ready');
      } catch (error) {
        ready = false;
        report(error.message, 'fail');
        for (const terminal of Object.values(terminals)) terminal.setStatus('Could not start', 'error');
      } finally {
        resetting = false;
        sync();
      }
    });

    async function runCommand(session, code) {
      if (!ready || resetting || verifying || running.has(session)) return;
      const terminal = terminals[session];
      running.add(session);
      terminal.setRunning(true);
      sync();
      report('', '');
      terminal.setStatus('Running…', 'busy');
      terminal.append(code, 'ws-command');
      terminal.clearCommand();
      try {
        const result = await request(mode, 'run', { key, session, code });
        terminal.append(result.output, 'ws-output-text');
        terminal.setStatus('Ready', 'ready');
      } catch (error) {
        terminal.append(error.message, 'ws-output-error');
        terminal.setStatus('Request failed', 'error');
        terminal.restoreCommand(code);
      } finally {
        running.delete(session);
        terminal.setRunning(false);
        sync();
      }
    }

    verify.addEventListener('click', async () => {
      verifying = true;
      sync();
      report('Checking your work…', 'busy');
      try {
        const result = await request(mode, 'check', { key });
        if (result.passed === true) {
          report(result.output ? `Passed. ${result.output}` : 'Passed. Lesson complete.', 'pass');
          onComplete();
        } else {
          report(result.output ? `Try again. ${result.output}` : 'Try again. Review the task and your terminal output.', 'fail');
        }
      } catch (error) {
        report(error.message, 'fail');
      } finally {
        verifying = false;
        sync();
      }
    });
    sync();
    return { bench, stage: (session, code) => terminals[session]?.load(code) };
  }

  function guidedCommands(lesson, bench) {
    if (!lesson.commands?.length || !bench) return null;
    const section = el('section', 'ws-section ws-guided');
    section.append(el('h2', '', 'Guided commands'));
    const list = el('ol', 'ws-command-list');
    lesson.commands.forEach(({ session, code, note }, index) => {
      const item = el('li', 'ws-guided-step');
      const header = el('header');
      const label = lesson.mode === 'pg' ? `Session ${session}` : 'Shell';
      const stage = action(lesson.mode === 'pg' ? `Load into ${session}` : 'Load into shell', 'ws-button ws-stage-command');
      stage.dataset.session = session;
      stage.setAttribute('aria-label', `Load step ${index + 1} into ${label}`);
      stage.addEventListener('click', () => bench.stage(session, code));
      header.append(el('h3', '', `Step ${index + 1} · ${label}`), stage);
      item.append(header, el('p', 'ws-copy', note), el('pre', 'ws-example-code', code));
      list.append(item);
    });
    section.append(list);
    return section;
  }

  function quiz(lesson, incident, onPass) {
    const section = el('section', 'ws-quiz');
    const form = el('form');
    const field = el('fieldset');
    field.append(el('legend', '', lesson.question));
    lesson.choices.forEach((choice, index) => {
      const label = el('label', 'ws-choice');
      const input = el('input');
      input.type = 'radio';
      input.name = 'choice';
      input.value = index;
      input.required = true;
      label.append(input, el('span', '', choice));
      field.append(label);
    });
    const submit = action(incident ? 'Check diagnosis' : 'Check answer');
    submit.type = 'submit';
    const feedback = el('p', 'ws-quiz-feedback');
    feedback.setAttribute('role', 'status');
    form.append(field, submit, feedback);
    form.addEventListener('submit', event => {
      event.preventDefault();
      const selected = new FormData(form).get('choice');
      if (selected === null) return;
      const passed = Number(selected) === lesson.correct;
      feedback.dataset.state = passed ? 'pass' : 'fail';
      feedback.textContent = passed
        ? (incident ? 'Correct diagnosis. Reveal the root cause to compare it with your reasoning.' : `Correct. ${lesson.why}`)
        : (incident ? 'Try again. Look for evidence that rules out the other explanations.' : 'Try again. Revisit the sequence and compare the choices.');
      if (passed) onPass?.();
    });
    section.append(el('h2', '', incident ? 'Choose a diagnosis' : 'Knowledge check'), form);
    return section;
  }

  function notes(track, lesson, incident) {
    const section = el('section', 'ws-section ws-notes');
    const field = el('textarea', 'ws-notes-input');
    const title = incident ? 'Diagnosis notes' : 'Experiment notes';
    field.rows = 4;
    field.setAttribute('aria-label', title);
    field.placeholder = incident ? 'What evidence supports your diagnosis?' : 'What did you observe?';
    const key = `database-labs:${track.key}:notes-${lesson.id}`;
    try {
      const draft = JSON.parse(localStorage.getItem(key));
      field.value = typeof draft === 'string' ? draft : '';
    } catch {
      // The field stays editable when browser storage is unavailable.
    }
    field.addEventListener('input', () => {
      try {
        localStorage.setItem(key, JSON.stringify(field.value));
      } catch {
        // Keep the current draft in the field.
      }
    });
    section.append(el('h2', '', title), field);
    return section;
  }

  return (track, lesson, onComplete) => {
    const incident = track.key === 'incidents';
    const live = lesson.mode !== 'model';
    const route = `#${track.key}`;
    let complete = track.completed?.has(lesson.id) ?? false;
    const completeLabel = el('span', 'ws-completed', '✓ Complete');
    completeLabel.hidden = !complete;
    const finish = () => {
      if (complete) return;
      complete = true;
      completeLabel.hidden = false;
      onComplete();
    };
    const bench = live ? workbench(track, lesson, finish) : null;
    const page = el('article', 'workshop');
    page.dataset.mode = lesson.mode;
    const header = el('header', 'ws-hero');
    const back = el('a', 'ws-back', track.title);
    back.href = route;
    const mode = el('span', 'ws-mode', live ? 'Live lab' : incident ? 'Incident simulation' : 'Interactive model');
    const meta = el('p', 'ws-meta', `${lesson.level} · ${lesson.minutes} min`);
    const title = el('h1', '', lesson.title);
    title.tabIndex = -1;
    header.append(back, title, el('p', 'ws-summary', lesson.summary), mode, meta, completeLabel);
    page.append(header);
    if (track.key === 'internals' && lesson.id === 2) page.append(btreeDemo());

    const task = content(incident ? 'Investigate' : 'Your task', lesson.task, 'ws-task');
    const layout = el('div', 'ws-study');
    const explanation = el('section', 'ws-section');
    explanation.append(el('h2', '', 'How it works'));
    for (const paragraph of lesson.explain) explanation.append(el('p', 'ws-copy', paragraph));
    const guide = el('div', 'ws-study-aside');
    guide.append(task);
    const solution = el('pre', 'ws-example-code', lesson.solution);
    if (incident) {
      layout.append(diagram(lesson), guide);
    } else {
      task.append(disclosure('Show hint', el('p', 'ws-copy', lesson.hint)), disclosure('Show solution', solution));
      layout.append(diagram(lesson), guide);
      if (!live) task.before(explanation);
    }
    page.append(layout);
    if (bench) page.append(bench.bench);
    const commands = guidedCommands(lesson, bench);
    if (commands) page.append(incident ? disclosure('Show guided commands and fix', commands) : commands);

    if (live && !incident) page.append(explanation);
    const exercise = content(incident ? 'Collect evidence' : 'Experiment', lesson.experiment);
    const questions = quiz(lesson, incident, live ? null : finish);
    const learnerNotes = notes(track, lesson, incident);
    const review = el('div', 'ws-review');
    const observations = el('div', 'ws-observations');
    observations.append(exercise, learnerNotes);
    review.append(observations, questions);
    page.append(review);

    if (incident) {
      const cause = el('div', 'ws-root-cause');
      cause.hidden = true;
      cause.append(explanation, content('Investigation hint', lesson.hint), content('Why this diagnosis fits', lesson.why), solution, content('Reflect', lesson.reflect));
      const reveal = action('Reveal root cause', 'ws-button ws-reveal');
      reveal.setAttribute('aria-expanded', 'false');
      reveal.addEventListener('click', () => {
        cause.hidden = !cause.hidden;
        reveal.setAttribute('aria-expanded', String(!cause.hidden));
        reveal.textContent = cause.hidden ? 'Reveal root cause' : 'Hide root cause';
      });
      page.append(reveal, cause);
    } else {
      page.append(content('Reflect', lesson.reflect));
    }
    const footer = el('nav', 'ws-footer');
    footer.setAttribute('aria-label', 'Workshop navigation');
    const returnLink = el('a', 'ws-button ws-quiet', 'Back to track');
    returnLink.href = route;
    footer.append(returnLink);
    page.append(footer);
    return page;
  };
})();
