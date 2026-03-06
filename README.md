# UptimeFlare (Cryptex Fork)

A serverless uptime monitoring and status page solution with two deployment targets: **Cloudflare Workers** (free tier) and **AWS Lambda** (multi-region with advanced features).

Forked from [lyc8503/UptimeFlare](https://github.com/lyc8503/UptimeFlare) with enhancements for production use.

## Features

### Monitoring
- HTTP/HTTPS/TCP port monitoring with configurable intervals
- Custom request methods, headers, body, status codes, and keyword checks
- **JSON response body checks** with degraded/failed severity levels (`responseJsonChecks`)
- Latency threshold notifications (slow/fast transitions)
- Grace period support for all notification types
- Downtime notifications via configurable webhooks (Slack, Telegram, etc.)
- Custom callbacks for programmatic integrations

### Status Page
- Interactive latency charts
- Scheduled maintenance alerts and incident history
- Responsive UI with light/dark theme
- Monitor grouping, custom branding, and password protection
- JSON API for real-time status data

### Cloudflare-Specific
- Geo-specific checks from 310+ Cloudflare edge locations
- Durable Objects for remote region checking
- GlobalPing integration
- Free tier compatible

### AWS-Specific
- Multi-region Lambda checkers with majority voting
- Detailed timing breakdown (DNS, TCP, TLS, TTFB, content download)
- Latency spike detection against rolling baseline
- Multi-tenant status pages (CloudFront + Lambda SSR)
- DynamoDB single-table design with TTL-based cleanup

## Deployment

This repository supports two independent deployment targets:

- **[Deploy to Cloudflare](docs/deploy-cloudflare.md)** — Free, quick setup, single-region or multi-region via proxies
- **[Deploy to AWS](docs/deploy-aws.md)** — Multi-region native, detailed metrics, ~$20-30/mo

## Configuration

### Monitor Configuration

Monitors are defined in `uptime.config.ts` (Cloudflare) or `aws/uptime.config.aws.ts` (AWS).

```typescript
{
  id: 'my-api',
  name: 'My API',
  method: 'GET',
  target: 'https://api.example.com/health',
  expectedCodes: [200],
  timeout: 10000,
  responseKeyword: '"status":"ok"',
  latencyThreshold: 500,

  // JSON response body checks (both platforms)
  responseJsonChecks: [
    // Alert if oldest_pending_at is older than 5min (degraded) or 10min (down)
    { field: 'oldest_pending_at', type: 'date', operator: 'gt', degraded: 5, failed: 10 },
    // Alert if processing_count exceeds thresholds
    { field: 'processing_count', type: 'number', operator: 'gt', degraded: 10, failed: 50 },
  ],
}
```

### JSON Response Checks (`responseJsonChecks`)

Evaluate JSON response bodies against field-level thresholds with two severity levels:

| Property | Type | Description |
|----------|------|-------------|
| `field` | `string` | Dot-notation path (e.g. `data.status`, `pending_count`) |
| `type` | `'number' \| 'date' \| 'string' \| 'bool'` | Field type. `date` calculates age in minutes |
| `operator` | `'eq' \| 'neq' \| 'gt' \| 'lt' \| 'gte' \| 'lte' \| 'null' \| 'not_null'` | Comparison operator |
| `degraded` | `number \| string \| boolean` | Threshold for degraded (warning). Monitor stays up |
| `failed` | `number \| string \| boolean` | Threshold for failed. Monitor marked down |

**Evaluation rules:**
- Checks run after HTTP status and keyword validation
- `null` field values are skipped unless operator is `null` or `not_null`
- `date` type: parses field as date, compares age in minutes against threshold
- `failed` takes precedence over `degraded` if both thresholds are crossed
- Both `degraded` and `failed` are optional per check

### Callbacks

Both platforms support custom callbacks for programmatic integrations:

| Callback | Trigger |
|----------|---------|
| `onStatusChange` | Monitor goes up or down |
| `onIncident` | Each check while monitor is down |
| `onLatencyThreshold` | Response time crosses latency threshold |
| `onJsonCheckDegraded` | JSON check enters or exits degraded state |

## Development

```bash
# Install dependencies
npm install

# Local Cloudflare development
npm run dev

# Build status page
npm run build
```

## Upstream

Based on [UptimeFlare](https://github.com/lyc8503/UptimeFlare) by lyc8503. See the upstream repo for the original documentation and wiki.
