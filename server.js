// Best Buy analytics dashboard
// Two data sources:
//   1. Azure Stream Analytics results in Blob storage (sales per category per window, high-value order alerts)
//   2. Cosmos DB orders collection (order counts, fulfilment status, customers, products, recent orders)

const express = require('express');
const path = require('path');
const { BlobServiceClient } = require('@azure/storage-blob');
const { MongoClient } = require('mongodb');

const PORT = process.env.PORT || 8080;
const CONTAINER = process.env.RESULTS_CONTAINER || 'analytics-results';
const STORAGE_CONNECTION_STRING = process.env.STORAGE_CONNECTION_STRING;
const ORDER_DB_URI = process.env.ORDER_DB_URI;
const ORDER_DB_NAME = process.env.ORDER_DB_NAME || 'orderdb';
const ORDER_DB_COLLECTION_NAME = process.env.ORDER_DB_COLLECTION_NAME || 'orders';
const PRODUCT_SERVICE_URL = process.env.PRODUCT_SERVICE_URL; // e.g. http://product-service:3002
const HIGH_VALUE_THRESHOLD = Number(process.env.HIGH_VALUE_THRESHOLD || 1500);

// Clients are created once; each is null if its setting is missing
const containerClient = STORAGE_CONNECTION_STRING
  ? BlobServiceClient.fromConnectionString(STORAGE_CONNECTION_STRING).getContainerClient(CONTAINER)
  : null;

const ordersCollection = ORDER_DB_URI
  ? new MongoClient(ORDER_DB_URI).db(ORDER_DB_NAME).collection(ORDER_DB_COLLECTION_NAME)
  : null;

const app = express();
app.use(express.static(path.join(__dirname, 'public')));

const round2 = (n) => Math.round(n * 100) / 100;

// Products are grouped into categories by ID pairs (same rule as the Stream Analytics query)
function categoryOf(productId) {
  if (productId <= 2) return 'Computers';
  if (productId <= 4) return 'TVs';
  if (productId <= 6) return 'Audio';
  if (productId <= 8) return 'Phones & Tablets';
  return 'Gaming';
}

const STATUS_NAMES = { 0: 'Pending', 1: 'In progress', 2: 'Fulfilled' };

// Product names come from product-service when it is reachable (inside AKS);
// otherwise the dashboard falls back to "Product #id". Cached for 5 minutes.
let productNames = {};
let productNamesFetchedAt = 0;
async function getProductNames() {
  if (!PRODUCT_SERVICE_URL || Date.now() - productNamesFetchedAt < 5 * 60 * 1000) return productNames;
  productNamesFetchedAt = Date.now();
  try {
    const res = await fetch(PRODUCT_SERVICE_URL, { signal: AbortSignal.timeout(3000) });
    const products = await res.json();
    productNames = Object.fromEntries(products.map((p) => [p.id, p.name]));
  } catch (err) {
    console.warn('Could not load product names:', err.message);
  }
  return productNames;
}

// Stream Analytics writes line-separated JSON: one row per line.
// Category rows have "category"; alert rows have "alertType".
async function readStreamResults() {
  const categoryRows = [];
  const alertRows = [];
  for await (const blob of containerClient.listBlobsFlat()) {
    const buffer = await containerClient.getBlobClient(blob.name).downloadToBuffer();
    for (const line of buffer.toString('utf8').split('\n')) {
      if (!line.trim()) continue;
      const row = JSON.parse(line);
      if (row.alertType) alertRows.push(row);
      else if (row.category) categoryRows.push(row);
    }
  }
  return { categoryRows, alertRows };
}

app.get('/health', (req, res) => {
  res.json({
    status: 'ok',
    streamResultsConfigured: Boolean(containerClient),
    ordersDatabaseConfigured: Boolean(ordersCollection),
  });
});

// Stream Analytics view: totals per category, revenue per 5-minute window, high-value order alerts
app.get('/api/summary', async (req, res) => {
  if (!containerClient) {
    return res.status(500).json({ error: 'STORAGE_CONNECTION_STRING is not set' });
  }
  try {
    const { categoryRows, alertRows } = await readStreamResults();

    const byCategory = {};
    const byWindow = {};
    for (const row of categoryRows) {
      if (!byCategory[row.category]) {
        byCategory[row.category] = { category: row.category, unitsSold: 0, revenue: 0 };
      }
      byCategory[row.category].unitsSold += row.unitsSold;
      byCategory[row.category].revenue += row.revenue;
      if (!byWindow[row.windowEnd]) byWindow[row.windowEnd] = { revenue: 0, unitsSold: 0 };
      byWindow[row.windowEnd].revenue += row.revenue;
      byWindow[row.windowEnd].unitsSold += row.unitsSold;
    }

    const categories = Object.values(byCategory)
      .map((c) => ({ ...c, revenue: round2(c.revenue) }))
      .sort((a, b) => b.revenue - a.revenue);

    const windows = Object.keys(byWindow)
      .sort()
      .map((windowEnd) => ({
        windowEnd,
        revenue: round2(byWindow[windowEnd].revenue),
        unitsSold: byWindow[windowEnd].unitsSold,
      }));

    // The same order can only appear once per window, but keep the newest copy per order just in case
    const alertsByOrder = {};
    for (const a of alertRows) alertsByOrder[a.orderId] = a;
    const alerts = Object.values(alertsByOrder)
      .map((a) => ({ ...a, orderTotal: round2(a.orderTotal) }))
      .sort((a, b) => (a.detectedAt < b.detectedAt ? 1 : -1));

    res.json({
      totalRevenue: round2(categories.reduce((sum, c) => sum + c.revenue, 0)),
      totalUnits: categories.reduce((sum, c) => sum + c.unitsSold, 0),
      windowCount: windows.length,
      lastWindow: windows.length ? windows[windows.length - 1].windowEnd : null,
      categories,
      windows,
      alertCount: alerts.length,
      alerts: alerts.slice(0, 20),
    });
  } catch (err) {
    console.error('Could not read Stream Analytics results:', err.message);
    res.status(500).json({ error: 'Could not read Stream Analytics results' });
  }
});

// Cosmos DB view: order pipeline, customers, products and the latest orders
app.get('/api/operations', async (req, res) => {
  if (!ordersCollection) {
    return res.status(500).json({ error: 'ORDER_DB_URI is not set' });
  }
  try {
    const names = await getProductNames();
    const docs = await ordersCollection
      .find({}, { projection: { orderid: 1, customerid: 1, items: 1, status: 1 } })
      .sort({ _id: -1 })
      .limit(5000)
      .toArray();

    const statusCounts = { Pending: 0, 'In progress': 0, Fulfilled: 0 };
    const customers = {};
    const products = {};
    let revenue = 0;

    const orders = docs.map((doc) => {
      const items = doc.items || [];
      const total = items.reduce((sum, i) => sum + i.quantity * i.price, 0);
      const status = STATUS_NAMES[doc.status] || 'Unknown';
      // MongoDB ObjectIds contain the time the document was created
      const createdAt = doc._id.getTimestamp ? doc._id.getTimestamp().toISOString() : null;
      return { orderId: doc.orderid, customerId: doc.customerid, items, total, status, createdAt };
    });

    for (const o of orders) {
      revenue += o.total;
      if (statusCounts[o.status] !== undefined) statusCounts[o.status] += 1;

      const c = customers[o.customerId] || (customers[o.customerId] = {
        customerId: o.customerId, orders: 0, spend: 0, lastOrderAt: null, latestStatus: o.status,
      });
      c.orders += 1;
      c.spend += o.total;
      if (!c.lastOrderAt || o.createdAt > c.lastOrderAt) {
        c.lastOrderAt = o.createdAt;
        c.latestStatus = o.status;
      }

      for (const i of o.items) {
        const p = products[i.product] || (products[i.product] = {
          productId: i.product,
          name: names[i.product] || `Product #${i.product}`,
          category: categoryOf(i.product),
          unitsSold: 0,
          revenue: 0,
        });
        p.unitsSold += i.quantity;
        p.revenue += i.quantity * i.price;
      }
    }

    const orderCount = orders.length;
    res.json({
      orderCount,
      revenue: round2(revenue),
      averageOrderValue: orderCount ? round2(revenue / orderCount) : 0,
      fulfilmentRate: orderCount ? Math.round((statusCounts.Fulfilled / orderCount) * 100) : 0,
      highValueThreshold: HIGH_VALUE_THRESHOLD,
      statusCounts,
      customers: Object.values(customers)
        .map((c) => ({ ...c, spend: round2(c.spend) }))
        .sort((a, b) => (a.lastOrderAt < b.lastOrderAt ? 1 : -1))
        .slice(0, 10),
      customerCount: Object.keys(customers).length,
      topProducts: Object.values(products)
        .map((p) => ({ ...p, revenue: round2(p.revenue) }))
        .sort((a, b) => b.revenue - a.revenue)
        .slice(0, 6),
      recentOrders: orders.slice(0, 12).map((o) => ({
        orderId: o.orderId,
        customerId: o.customerId,
        createdAt: o.createdAt,
        status: o.status,
        total: round2(o.total),
        itemCount: o.items.reduce((sum, i) => sum + i.quantity, 0),
        summary: o.items.map((i) => `${i.quantity} × ${names[i.product] || `Product #${i.product}`}`).join(', '),
      })),
    });
  } catch (err) {
    console.error('Could not read orders:', err.message);
    res.status(500).json({ error: 'Could not read orders from Cosmos DB' });
  }
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Analytics dashboard listening on port ${PORT}`);
  if (!containerClient) console.warn('STORAGE_CONNECTION_STRING is not set (Stream Analytics panels disabled)');
  if (!ordersCollection) console.warn('ORDER_DB_URI is not set (order panels disabled)');
});
