import { MonitorTarget, WebhookConfig } from '../../types/config'
import { maintenances, pageConfig, workerConfig } from '../../uptime.config'

function getMonitorGroup(monitorId: string): string | undefined {
  const groups = pageConfig.group
  if (!groups) return undefined

  for (const [groupName, ids] of Object.entries(groups)) {
    if (ids.includes(monitorId)) return groupName
  }
  return undefined
}

async function getWorkerLocation() {
  const res = await fetch('https://cloudflare.com/cdn-cgi/trace')
  const text = await res.text()

  const colo = /^colo=(.*)$/m.exec(text)?.[1]
  return colo
}

const fetchTimeout = (
  url: string,
  ms: number,
  { signal, ...options }: RequestInit<RequestInitCfProperties> | undefined = {}
): Promise<Response> => {
  const controller = new AbortController()
  const promise = fetch(url, { signal: controller.signal, ...options })
  if (signal) signal.addEventListener('abort', () => controller.abort())
  const timeout = setTimeout(() => controller.abort(), ms)
  return promise.finally(() => clearTimeout(timeout))
}

function withTimeout<T>(millis: number, promise: Promise<T>): Promise<T> {
  const timeout = new Promise<T>((resolve, reject) =>
    setTimeout(() => reject(new Error(`Promise timed out after ${millis}ms`)), millis)
  )

  return Promise.race([promise, timeout])
}

function formatStatusChangeNotification(
  monitor: any,
  isUp: boolean,
  timeIncidentStart: number,
  timeNow: number,
  reason: string,
  timeZone: string
) {
  const dateFormatter = new Intl.DateTimeFormat('en-US', {
    month: 'numeric',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: timeZone,
  })

  const group = getMonitorGroup(monitor.id)
  const groupPrefix = group ? `[${group}] ` : ''
  let downtimeDuration = Math.round((timeNow - timeIncidentStart) / 60)
  const timeNowFormatted = dateFormatter.format(new Date(timeNow * 1000))
  const timeIncidentStartFormatted = dateFormatter.format(new Date(timeIncidentStart * 1000))

  if (isUp) {
    return `✅ ${groupPrefix}${monitor.name} is up! \nThe service is up again after being down for ${downtimeDuration} minutes.`
  } else if (timeNow == timeIncidentStart) {
    return `🔴 ${groupPrefix}${
      monitor.name
    } is currently down. \nService is unavailable at ${timeNowFormatted}. \nIssue: ${
      reason || 'unspecified'
    }`
  } else {
    return `🔴 ${groupPrefix}${
      monitor.name
    } is still down. \nService is unavailable since ${timeIncidentStartFormatted} (${downtimeDuration} minutes). \nIssue: ${
      reason || 'unspecified'
    }`
  }
}

function formatLatencyThresholdNotification(
  monitor: any,
  isSlow: boolean,
  latency: number,
  threshold: number,
  timeSlowStart: number,
  timeNow: number,
  timeZone: string
) {
  const dateFormatter = new Intl.DateTimeFormat('en-US', {
    month: 'numeric',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: timeZone,
  })

  const group = getMonitorGroup(monitor.id)
  const groupPrefix = group ? `[${group}] ` : ''
  const timeNowFormatted = dateFormatter.format(new Date(timeNow * 1000))

  if (isSlow) {
    return `🐢 ${groupPrefix}${monitor.name} is slow! \nResponse time ${latency}ms exceeds threshold of ${threshold}ms at ${timeNowFormatted}.`
  } else {
    const slowDuration = Math.round((timeNow - timeSlowStart) / 60)
    return `⚡ ${groupPrefix}${monitor.name} is fast again! \nResponse time ${latency}ms is back below threshold of ${threshold}ms after being slow for ${slowDuration} minutes.`
  }
}

function formatJsonCheckDegradedNotification(
  monitor: any,
  isDegraded: boolean,
  failedChecks: string[],
  timeDegradedStart: number,
  timeNow: number,
  timeZone: string
) {
  const dateFormatter = new Intl.DateTimeFormat('en-US', {
    month: 'numeric',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: timeZone,
  })

  const group = getMonitorGroup(monitor.id)
  const groupPrefix = group ? `[${group}] ` : ''
  const timeNowFormatted = dateFormatter.format(new Date(timeNow * 1000))

  if (isDegraded) {
    return `⚠️ ${groupPrefix}${monitor.name} is degraded! \n${failedChecks.join('\n')} \nat ${timeNowFormatted}`
  } else {
    const degradedDuration = Math.round((timeNow - timeDegradedStart) / 60)
    return `✅ ${groupPrefix}${monitor.name} is no longer degraded! \nRecovered after ${degradedDuration} minutes.`
  }
}

function isMonitorInMaintenance(monitorId: string, timeNow: number): boolean {
  const maintenanceList = maintenances
    .filter(
      (m) =>
        new Date(timeNow * 1000) >= new Date(m.start) &&
        (!m.end || new Date(timeNow * 1000) <= new Date(m.end))
    )
    .map((e) => e.monitors || [])
    .flat()

  return maintenanceList.includes(monitorId)
}

function templateWebhookPlayload(payload: any, message: string) {
  for (const key in payload) {
    if (Object.prototype.hasOwnProperty.call(payload, key)) {
      if (payload[key] === '$MSG') {
        payload[key] = message
      } else if (typeof payload[key] === 'object' && payload[key] !== null) {
        templateWebhookPlayload(payload[key], message)
      }
    }
  }
}

async function webhookNotify(webhook: WebhookConfig, message: string) {
  if (Array.isArray(webhook)) {
    for (const w of webhook) {
      await webhookNotify(w, message)
    }
    return
  }

  console.log(
    'Sending webhook notification: ' + JSON.stringify(message) + ' to webhook ' + webhook.url
  )
  try {
    let url = webhook.url
    let method = webhook.method
    let headers = new Headers(webhook.headers as any)
    let payloadTemplated: { [key: string]: string | number } = JSON.parse(
      JSON.stringify(webhook.payload)
    )
    templateWebhookPlayload(payloadTemplated, message)
    let body = undefined

    switch (webhook.payloadType) {
      case 'param':
        method = method ?? 'GET'
        const urlTmp = new URL(url)
        for (const [k, v] of Object.entries(payloadTemplated)) {
          urlTmp.searchParams.append(k, v.toString())
        }
        url = urlTmp.toString()
        break
      case 'json':
        method = method ?? 'POST'
        if (headers.get('content-type') === null) {
          headers.set('content-type', 'application/json')
        }
        body = JSON.stringify(payloadTemplated)
        break
      case 'x-www-form-urlencoded':
        method = method ?? 'POST'
        if (headers.get('content-type') === null) {
          headers.set('content-type', 'application/x-www-form-urlencoded')
        }
        body = new URLSearchParams(payloadTemplated as any).toString()
        break
      default:
        throw 'Unrecognized payload type: ' + webhook.payloadType
    }

    console.log(
      `Webhook finalized parameters: ${method} ${url}, headers ${JSON.stringify(
        Object.fromEntries(headers.entries())
      )}, body ${JSON.stringify(body)}`
    )
    const resp = await fetchTimeout(url, webhook.timeout ?? 5000, { method, headers, body })

    if (!resp.ok) {
      console.log(
        'Error calling webhook server, code: ' + resp.status + ', response: ' + (await resp.text())
      )
    } else {
      console.log('Webhook notification sent successfully, code: ' + resp.status)
    }
  } catch (e) {
    console.log('Error calling webhook server: ' + e)
  }
}

// Auxiliary function to format notification and send it via webhook
const formatAndNotify = async (
  monitor: MonitorTarget,
  isUp: boolean,
  timeIncidentStart: number,
  timeNow: number,
  reason: string
) => {
  // Skip notification if monitor is in the skip list
  const skipList = workerConfig.notification?.skipNotificationIds
  if (skipList && skipList.includes(monitor.id)) {
    console.log(`Skipping notification for ${monitor.name} (${monitor.id} in skipNotificationIds)`)
    return
  }

  // Skip notification if monitor is in maintenance
  if (isMonitorInMaintenance(monitor.id, timeNow)) {
    console.log(`Skipping notification for ${monitor.name} (in maintenance)`)
    return
  }

  if (workerConfig.notification?.webhook) {
    const notification = formatStatusChangeNotification(
      monitor,
      isUp,
      timeIncidentStart,
      timeNow,
      reason,
      workerConfig.notification?.timeZone ?? 'Etc/GMT'
    )
    await webhookNotify(workerConfig.notification.webhook, notification)
  } else {
    console.log(`Webhook not set, skipping notification for ${monitor.name}`)
  }
}

// Auxiliary function to format latency threshold notification and send it via webhook
const formatAndNotifyLatency = async (
  monitor: MonitorTarget,
  isSlow: boolean,
  latency: number,
  threshold: number,
  timeSlowStart: number,
  timeNow: number
) => {
  // Skip notification if monitor is in the skip list
  const skipList = workerConfig.notification?.skipNotificationIds
  if (skipList && skipList.includes(monitor.id)) {
    console.log(`Skipping latency notification for ${monitor.name} (${monitor.id} in skipNotificationIds)`)
    return
  }

  // Skip notification if monitor is in maintenance
  if (isMonitorInMaintenance(monitor.id, timeNow)) {
    console.log(`Skipping latency notification for ${monitor.name} (in maintenance)`)
    return
  }

  if (workerConfig.notification?.webhook) {
    const notification = formatLatencyThresholdNotification(
      monitor,
      isSlow,
      latency,
      threshold,
      timeSlowStart,
      timeNow,
      workerConfig.notification?.timeZone ?? 'Etc/GMT'
    )
    await webhookNotify(workerConfig.notification.webhook, notification)
  } else {
    console.log(`Webhook not set, skipping latency notification for ${monitor.name}`)
  }
}

// Auxiliary function to format JSON check degraded notification and send it via webhook
const formatAndNotifyDegraded = async (
  monitor: MonitorTarget,
  isDegraded: boolean,
  failedChecks: string[],
  timeDegradedStart: number,
  timeNow: number
) => {
  // Skip notification if monitor is in the skip list
  const skipList = workerConfig.notification?.skipNotificationIds
  if (skipList && skipList.includes(monitor.id)) {
    console.log(`Skipping degraded notification for ${monitor.name} (${monitor.id} in skipNotificationIds)`)
    return
  }

  // Skip notification if monitor is in maintenance
  if (isMonitorInMaintenance(monitor.id, timeNow)) {
    console.log(`Skipping degraded notification for ${monitor.name} (in maintenance)`)
    return
  }

  if (workerConfig.notification?.webhook) {
    const notification = formatJsonCheckDegradedNotification(
      monitor,
      isDegraded,
      failedChecks,
      timeDegradedStart,
      timeNow,
      workerConfig.notification?.timeZone ?? 'Etc/GMT'
    )
    await webhookNotify(workerConfig.notification.webhook, notification)
  } else {
    console.log(`Webhook not set, skipping degraded notification for ${monitor.name}`)
  }
}

export {
  getMonitorGroup,
  getWorkerLocation,
  fetchTimeout,
  withTimeout,
  webhookNotify,
  formatStatusChangeNotification,
  formatAndNotify,
  formatLatencyThresholdNotification,
  formatAndNotifyLatency,
  formatJsonCheckDegradedNotification,
  formatAndNotifyDegraded,
}
