'use strict';

globalThis.cnpgFigure = (() => {
  const ns = 'http://www.w3.org/2000/svg';
  const chartWidth = 420;

  function html(tag, className, content = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = content;
    return node;
  }

  function svg(parent, tag, attrs, content = '') {
    const node = document.createElementNS(ns, tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    if (content) node.textContent = content;
    parent.append(node);
    return node;
  }

  function label(parent, x, y, content, className = '', anchor = 'start') {
    return svg(parent, 'text', { x, y, class: `cf-label ${className}`, 'text-anchor': anchor }, content);
  }

  function rect(parent, x, y, width, height, className, rx = 6) {
    return svg(parent, 'rect', { x, y, width, height, rx, class: className });
  }

  function line(parent, d, className = '') {
    return svg(parent, 'path', { d, class: `cf-line ${className}` });
  }

  function arrow(parent, x1, y1, x2, y2, className = '') {
    if (y1 === y2) {
      const direction = x1 < x2 ? 1 : -1;
      const head = x2 - 5 * direction;
      return line(parent, `M${x1} ${y1}H${x2}M${head} ${y2 - 4}L${x2} ${y2}L${head} ${y2 + 4}`, className);
    }
    const direction = y1 < y2 ? 1 : -1;
    const head = y2 - 5 * direction;
    const middle = (y1 + y2) / 2;
    return line(parent, `M${x1} ${y1}V${middle}H${x2}V${y2}M${x2 - 4} ${head}L${x2} ${y2}L${x2 + 4} ${head}`, className);
  }

  function box(parent, x, y, w, h, title, subtitle, tone = 'violet') {
    rect(parent, x, y, w, h, `cf-box cf-${tone}`);
    label(parent, x + w / 2, y + h / 2 + (subtitle ? -3 : 4), title, 'cf-strong', 'middle');
    if (subtitle) label(parent, x + w / 2, y + h / 2 + 13, subtitle, 'cf-small', 'middle');
  }

  function bars(parent, rows, max, { start = 12, width = 396, gap = 45, top = 13, selected = -1 } = {}) {
    rows.forEach(([name, value, printed, tone], index) => {
      const y = top + index * gap;
      label(parent, start, y + 10, name, 'cf-strong');
      label(parent, start + width, y + 10, printed, 'cf-mono', 'end');
      rect(parent, start, y + 18, width, 10, 'cf-track', 3);
      rect(parent, start, y + 18, Math.max(1, width * value / max), 10, `cf-fill cf-${tone}${selected >= 0 && selected !== index ? ' cf-soft' : ''}`, 3);
    });
  }

  function switchover(parent, selected) {
    const after = selected > 0;
    box(parent, 124, 12, 172, 35, 'Read-write service', '');
    arrow(parent, 210, 47, after ? 294 : 126, 83, 'cf-active');
    box(parent, 52, 84, 148, 48, 'Instance 1', after ? 'Old primary' : 'Primary', after ? 'quiet' : 'teal');
    box(parent, 220, 84, 148, 48, 'Instance 2', after ? 'Promoted primary' : 'Standby', after ? 'teal' : 'quiet');
    label(parent, 210, 155, selected === 2 ? 'Run 1: 29 of 29 ACKed writes found' : 'Clients keep the read-write service address', 'cf-mono', 'middle');
  }

  function milestones(parent, stages, selected) {
    const step = 396 / stages.length;
    line(parent, `M35 58H385`);
    stages.forEach(([key, value], index) => {
      const x = 12 + step * (index + .5);
      svg(parent, 'circle', { cx: x, cy: 58, r: 6, class: `cf-point ${selected === index ? 'cf-point-active' : ''}` });
      label(parent, x, 35, key, 'cf-strong', 'middle');
      label(parent, x, 84, value, 'cf-mono', 'middle');
    });
  }

  const pgbench = [
    [8, 1011, '1,011.0 TPS', 7.91], [16, 1022.8, '1,022.8 TPS', 15.64],
    [32, 1094.3, '1,094.3 TPS', 29.24], [64, 1115.3, '1,115.3 TPS', 57.38]
  ];

  function concurrency(parent, selected) {
    label(parent, 12, 15, 'Throughput', 'cf-strong');
    label(parent, 228, 15, 'Mean latency', 'cf-strong');
    pgbench.forEach(([clients, tps, printed, latency], i) => {
      const y = 29 + 35 * i;
      label(parent, 12, y + 10, String(clients), 'cf-mono');
      label(parent, 198, y + 10, printed, 'cf-small', 'end');
      label(parent, 408, y + 10, `${latency.toFixed(2)} ms`, 'cf-small', 'end');
      rect(parent, 36, y + 15, 162, 7, 'cf-track', 3);
      rect(parent, 228, y + 15, 180, 7, 'cf-track', 3);
      rect(parent, 36, y + 15, 162 * tps / 1200, 7, `cf-fill cf-blue${selected === i ? '' : ' cf-soft'}`, 3);
      rect(parent, 228, y + 15, 180 * latency / 60, 7, `cf-fill cf-amber${selected === i ? '' : ' cf-soft'}`, 3);
    });
    label(parent, 12, 180, 'Clients', 'cf-small');
  }

  function walStorm(parent, selected) {
    const steps = ['Write WAL', 'Receive', 'Flush', 'Replay'];
    steps.forEach((title, index) => {
      const x = 12 + index * 101;
      box(parent, x, 16, 93, 36, title, '', selected === index - 1 ? 'teal' : 'quiet');
      if (index) arrow(parent, x - 8, 34, x - 1, 34, selected === index - 1 ? 'cf-active' : '');
    });
    label(parent, 12, 72, '24 pgbench clients + 16 payload writers', 'cf-small');
    bars(parent, [
      ['Status-observed promotion', 17.62, '17.62 s', 'violet'],
      ['Gap between successful writes', 16.36, '16.36 s', 'teal'],
      ['All three instances healthy', 28.97, '28.97 s', 'blue']
    ], 30, { top: 87, gap: 34 });
    label(parent, 12, 199, 'WAL across the run: 14.69 MiB', 'cf-mono');
  }

  function quorum(parent, selected) {
    const eligible = 2 - selected;
    box(parent, 130, 12, 160, 44, 'Primary', 'Wait policy: ANY 1');
    [53, 226].forEach((x, index) => {
      const online = index < eligible;
      arrow(parent, x + 70, 87, 210, 58, online ? 'cf-active' : 'cf-dashed');
      box(parent, x, 89, 140, 45, `Standby ${index + 1}`, online ? 'Eligible to ACK' : 'Unavailable', online ? 'teal' : 'quiet');
    });
    label(parent, 210, 156, eligible ? 'One eligible standby can satisfy the commit' : 'Commit can wait in IPC / SyncRep', 'cf-mono', 'middle');
  }

  function restore(parent, selected) {
    label(parent, 12, 20, 'Source history', 'cf-strong');
    line(parent, 'M34 58H390');
    [['Base backup', 50], ['+500 rows', 145], ['+250 rows', 240], ['DROP TABLE', 371]].forEach(([title, x], index) => {
      svg(parent, 'circle', { cx: x, cy: 58, r: 5, class: `cf-point ${index === 3 ? 'cf-point-warn' : ''}` });
      label(parent, x, 45, title, index === 3 ? 'cf-small cf-warning' : 'cf-small', 'middle');
    });
    line(parent, 'M287 54V119', 'cf-dashed');
    label(parent, 293, 82, 'UTC target', 'cf-small');
    if (selected) {
      arrow(parent, 51, 59, 51, 116, 'cf-active');
      arrow(parent, 51, 119, 287, 119, 'cf-active');
      label(parent, 12, 151, 'Recovery cluster: replay stops at target', 'cf-strong');
    } else {
      label(parent, 12, 151, 'The source continues past the recovery target', 'cf-small');
    }
  }

  function network(parent, selected) {
    if (selected === 0) {
      bars(parent, [
        ['0 ms added delay', 16.63, '16.63 ms mean', 'teal'],
        ['50 ms added delay', 124.66, '124.66 ms mean', 'blue'],
        ['150 ms added delay', 349.11, '349.11 ms mean', 'amber']
      ], 350, { top: 9, gap: 38 });
      label(parent, 12, 136, 'Mean commit latency in the recorded sweep', 'cf-small');
      return;
    }
    box(parent, 18, 48, 117, 48, selected === 1 ? 'Old primary' : 'Fenced standby', 'Isolated', 'amber');
    box(parent, 277, 48, 125, 48, selected === 1 ? 'New primary' : 'Other instances', 'Available', 'teal');
    line(parent, 'M135 72H167M245 72H277', 'cf-dashed');
    label(parent, 210, 77, '×', 'cf-warning cf-strong', 'middle');
    label(parent, 210, 131, selected === 1 ? '55.70 s to status-observed promotion' : 'Check the metric for the selected instance', 'cf-mono', 'middle');
  }

  function redpanda(parent, selected) {
    const phases = [
      ['Produce', '100,000 events', 8, 108, 'violet'],
      ['Redpanda', 'Backlog', 126, 84, 'quiet'],
      ['Consume', '2,000 / batch', 220, 94, 'blue'],
      ['COPY', '50 commits', 324, 88, 'teal']
    ];
    phases.forEach(([name, detail, x, width, tone], i) => {
      if (i) arrow(parent, x - 10, 34, x - 1, 34, 'cf-active');
      box(parent, x, 12, width, 45, name, detail, i === [0, 2, 3][selected] ? tone : 'quiet');
    });
    const x = 12;
    const width = 396;
    const producerWidth = width * 2.954 / (2.954 + 1.458);
    const consumerWidth = width - producerWidth;
    const boundary = x + producerWidth;
    label(parent, x, 78, 'Separate producer run', 'cf-small');
    label(parent, boundary + 7, 78, 'Consumer run', 'cf-small');
    rect(parent, x, 87, producerWidth - 2, 24, `cf-fill cf-violet${selected === 0 ? '' : ' cf-soft'}`, 4);
    rect(parent, boundary + 2, 87, consumerWidth - 2, 24, `cf-fill cf-blue${selected === 1 ? '' : ' cf-soft'}`, 4);
    label(parent, x + producerWidth / 2, 103, '2.954 s', 'cf-onfill cf-mono', 'middle');
    label(parent, boundary + consumerWidth / 2, 103, '1.458 s', 'cf-onfill cf-mono', 'middle');
    line(parent, `M${boundary + 2} 118v7h${consumerWidth - 2}v-7`, 'cf-active');
    for (let i = 0; i < 50; i++) {
      rect(parent, boundary + 2 + i * (consumerWidth - 3) / 50, 133, 1.2, 9, `cf-fill cf-teal${selected === 2 ? '' : ' cf-soft'}`, 0);
    }
    const share = 0.557 / 1.458;
    label(parent, x, 131, 'DB share of consumer time', 'cf-strong');
    rect(parent, x, 142, 195, 9, 'cf-track', 4);
    rect(parent, x, 142, 195 * share, 9, 'cf-fill cf-teal', 4);
    label(parent, x, 170, '0.557 s ÷ 1.458 s = 38.2%', 'cf-mono');
    label(parent, 408, 160, '50 batches', 'cf-mono', 'end');
    label(parent, 408, 176, 'COPY + commit', 'cf-small', 'end');
  }

  function shards(parent, selected) {
    box(parent, 122, 9, 176, 41, 'Application router', 'worker ID modulo 2');
    [12, 224].forEach((x, i) => {
      arrow(parent, 210, 50, x + 92, 82, i === 0 && selected ? 'cf-dashed' : 'cf-active');
      rect(parent, x, 83, 184, 72, `cf-box cf-${i === 0 && selected ? 'amber' : 'teal'}`);
      label(parent, x + 12, 103, `Shard ${i + 1} · ${i ? 'odd' : 'even'} workers`, 'cf-strong');
      label(parent, x + 12, 123, i === 0 && selected ? 'Primary removed' : 'Primary + standbys', 'cf-small');
      if (selected) label(parent, x + 12, 142, i ? '13,797 writes · 0 errors' : '82 errors · 0 missing ACKs', 'cf-small');
    });
  }

  function distributed(parent, selected) {
    box(parent, 126, 7, 168, 35, 'SQL clients', '');
    [12, 150, 288].forEach((x, i) => {
      arrow(parent, 210, 42, x + 60, 70, i === 0 && selected ? 'cf-dashed' : '');
      box(parent, x, 72, 120, 37, `Node ${i + 1}`, '', selected && i === 0 ? 'amber' : 'quiet');
      if (selected && i === 0) {
        label(parent, x + 60, 131, 'Unavailable', 'cf-warning cf-small', 'middle');
        return;
      }
      const leaseA = selected ? i === 1 : i === 0;
      const leaseB = i === 2;
      rect(parent, x + 5, 118, 110, 40, 'cf-track');
      label(parent, x + 60, 133, `Range A · ${leaseA ? 'lease' : 'replica'}`, leaseA ? 'cf-strong' : 'cf-small', 'middle');
      label(parent, x + 60, 150, `Range B · ${leaseB ? 'lease' : 'replica'}`, leaseB ? 'cf-strong' : 'cf-small', 'middle');
    });
    label(parent, 210, 179, 'Illustrative replica placement and lease movement', 'cf-small', 'middle');
  }

  const figures = {
    1: {
      title: 'Where the read-write service sends clients', height: 168, draw: switchover,
      stages: [
        ['Before handoff', 'Instance 1 is primary. Clients connect through the read-write service.'],
        ['After handoff', 'Instance 2 becomes primary and receives new connections. Existing connections may have to reconnect.'],
        ['Reconcile ACKs', 'The two handoffs took 3.13 and 3.15 seconds. The new primary had every acknowledged row even though clients reported nine and eight unsuccessful attempts.']
      ]
    },
    2: {
      title: 'Three observations after abrupt primary loss', height: 104,
      draw: (parent, selected) => milestones(parent, [['Role change', '2.17 s'], ['Write gap', '2.75 s'], ['Three healthy', '12.44 s']], selected),
      stages: [
        ['Role change', 'The polling script reported 2.17 seconds to observe the new role. The current script starts the clock at the fault request and separately checks for a successful write.'],
        ['Write gap', 'The 2.75-second gap is the interval between successful writes. One additional row survived without a client acknowledgment.'],
        ['Redundancy', 'All three instances were healthy after 12.44 seconds in the recorded run. The three displayed durations measure distinct outcomes.']
      ]
    },
    3: {
      title: 'More clients, similar throughput, higher latency', height: 190, draw: concurrency,
      stages: pgbench.map(([clients, , tps, latency]) => [`${clients} clients`, `${clients} clients completed ${tps} at ${latency.toFixed(2)} ms mean latency in a 10-second run. No transaction failures were recorded.`])
    },
    4: {
      title: 'WAL progress and failover measurements', height: 210, draw: walStorm,
      stages: [
        ['Receive', 'Incoming WAL reaches the standby. A receive position describes transfer progress.'],
        ['Flush', 'The standby has made WAL durable up to the flush position. Synchronous commit can depend on this milestone.'],
        ['Replay', 'The standby has applied WAL through the replay position. Replaying received changes advances the state visible on that standby.'],
        ['Measurements', 'The 14.69 MiB is the WAL span across the run. Promotion, client write gap, and full recovery use different boundaries. The recovered primary contained all 1,317 acknowledged payloads.']
      ]
    },
    5: {
      title: 'How many standbys can acknowledge WAL?', height: 169, draw: quorum,
      stages: [
        ['Two standbys', 'The required quorum is one. Either eligible standby can provide the durable acknowledgment.'],
        ['One standby', 'One remains eligible, which still satisfies ANY 1. The observed write took 137 ms.'],
        ['No standbys', 'With the quorum still required, the commit waits in IPC / SyncRep. It finished once an eligible standby returned, after about 2.17 seconds in this run.']
      ]
    },
    6: {
      title: 'Replay a backup to a point before the drop', height: 165, draw: restore,
      stages: [
        ['Source history', 'The UTC target was recorded after both good batches, about 3.35 seconds before the table was dropped. The source continues on its current timeline.'],
        ['Recovery cluster', 'The separate cluster used the base backup and archived WAL to reach the target. The recorded restore took 25.92 seconds and recovered 750 rows with valid checksums.']
      ]
    },
    7: {
      title: 'Delay, partition, and fencing test different conditions', height: 150, draw: network,
      stages: [
        ['Delay', 'Added standby egress delay slowed synchronous commits in the recorded sweep. The bars show observed mean commit latency.'],
        ['Partition', 'The primary was isolated. The status poll observed promotion after 55.70 seconds. Once the partition healed, the old primary rejoined as a standby.'],
        ['Fencing', 'Fencing isolates a selected instance from serving PostgreSQL. The fencing metric was checked on that instance.']
      ]
    },
    8: {
      title: 'Three timers for the Redpanda and COPY path', height: 188, draw: redpanda,
      stages: [
        ['Producer', '2.954 s to publish 100,000 events and finish producing the backlog. The consumer stage starts after this producer run.'],
        ['Consumer', '1.458 s to consume and load the existing backlog, including the database calls. This is 68,583.2 rows/s for the measured stage.'],
        ['COPY + commit', '0.557 s is the time accumulated inside COPY and commit across 50 batches of 2,000 rows. That time is already inside the 1.458 s consumer timer. Each mark represents one batch.']
      ]
    },
    9: {
      title: 'The application chooses between two independent shards', height: 168, draw: shards,
      stages: [
        ['Steady state', 'The harness distributes even-numbered workers to shard 1 and odd-numbered workers to shard 2. Each cluster has its own primary and standbys.'],
        ['Shard 1 failure', 'Shard 1 recorded 82 errors and zero missing acknowledged keys during the failover exercise. Shard 2 processed 13,797 writes with zero errors.']
      ]
    },
    10: {
      title: 'Range leases can move independently of SQL endpoints', height: 188, draw: distributed,
      stages: [
        ['All nodes available', 'A SQL endpoint routes the request to the relevant range. Here each range has three replicas and one leaseholder. The shown placement is illustrative.'],
        ['Node 1 unavailable', 'The remaining replicas can retain quorum, and the affected range can acquire a new leaseholder. The recorded run reported 11 client errors and 10.26 seconds to restore all three nodes.']
      ]
    }
  };

  return id => {
    if (!Object.hasOwn(figures, id)) return null;
    const spec = figures[id];
    const figure = html('figure', 'cnpg-figure');
    figure.dataset.lessonId = id;
    const caption = html('figcaption', 'cnpg-caption', spec.title);
    const viewport = html('div', 'cnpg-viewport');
    const chart = svg(viewport, 'svg', { viewBox: `0 0 ${chartWidth} ${spec.height}`, role: 'img', 'aria-label': spec.title });
    const controls = html('div', 'cnpg-options');
    controls.setAttribute('role', 'group');
    controls.setAttribute('aria-label', 'Explore diagram');
    const detail = html('p', 'cnpg-detail');
    detail.setAttribute('role', 'status');
    const buttons = spec.stages.map(([name], index) => {
      const button = html('button', 'cnpg-stage', name);
      button.type = 'button';
      button.addEventListener('click', () => select(index));
      controls.append(button);
      return button;
    });

    function select(index) {
      figure.dataset.stage = index;
      const [name, description] = spec.stages[index];
      buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
      chart.replaceChildren();
      chart.setAttribute('aria-label', `${spec.title}. ${name}`);
      svg(chart, 'desc', {}, description);
      spec.draw(chart, index);
      detail.textContent = description;
    }

    figure.append(caption, viewport, controls, detail);
    select(0);
    return figure;
  };
})();
