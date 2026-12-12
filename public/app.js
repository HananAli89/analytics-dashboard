// Polls the two APIs and updates every panel.
//   /api/summary    -> Stream Analytics results (Blob storage)
//   /api/operations -> orders in Cosmos DB

const REFRESH_MS = 15000;

// Same colour for a category everywhere on the page
const COLORS = {
  'Computers': '#3D7BFF',
  'TVs': '#FF8A3D',
  'Audio': '#A879FF',
  'Phones & Tablets': '#2FD08A',
  'Gaming': '#FFD23F',
};
const STAGE_COLORS = { 'Pending': '#FFB547', 'In progress': '#3D7BFF', 'Fulfilled': '#2FD08A' };

const money = (n) => '$' + Number(n).toLocaleString('en-CA', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const shortTime = (iso) => (iso ? new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }) : '–');
const hm = (iso) => new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const pill = (status) => `<span class="pill ${status.replace(' ', '-')}">${status}</span>`;
const $ = (id) => document.getElementById(id);

function timeAgo(iso) {
  if (!iso) return '';
  const s = Math.round((Date.now() - new Date(iso)) / 1000);
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  return `${Math.round(s / 3600)} h ago`;
}

// Chart.js defaults for the dark theme
Chart.defaults.color = '#8C9AB8';
Chart.defaults.borderColor = '#1D2B50';
Chart.defaults.font.family = '"Segoe UI", system-ui, sans-serif';

const categoryChart = new Chart($('category-chart'), {
  type: 'doughnut',
  data: { labels: [], datasets: [{ data: [], backgroundColor: [], borderColor: '#0E1730', borderWidth: 3 }] },
  options: {
    maintainAspectRatio: false,
    cutout: '68%',
    plugins: {
      legend: { position: 'right', labels: { boxWidth: 10, boxHeight: 10, padding: 14 } },
      tooltip: { callbacks: { label: (ctx) => ` ${ctx.label}: ${money(ctx.parsed)}` } },
    },
  },
});

const windowChart = new Chart($('window-chart'), {
  type: 'line',
  data: {
    labels: [],
    datasets: [{
      label: 'Revenue',
      data: [],
      borderColor: '#3D7BFF',
      backgroundColor: (ctx) => {
        const { chart } = ctx;
        if (!chart.chartArea) return 'rgba(61, 123, 255, 0.15)';
        const g = chart.ctx.createLinearGradient(0, chart.chartArea.top, 0, chart.chartArea.bottom);
        g.addColorStop(0, 'rgba(61, 123, 255, 0.35)');
        g.addColorStop(1, 'rgba(61, 123, 255, 0)');
        return g;
      },
      fill: true,
      tension: 0.35,
      pointRadius: 4,
      pointBackgroundColor: '#FFE000',
      pointBorderColor: '#FFE000',
    }],
  },
  options: {
    maintainAspectRatio: false,
    plugins: {
      legend: { display: false },
      tooltip: { callbacks: { label: (ctx) => ` ${money(ctx.parsed.y)}` } },
    },
    scales: {
      y: { beginAtZero: true, ticks: { callback: (v) => '$' + v.toLocaleString() } },
      x: { grid: { display: false } },
    },
  },
});

// ---------- Stream Analytics panels ----------
function renderSummary(s) {
  $('kpi-revenue').textContent = money(s.totalRevenue);
  $('kpi-units').textContent = s.totalUnits.toLocaleString();

  // Doughnut
  categoryChart.data.labels = s.categories.map((c) => c.category);
  categoryChart.data.datasets[0].data = s.categories.map((c) => c.revenue);
  categoryChart.data.datasets[0].backgroundColor = s.categories.map((c) => COLORS[c.category] || '#888');
  categoryChart.update();
  $('doughnut-total').textContent = s.categories.length ? money(s.totalRevenue) : '–';

  // Line
  windowChart.data.labels = s.windows.map((w) => hm(w.windowEnd));
  windowChart.data.datasets[0].data = s.windows.map((w) => w.revenue);
  windowChart.update();

  // Category share
  $('category-share').innerHTML = s.categories.length
    ? s.categories.map((c) => {
        const share = s.totalRevenue ? Math.round((c.revenue / s.totalRevenue) * 100) : 0;
        const color = COLORS[c.category] || '#888';
        return `
          <div class="share-row">
            <div class="share-name"><span class="swatch" style="background:${color}"></span>${esc(c.category)}</div>
            <div class="bar-track"><div class="bar-fill" style="width:${share}%;background:${color}"></div></div>
            <div class="share-values">${money(c.revenue)}<small>${c.unitsSold} units · ${share}%</small></div>
          </div>`;
      }).join('')
    : '<p class="empty">Waiting for the first 5-minute window…</p>';
}

// ---------- Cosmos DB panels ----------
function renderOperations(o) {
  $('kpi-orders').textContent = o.orderCount.toLocaleString();
  $('kpi-customers').textContent = `${o.customerCount} customers · Cosmos DB`;
  $('kpi-aov').textContent = money(o.averageOrderValue);
  $('kpi-fulfilment').textContent = o.fulfilmentRate + '%';
  $('kpi-alerts').textContent = o.highValueCount;
  $('kpi-threshold').textContent = `Orders ≥ ${money(o.highValueThreshold)}`;
  $('signal-sub').textContent = `Orders of ${money(o.highValueThreshold)} or more, newest first, with their fulfilment status.`;

  // High-value orders
  $('alert-list').innerHTML = o.highValueOrders.length
    ? o.highValueOrders.map((a) => `
        <div class="alert-card">
          <div class="amount">${money(a.total)}</div>
          <div class="who">Order <strong>${esc(a.orderId)}</strong> · ${a.itemCount} item${a.itemCount === 1 ? '' : 's'}</div>
          <div class="meta">Customer ${esc(a.customerId)} · ${shortTime(a.createdAt)} · ${pill(a.status)}</div>
        </div>`).join('')
    : '<p class="empty">No high-value orders yet. Orders above the threshold will appear here.</p>';

  // Pipeline
  const max = Math.max(1, o.orderCount);
  const waiting = o.statusCounts['Pending'] + o.statusCounts['In progress'];
  $('pipeline').innerHTML = ['Pending', 'In progress', 'Fulfilled'].map((stage) => `
      <div class="stage-row">
        <span class="stage-name">${stage}</span>
        <div class="stage-track"><div class="stage-fill" style="width:${(o.statusCounts[stage] / max) * 100}%;background:${STAGE_COLORS[stage]}"></div></div>
        <span class="stage-count">${o.statusCounts[stage]}</span>
      </div>`).join('') + `
    <div class="pipeline-note">
      <strong>${o.statusCounts['Fulfilled']}</strong> of <strong>${o.orderCount}</strong> orders fulfilled ·
      <strong>${waiting}</strong> waiting for an employee
    </div>
    <div class="stage-tiles">
      ${['Pending', 'In progress', 'Fulfilled'].map((stage) => `
        <div class="stage-tile" style="border-top-color:${STAGE_COLORS[stage]}">
          <div class="pct">${o.orderCount ? Math.round((o.statusCounts[stage] / o.orderCount) * 100) : 0}%</div>
          <div class="lbl">${stage}</div>
        </div>`).join('')}
    </div>`;

  // Top products
  const topRevenue = o.topProducts.length ? o.topProducts[0].revenue : 1;
  $('top-products').innerHTML = o.topProducts.length
    ? o.topProducts.map((p) => `
        <div class="bar-item">
          <div class="bar-top"><span>${esc(p.name)}</span><span>${money(p.revenue)}</span></div>
          <div class="bar-track"><div class="bar-fill" style="width:${(p.revenue / topRevenue) * 100}%;background:${COLORS[p.category] || '#888'}"></div></div>
          <div class="bar-sub">${esc(p.category)} · ${p.unitsSold} sold</div>
        </div>`).join('')
    : '<p class="empty">No orders yet.</p>';

  // Customers
  $('customer-table').innerHTML = o.customers.length
    ? o.customers.map((c) => `
        <tr>
          <td><span class="avatar">${esc(String(c.customerId).slice(-2).toUpperCase())}</span><span class="cust-id">${esc(c.customerId)}</span></td>
          <td class="num">${c.orders}</td>
          <td class="num">${money(c.spend)}</td>
          <td>${pill(c.latestStatus)}</td>
          <td>${shortTime(c.lastOrderAt)}<span class="time-sub">${timeAgo(c.lastOrderAt)}</span></td>
        </tr>`).join('')
    : '<tr><td colspan="5" class="empty">No orders yet.</td></tr>';

  // Feed
  $('order-feed').innerHTML = o.recentOrders.length
    ? o.recentOrders.map((r) => `
        <li>
          <span class="time">${shortTime(r.createdAt)}</span>
          <div class="what">
            <strong>Order ${esc(r.orderId)}</strong>
            <span>${esc(r.summary)}</span>
          </div>
          <div class="right"><strong>${money(r.total)}</strong>${pill(r.status)}</div>
        </li>`).join('')
    : '<li class="empty">No orders yet.</li>';
}

function setStatus(state, text) {
  $('status-dot').className = 'dot ' + state;
  $('status-text').textContent = text;
}

async function load(url) {
  const res = await fetch(url);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || 'Request failed');
  return data;
}

async function refresh() {
  const [summary, operations] = await Promise.allSettled([load('/api/summary'), load('/api/operations')]);
  if (summary.status === 'fulfilled') renderSummary(summary.value);
  if (operations.status === 'fulfilled') renderOperations(operations.value);

  const failed = [summary, operations].filter((r) => r.status === 'rejected');
  if (failed.length === 0) setStatus('ok', 'Live · updated ' + new Date().toLocaleTimeString());
  else if (failed.length === 1) setStatus('', 'Partial data: ' + failed[0].reason.message);
  else setStatus('error', 'Could not load analytics');
}

refresh();
setInterval(refresh, REFRESH_MS);
