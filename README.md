# analytics-dashboard

Live analytics dashboard for the CST8915 Best Buy Cloud Store final project.

It combines two data sources:

- **Azure Stream Analytics results** in the `analytics-results` Blob container: units sold and revenue per product category in 5-minute tumbling windows, plus high-value order alerts.
- **Azure Cosmos DB for MongoDB** (`orderdb.orders`): order counts, average order value, fulfilment status, customers, top products and the latest orders.

The page refreshes every 15 seconds.

## Endpoints

| Endpoint | Purpose |
|---|---|
| `GET /` | Dashboard page |
| `GET /api/summary` | Stream Analytics totals per category, revenue per window, high-value alerts |
| `GET /api/operations` | Order pipeline, customers, top products and recent orders from Cosmos DB |
| `GET /health` | Health check |

## Configuration

| Variable | Source in AKS |
|---|---|
| `STORAGE_CONNECTION_STRING` | Secret `analytics-secrets` |
| `ORDER_DB_URI` | Secret `bestbuy-secrets` |
| `RESULTS_CONTAINER`, `ORDER_DB_NAME`, `ORDER_DB_COLLECTION_NAME` | ConfigMap `bestbuy-config` |
| `PRODUCT_SERVICE_URL`, `HIGH_VALUE_THRESHOLD` | Set in the deployment manifest |

## Run locally

```powershell
npm install
copy .env.example .env   # then fill in the values
npm run dev
```
Open http://localhost:8080.
