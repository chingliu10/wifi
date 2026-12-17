(() => {
  const root = document.getElementById('sales-analytics');
  if (!root) return;
  const data = JSON.parse(root.dataset.chart);
  const chart = document.getElementById('analytics-chart');
  const controls = document.getElementById('analytics-sources');
  const group = document.getElementById('analytics-group');
  const selectedTotal = document.getElementById('analytics-selected');
  const tooltip = document.getElementById('analytics-tooltip');
  const empty = document.getElementById('analytics-empty');
  const dateFormat = new Intl.DateTimeFormat(data.locale, { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
  const monthFormat = new Intl.DateTimeFormat(data.locale, { month: 'short', year: '2-digit', timeZone: 'UTC' });
  const shortDate = new Intl.DateTimeFormat(data.locale, { day: 'numeric', month: 'short', timeZone: 'UTC' });
  const money = new Intl.NumberFormat(data.locale, { maximumFractionDigits: 2 });
  const compact = new Intl.NumberFormat(data.locale, { notation: 'compact', maximumFractionDigits: 1 });
  const palette = ['#7950ca', '#b75b16', '#2563eb', '#b42368', '#397a40', '#774316', '#5368a2', '#a92936'];
  const date = value => new Date(value + 'T00:00:00Z');
  const label = bucket => bucket.from === bucket.to ? dateFormat.format(date(bucket.from)) :
    dateFormat.format(date(bucket.from)) + ' – ' + dateFormat.format(date(bucket.to));
  const colors = data.sources.map((source, index) => source.kind === 'gateway' ? '#0e817a' :
    source.kind === 'admin' ? '#64748b' : palette[(index - 2 + palette.length) % palette.length]);
  const individual = data.sources.map((source, i) => ({ ...source, color: colors[i],
    dash: i >= palette.length + 2 ? '5 4' : '' }));
  const combine = (id, name, sources, color) => ({
    id, name, color,
    amount: sources.reduce((sum, source) => sum + source.amount, 0),
    values: data.buckets.map((_, i) => sources.reduce((sum, source) => sum + source.values[i], 0))
  });
  const modes = {
    individual,
    channels: [
      ...individual.filter(source => source.kind === 'gateway'),
      combine('cashiers', data.names.cashiers, individual.filter(source => source.kind === 'cashier'), '#7950ca'),
      ...individual.filter(source => source.kind === 'admin')
    ],
    total: [combine('total', data.names.total, individual, '#0e817a')]
  };
  let sources = modes[group.value];
  let selected = new Set();
  const el = (name, attrs = {}, content) => {
    const node = document.createElementNS('http://www.w3.org/2000/svg', name);
    Object.entries(attrs).forEach(([key, value]) => node.setAttribute(key, value));
    if (content !== undefined) node.textContent = content;
    return node;
  };
  const append = (name, attrs, content) => {
    const node = el(name, attrs, content);
    chart.appendChild(node);
    return node;
  };
  const curve = points => points.map(([x, y], i) => {
    if (!i) return 'M' + x + ' ' + y;
    const [px, py] = points[i - 1];
    const mid = (px + x) / 2;
    // Horizontal midpoint controls stay between real values (no overshoot).
    return 'C' + mid + ' ' + py + ' ' + mid + ' ' + y + ' ' + x + ' ' + y;
  }).join(' ');

  const render = () => {
    const active = sources.filter(source => selected.has(source.id));
    selectedTotal.textContent = data.labels.selected + ': ' +
      money.format(active.reduce((sum, source) => sum + source.amount, 0)) + ' TZS';
    tooltip.textContent = '';
    chart.replaceChildren();
    empty.hidden = active.length > 0 && active.some(source => source.amount > 0);
    empty.textContent = active.length ? data.labels.noSales : data.labels.empty;
    if (!active.length) return;
    const max = active.reduce((highest, source) => source.values.reduce((m, value) => Math.max(m, value), highest), 0);
    const rough = Math.max(max / 4, 1);
    const magnitude = Math.pow(10, Math.floor(Math.log10(rough)));
    const step = ([1, 2, 2.5, 5, 10].find(value => value * magnitude >= rough) || 10) * magnitude;
    const top = step * 4;
    const x = i => data.buckets.length === 1 ? 482 : 78 + i * 796 / (data.buckets.length - 1);
    const y = amount => 300 - 268 * amount / top;
    append('text', { x: 10, y: 15, class: 'analytics-axis-label' }, 'TZS');
    for (let tick = 0; tick <= 4; tick++) {
      const amount = tick * step;
      append('line', { x1: 78, x2: 874, y1: y(amount), y2: y(amount), class: 'analytics-gridline' });
      append('text', { x: 68, y: y(amount) + 4, 'text-anchor': 'end', class: 'analytics-axis-label' }, compact.format(amount));
    }
    const skip = Math.max(1, Math.ceil(data.buckets.length / 12));
    data.buckets.forEach((bucket, i) => {
      if (i % skip !== 0 && i !== data.buckets.length - 1) return;
      if (i === data.buckets.length - 1 && i % skip !== 0 && i % skip < skip / 2) return;
      append('text', { x: x(i), y: 327, 'text-anchor': 'middle', class: 'analytics-axis-label' },
        data.grain === 'month' ? monthFormat.format(date(bucket.key)) : shortDate.format(date(bucket.from)));
    });

    const showBucket = i => {
      tooltip.textContent = label(data.buckets[i]) + ' · ' +
        active.map(source => source.name + ': ' + money.format(source.values[i]) + ' TZS').join('  |  ');
    };
    active.forEach(source => {
      const points = source.values.map((amount, i) => [x(i), y(amount)]);
      append('path', { d: curve(points), stroke: source.color, 'stroke-width': 3,
        'stroke-dasharray': source.dash || '', fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' });
      points.forEach(([cx, cy]) => append('circle', { cx, cy, r: 3, fill: source.color, class: 'analytics-dot' }));
    });
    // One accessible, full-height hit target per period (not one for each series).
    data.buckets.forEach((bucket, i) => {
      const spacing = data.buckets.length > 1 ? 796 / (data.buckets.length - 1) : 796;
      const left = Math.max(42, x(i) - spacing / 2);
      const right = Math.min(900, x(i) + spacing / 2);
      const hit = append('rect', { x: left, y: 20, width: right - left, height: 282,
        class: 'analytics-hit', tabindex: '0', role: 'button',
        'aria-label': label(bucket) + ': ' + active.map(source => source.name + ' ' + money.format(source.values[i]) + ' TZS').join(', ') });
      hit.addEventListener('pointerenter', () => showBucket(i));
      hit.addEventListener('click', () => showBucket(i));
      hit.addEventListener('focus', () => showBucket(i));
      hit.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); showBucket(i); }
      });
    });
  };
  const renderControls = () => {
    controls.replaceChildren();
    sources.forEach(source => {
      const label = document.createElement('label');
      const input = document.createElement('input');
      input.type = 'checkbox';
      input.checked = selected.has(source.id);
      input.addEventListener('change', () => {
        if (input.checked) selected.add(source.id);
        else selected.delete(source.id);
        render();
      });
      const mark = document.createElement('span');
      mark.className = 'analytics-swatch';
      mark.style.backgroundColor = source.color;
      const text = document.createElement('span');
      text.textContent = source.name;
      label.append(input, mark, text);
      controls.append(label);
    });
    render();
  };
  const reset = () => {
    sources = modes[group.value];
    selected = new Set(sources.filter(source => source.amount > 0 || source.id === 'gateway' || source.id === 'total').map(source => source.id));
    if (!selected.size) selected = new Set(sources.map(source => source.id));
    renderControls();
  };
  group.addEventListener('change', reset);
  document.getElementById('analytics-select-all').addEventListener('click', () => {
    selected = new Set(sources.map(source => source.id));
    renderControls();
  });
  document.getElementById('analytics-clear').addEventListener('click', () => {
    selected.clear();
    renderControls();
  });
  const period = document.getElementById('analytics-period');
  const togglePeriod = () => {
    document.querySelectorAll('[data-period-field]').forEach(label => {
      const visible = label.dataset.periodField === period.value;
      label.hidden = !visible;
      label.querySelector('input').disabled = !visible;
    });
  };
  period.addEventListener('change', togglePeriod);
  togglePeriod();
  reset();
})();
