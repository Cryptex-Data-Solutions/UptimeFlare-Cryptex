# Deploy to AWS Lambda

UptimeFlare on AWS provides multi-region monitoring with detailed timing metrics, majority voting, and spike detection.

## Architecture

```
┌─────────────────────────────────────────────────────────────────────┐
│                      Regional Check Lambdas                          │
│  ┌──────────────┐  ┌──────────────┐  ┌──────────────┐              │
│  │ af-south-1   │  │ eu-west-1    │  │ us-east-1    │  ...         │
│  │ EventBridge  │  │ EventBridge  │  │ EventBridge  │              │
│  │ (1 min cron) │  │ (1 min cron) │  │ (1 min cron) │              │
│  │      ↓       │  │      ↓       │  │      ↓       │              │
│  │   Lambda     │  │   Lambda     │  │   Lambda     │              │
│  │  (checker)   │  │  (checker)   │  │  (checker)   │              │
│  └──────┬───────┘  └──────┬───────┘  └──────┬───────┘              │
│         └─────────────────┴────────┬────────┘                      │
│                                    ↓ (cross-region writes)         │
│  ┌─────────────────────────────────────────────────────────────┐   │
│  │                    Central Region (us-east-1)                │   │
│  │                                                              │   │
│  │  DynamoDB (Single Table)          API Gateway + Lambda       │   │
│  │  • Check Results (12hr TTL)       • /api/status              │   │
│  │  • Monitor State                  • /api/data                │   │
│  │  • Incidents (90d TTL)            • /api/history/{id}        │   │
│  │  • Latency History (12hr TTL)     • /api/incidents           │   │
│  │                                   • /api/badge               │   │
│  │  Aggregator Lambda                                           │   │
│  │  • Majority voting                                           │   │
│  │  • Spike detection                                           │   │
│  │  • Notifications                                             │   │
│  └─────────────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────────────┘
```

## Prerequisites

- AWS account with appropriate IAM permissions
- [Terraform](https://www.terraform.io/) >= 1.6.0
- [Node.js](https://nodejs.org/) >= 20.x
- [AWS CLI](https://aws.amazon.com/cli/) configured (`aws configure`)

## Quick Start

### 1. Build Lambda Functions

```bash
cd aws/lambdas/checker && npm install && npm run build && npm run package
cd ../aggregator && npm install && npm run build && npm run package
cd ../api && npm install && npm run build && npm run package
```

### 2. Configure Monitors

Edit `aws/uptime.config.aws.ts` with your monitors:

```typescript
export const workerConfig: WorkerConfig = {
  centralRegion: 'us-east-1',
  monitors: [
    {
      id: 'my-api',
      name: 'My API',
      method: 'GET',
      target: 'https://api.example.com/health',
      expectedCodes: [200],
      timeout: 10000,
      regions: ['us-east-1', 'eu-west-1', 'af-south-1'],
      primaryRegion: 'af-south-1',
      latencyThreshold: 500,
      // JSON body checks (optional)
      responseJsonChecks: [
        { field: 'oldest_pending_at', type: 'date', operator: 'gt', degraded: 5, failed: 10 },
        { field: 'processing_count', type: 'number', operator: 'gt', degraded: 10, failed: 50 },
      ],
      alerting: {
        downGracePeriod: 5,
        slowGracePeriod: 3,
        spikeDetection: {
          enabled: true,
          thresholdPercent: 200,
          baselineWindowMinutes: 30,
        },
      },
      group: 'API Services',
    },
  ],
  notification: {
    webhook: {
      url: 'https://hooks.slack.com/services/YOUR/WEBHOOK/URL',
      method: 'POST',
      payloadType: 'json',
      payload: { text: '$MSG' },
    },
    timeZone: 'Africa/Johannesburg',
    gracePeriod: 5,
  },
}
```

### 3. Configure Terraform

```bash
cd aws/terraform
cp terraform.tfvars.example terraform.tfvars
# Edit terraform.tfvars with your configuration
```

### 4. Deploy

```bash
terraform init
terraform plan -out=tfplan
terraform apply tfplan
```

## Configuration Reference

### Monitor Options (AWS-Specific)

In addition to the [common options](deploy-cloudflare.md#monitor-options), AWS monitors support:

| Option | Type | Required | Description |
|--------|------|----------|-------------|
| `regions` | `AWSRegion[]` | Yes | Regions to check from |
| `primaryRegion` | `AWSRegion` | Yes | Primary region for display (auto-added to `regions`) |
| `responseJsonChecks` | `array` | No | JSON body checks (see README) |
| `alerting.downGracePeriod` | `number` | No | Minutes before DOWN notification (default: 5) |
| `alerting.downVoteThreshold` | `number` | No | Regions required for DOWN (default: majority) |
| `alerting.slowGracePeriod` | `number` | No | Minutes before SLOW notification (default: 3) |
| `alerting.spikeDetection` | `object` | No | Spike detection config |
| `group` | `string` | No | Monitor group for display |

### Available Regions

`us-east-1`, `us-east-2`, `us-west-1`, `us-west-2`, `af-south-1`, `ap-east-1`, `ap-south-1`, `ap-southeast-1`, `ap-southeast-2`, `ap-northeast-1`, `ap-northeast-2`, `ap-northeast-3`, `ca-central-1`, `eu-central-1`, `eu-west-1`, `eu-west-2`, `eu-west-3`, `eu-south-1`, `eu-north-1`, `me-south-1`, `sa-east-1`

### Majority Voting

Prevents false positives from single-region failures:
- Each region independently checks the target
- Aggregator collects results and applies majority vote
- Monitor is only marked **down** if `>= threshold` regions report down
- If some (but not majority) regions are down, status is **degraded**
- Default threshold: `ceil(regions.length / 2)`

### Spike Detection

Detects sudden latency increases against a rolling baseline:
- `thresholdPercent`: percentage increase that triggers alert (e.g. `200` = 2x baseline)
- `baselineWindowMinutes`: rolling window for calculating median baseline
- Notifications include timing breakdown to identify the cause (DNS, TLS, TTFB)

### Timing Metrics

The AWS checker uses `undici` for granular timing:

| Metric | Description |
|--------|-------------|
| `dnsLookup` | DNS resolution time (ms) |
| `tcpConnect` | TCP connection establishment (ms) |
| `tlsHandshake` | TLS/SSL negotiation (ms) |
| `ttfb` | Time to first byte (ms) |
| `contentDownload` | Response body download (ms) |
| `total` | End-to-end latency (ms) |

### Callbacks

Define in `aws/uptime.config.aws.ts` under `workerConfig.callbacks`:

```typescript
callbacks: {
  onStatusChange: async (monitor, isUp, timeIncidentStart, timeNow, reason, regionStatuses, group) => {
    // Custom logic — regionStatuses includes per-region status and timing
  },
  onJsonCheckDegraded: async (monitor, isDegraded, failedChecks, timeDegradedStart, timeNow, regionStatuses, group) => {
    // Custom logic when JSON checks enter/exit degraded state
  },
  onLatencySpike: async (monitor, currentLatency, baselineLatency, spikePercent, region, timingBreakdown, group) => {
    // Custom logic on latency spikes
  },
}
```

## Multi-Tenant Status Pages

Deploy multiple branded status pages from a single monitoring backend. Each site gets its own CloudFront distribution, Lambda SSR, and optional custom domain.

### Site Configuration

```typescript
// sites/service1.ts
const config: SiteConfig = {
  id: 'service1',
  title: 'Service 1 Status',
  domain: 'status.service1.com',
  monitors: ['svc1_api', 'svc1_database'],
  groups: {
    'Core Services': ['svc1_api', 'svc1_database'],
  },
}
```

### Terraform

```hcl
status_pages = {
  service1 = {
    custom_domain   = "status.service1.com"
    certificate_arn = "arn:aws:acm:us-east-1:123456789:certificate/xxx"
  }
}
```

### Domain Setup

1. Create ACM certificates in `us-east-1` (required for CloudFront)
2. Add CNAME records pointing to CloudFront distribution domains

### Cost per Status Page

| Resource | Monthly Cost |
|----------|-------------|
| CloudFront | ~$0.50 |
| Lambda SSR | ~$1-3 |
| S3 static assets | ~$0.10 |
| **Per-site total** | **~$2-4/mo** |

## API Endpoints

| Endpoint | Description |
|----------|-------------|
| `GET /api/status` | Full status with region breakdown and timing |
| `GET /api/data` | Compatible format for existing status page integrations |
| `GET /api/history/{monitorId}` | Latency history (12-hour window) |
| `GET /api/history/{monitorId}/all` | Latency history for all regions |
| `GET /api/incidents` | Incident history grouped by month |
| `GET /api/badge?id={monitorId}` | Shields.io compatible status badge |
| `GET /api/config` | Safe config fields (monitors, page config) |

## Cost Estimate

For 50 monitors, 5 regions, 1-minute checks:

| Resource | Monthly Cost |
|----------|-------------|
| DynamoDB (on-demand) | ~$16-20 |
| Lambda (checkers) | ~$2-3 |
| Lambda (aggregator) | ~$0.50 |
| Lambda (API) | ~$0.20 |
| API Gateway | ~$0.35 |
| EventBridge | ~$0.50 |
| CloudWatch Logs | ~$1-2 |
| **Total** | **~$21-27/mo** |

## Troubleshooting

### Check Lambda Logs

```bash
aws logs tail /aws/lambda/uptimeflare_checker_af_south_1 --follow
aws logs tail /aws/lambda/uptimeflare_aggregator --follow
aws logs tail /aws/lambda/uptimeflare_api --follow
```

### Test API

```bash
curl https://your-api-id.execute-api.us-east-1.amazonaws.com/api/status
```

### Force Check Execution

```bash
aws lambda invoke --function-name uptimeflare_checker_af_south_1 response.json
cat response.json | jq
```

## Comparison with Cloudflare Version

| Feature | Cloudflare | AWS |
|---------|------------|-----|
| Check locations | Cloudflare edge (310+ cities) | AWS regions (30+) |
| Timing details | Total only | DNS/TLS/TTFB breakdown |
| Multi-region per check | Via Durable Objects | Native multi-region Lambda |
| Majority voting | Not built-in | Built-in |
| Spike detection | Not built-in | Built-in |
| JSON body checks | Supported | Supported |
| Status page | Cloudflare Pages | CloudFront + Lambda SSR |
| Cost | ~Free tier | ~$20-30/mo |
