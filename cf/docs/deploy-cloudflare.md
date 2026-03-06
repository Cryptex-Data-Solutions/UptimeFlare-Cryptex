# Deploy to Cloudflare Workers

UptimeFlare runs on Cloudflare Workers (free tier) with a D1 database for state storage and Cloudflare Pages for the status page.

## Prerequisites

- [Cloudflare account](https://dash.cloudflare.com/sign-up)
- [Node.js](https://nodejs.org/) >= 18.x
- [Wrangler CLI](https://developers.cloudflare.com/workers/wrangler/install-and-update/) (`npm install -g wrangler`)

## Quick Start

### 1. Install Dependencies

```bash
npm install
```

### 2. Authenticate with Cloudflare

```bash
wrangler login
```

### 3. Create D1 Database

```bash
wrangler d1 create uptimeflare_d1
```

Update the `database_id` in both `wrangler.toml` and `worker/wrangler.toml` with the ID returned.

### 4. Configure Monitors

Edit `uptime.config.ts` with your monitors. See `uptime.config.full.ts` for all available options.

```typescript
const workerConfig: WorkerConfig = {
  monitors: [
    {
      id: 'my-api',
      name: 'My API',
      method: 'GET',
      target: 'https://api.example.com/health',
      expectedCodes: [200],
      timeout: 10000,
      latencyThreshold: 500,
      // JSON body checks (optional)
      responseJsonChecks: [
        { field: 'queue_depth', type: 'number', operator: 'gt', degraded: 100, failed: 500 },
      ],
    },
  ],
  notification: {
    webhook: {
      url: 'https://hooks.slack.com/services/YOUR/WEBHOOK/URL',
      payloadType: 'json',
      payload: { text: '$MSG' },
    },
    timeZone: 'Africa/Johannesburg',
    gracePeriod: 5,
  },
}
```

### 5. Deploy the Worker (Monitoring)

```bash
cd worker
wrangler deploy
```

The worker runs on a cron schedule (configured in `wrangler.toml`). By default it checks every minute.

### 6. Deploy the Status Page

```bash
npm run build
wrangler pages deploy .next
```

Or connect your repository to [Cloudflare Pages](https://pages.cloudflare.com/) for automatic deployments.

## Configuration Reference

### Monitor Options

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `id` | `string` | Yes | Unique identifier (keep stable to preserve history) |
| `name` | `string` | Yes | Display name |
| `method` | `string` | Yes | HTTP method or `TCP_PING` |
| `target` | `string` | Yes | URL or `host:port` for TCP |
| `expectedCodes` | `number[]` | No | Acceptable HTTP codes (default: 2xx) |
| `timeout` | `number` | No | Timeout in ms (default: 10000) |
| `headers` | `object` | No | Request headers |
| `body` | `string` | No | Request body (POST/PUT/PATCH) |
| `responseKeyword` | `string` | No | Response must contain this string |
| `responseForbiddenKeyword` | `string` | No | Response must NOT contain this string |
| `responseJsonChecks` | `array` | No | JSON body checks (see README) |
| `latencyThreshold` | `number` | No | Slow notification threshold (ms) |
| `checkProxy` | `string` | No | Geo-specific check proxy (`worker://`, `globalping://`) |
| `tooltip` | `string` | No | Tooltip on status page |
| `statusPageLink` | `string` | No | Clickable link on status page |
| `hideLatencyChart` | `boolean` | No | Hide latency chart for this monitor |

### Notification Options

| Option | Type | Description |
|--------|------|-------------|
| `webhook` | `object \| array` | Webhook config(s) — supports multiple |
| `timeZone` | `string` | Timezone for notification timestamps |
| `gracePeriod` | `number` | Minutes before sending DOWN notification |
| `skipNotificationIds` | `string[]` | Monitor IDs to skip notifications for |
| `skipErrorChangeNotification` | `boolean` | Don't notify on error reason changes |

### Callbacks

Define in `uptime.config.ts` under `workerConfig.callbacks`:

```typescript
callbacks: {
  onStatusChange: async (env, monitor, isUp, timeIncidentStart, timeNow, reason, ping, checkLocation, group) => {
    // Custom logic when monitor goes up/down
  },
  onJsonCheckDegraded: async (env, monitor, isDegraded, failedChecks, timeDegradedStart, timeNow, checkLocation, group) => {
    // Custom logic when JSON checks enter/exit degraded state
  },
}
```

## Geo-Specific Checks

### Durable Objects (Worker Proxy)

Check from specific Cloudflare locations using Durable Objects:

```typescript
{
  id: 'eu-check',
  name: 'EU API Check',
  method: 'GET',
  target: 'https://api.example.com',
  checkProxy: 'worker://weur', // Western Europe
  checkProxyFallback: true,
}
```

### GlobalPing

Check from [GlobalPing](https://www.jsdelivr.com/globalping) network:

```typescript
{
  id: 'global-check',
  name: 'Global API Check',
  method: 'GET',
  target: 'https://api.example.com',
  checkProxy: 'globalping://YOUR_TOKEN?magic=ZA',
}
```

## Custom Domain

Point a CNAME record to your Cloudflare Pages deployment to use a custom domain for the status page.

## Troubleshooting

### Check Worker Logs

```bash
wrangler tail --name uptimeflare_worker
```

### Test Locally

```bash
cd worker
wrangler dev
```

### Force a Check

Trigger the worker manually via the Cloudflare dashboard (Workers > your worker > Triggers > Cron).
