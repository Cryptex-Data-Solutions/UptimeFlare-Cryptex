import { MonitorTarget, ResponseJsonCheck } from '../../types/config'
import { withTimeout, fetchTimeout } from './util'

export type JsonCheckResult = {
  failedMessages: string[]
  degradedMessages: string[]
}

function resolveJsonField(obj: any, path: string): any {
  const parts = path.split('.')
  let current = obj
  for (const part of parts) {
    if (current === null || current === undefined) return undefined
    current = current[part]
  }
  return current
}

function compareValues(
  operator: ResponseJsonCheck['operator'],
  actual: number | string | boolean,
  threshold: number | string | boolean
): boolean {
  switch (operator) {
    case 'eq':
      return actual === threshold
    case 'neq':
      return actual !== threshold
    case 'gt':
      return (actual as number) > (threshold as number)
    case 'lt':
      return (actual as number) < (threshold as number)
    case 'gte':
      return (actual as number) >= (threshold as number)
    case 'lte':
      return (actual as number) <= (threshold as number)
    default:
      return false
  }
}

function evaluateJsonChecks(body: string, checks: ResponseJsonCheck[]): JsonCheckResult {
  const result: JsonCheckResult = { failedMessages: [], degradedMessages: [] }

  let parsed: any
  try {
    parsed = JSON.parse(body)
  } catch {
    result.failedMessages.push('JSON check failed: response body is not valid JSON')
    return result
  }

  for (const check of checks) {
    const rawValue = resolveJsonField(parsed, check.field)

    // Handle null/not_null operators
    if (check.operator === 'null') {
      const isNull = rawValue === null || rawValue === undefined
      if (check.failed !== undefined && !isNull) {
        result.failedMessages.push(`JSON check failed: ${check.field} is not null`)
      } else if (check.degraded !== undefined && !isNull) {
        result.degradedMessages.push(`JSON check degraded: ${check.field} is not null`)
      }
      continue
    }
    if (check.operator === 'not_null') {
      const isNull = rawValue === null || rawValue === undefined
      if (check.failed !== undefined && isNull) {
        result.failedMessages.push(`JSON check failed: ${check.field} is null`)
      } else if (check.degraded !== undefined && isNull) {
        result.degradedMessages.push(`JSON check degraded: ${check.field} is null`)
      }
      continue
    }

    // Skip if field value is null/undefined (non null/not_null operators)
    if (rawValue === null || rawValue === undefined) {
      continue
    }

    let actualValue: number | string | boolean

    if (check.type === 'date') {
      // Parse the field value as a date, calculate age in minutes
      const parsedDate = new Date(rawValue)
      if (isNaN(parsedDate.getTime())) {
        result.failedMessages.push(
          `JSON check failed: ${check.field} ("${rawValue}") is not a valid date`
        )
        continue
      }
      actualValue = (Date.now() - parsedDate.getTime()) / 60000 // age in minutes
    } else if (check.type === 'number') {
      actualValue = Number(rawValue)
    } else if (check.type === 'bool') {
      actualValue = Boolean(rawValue)
    } else {
      actualValue = String(rawValue)
    }

    // Check failed threshold first (higher priority)
    if (check.failed !== undefined && compareValues(check.operator, actualValue, check.failed)) {
      const displayValue = check.type === 'date' ? `${Math.round(actualValue as number)}min` : actualValue
      result.failedMessages.push(
        `JSON check failed: ${check.field} (${displayValue}) ${check.operator} ${check.failed}`
      )
    }

    // Check degraded threshold
    if (check.degraded !== undefined && compareValues(check.operator, actualValue, check.degraded)) {
      const displayValue = check.type === 'date' ? `${Math.round(actualValue as number)}min` : actualValue
      result.degradedMessages.push(
        `JSON check degraded: ${check.field} (${displayValue}) ${check.operator} ${check.degraded}`
      )
    }
  }

  return result
}

type HttpCheckResult = {
  error: string | null
  jsonCheckResult?: JsonCheckResult
}

async function httpResponseBasicCheck(
  monitor: MonitorTarget,
  code: number,
  bodyReader: () => Promise<string>
): Promise<HttpCheckResult> {
  if (monitor.expectedCodes) {
    if (!monitor.expectedCodes.includes(code)) {
      return { error: `Expected codes: ${JSON.stringify(monitor.expectedCodes)}, Got: ${code}` }
    }
  } else {
    if (code < 200 || code > 299) {
      return { error: `Expected codes: 2xx, Got: ${code}` }
    }
  }

  const needsBody =
    monitor.responseKeyword ||
    monitor.responseForbiddenKeyword ||
    (monitor.responseJsonChecks && monitor.responseJsonChecks.length > 0)

  if (needsBody) {
    const responseBody = await bodyReader()

    // MUST contain responseKeyword
    if (monitor.responseKeyword && !responseBody.includes(monitor.responseKeyword)) {
      console.log(
        `${monitor.name} expected keyword ${
          monitor.responseKeyword
        }, not found in response (truncated to 100 chars): ${responseBody.slice(0, 100)}`
      )
      return { error: "HTTP response doesn't contain the configured keyword" }
    }

    // MUST NOT contain responseForbiddenKeyword
    if (
      monitor.responseForbiddenKeyword &&
      responseBody.includes(monitor.responseForbiddenKeyword)
    ) {
      console.log(
        `${monitor.name} forbidden keyword ${
          monitor.responseForbiddenKeyword
        }, found in response (truncated to 100 chars): ${responseBody.slice(0, 100)}`
      )
      return { error: 'HTTP response contains the configured forbidden keyword' }
    }

    // Evaluate JSON checks
    if (monitor.responseJsonChecks && monitor.responseJsonChecks.length > 0) {
      const jsonCheckResult = evaluateJsonChecks(responseBody, monitor.responseJsonChecks)

      // Failed takes precedence — if any check crosses failed threshold, return error
      if (jsonCheckResult.failedMessages.length > 0) {
        return { error: jsonCheckResult.failedMessages.join('; '), jsonCheckResult }
      }

      // Return degraded info even when no failure (monitor stays up)
      if (jsonCheckResult.degradedMessages.length > 0) {
        return { error: null, jsonCheckResult }
      }
    }
  }

  return { error: null }
}

export type MonitorStatus = {
  ping: number
  up: boolean
  err: string
  jsonCheckResult?: JsonCheckResult
}

export async function getStatusWithGlobalPing(
  monitor: MonitorTarget
): Promise<{ location: string; status: MonitorStatus }> {
  // TODO: should throw when there's error with globalping API
  try {
    if (monitor.checkProxy === undefined) {
      throw "empty check proxy for globalping, shouldn't call this method"
    }

    const gpUrl = new URL(monitor.checkProxy)
    if (gpUrl.protocol !== 'globalping:') {
      throw 'incorrect check proxy protocol for globalping, got: ' + gpUrl.protocol
    }

    const token = gpUrl.hostname
    let globalPingRequest = {}

    if (monitor.method === 'TCP_PING') {
      const targetUrl = new URL('https://' + monitor.target) // dummy https:// to parse hostname & port
      globalPingRequest = {
        type: 'ping',
        target: targetUrl.hostname,
        locations:
          gpUrl.searchParams.get('magic') !== null
            ? [
                {
                  magic: gpUrl.searchParams.get('magic'),
                },
              ]
            : undefined,
        measurementOptions: {
          port: targetUrl.port,
          packets: 1,
          protocol: 'tcp', // TODO: icmp?
          ipVersion: Number(gpUrl.searchParams.get('ipVersion') || 4),
        },
      }
    } else {
      const targetUrl = new URL(monitor.target)
      if (monitor.body !== undefined) {
        throw 'custom body not supported'
      }
      if (monitor.method && !['GET', 'HEAD', 'OPTIONS'].includes(monitor.method.toUpperCase())) {
        throw 'only GET, HEAD, OPTIONS methods are supported'
      }
      globalPingRequest = {
        type: 'http',
        target: targetUrl.hostname,
        locations:
          gpUrl.searchParams.get('magic') !== null
            ? [
                {
                  magic: gpUrl.searchParams.get('magic'),
                },
              ]
            : undefined,
        measurementOptions: {
          request: {
            method: monitor.method,
            path: targetUrl.pathname,
            query: targetUrl.search === '' ? undefined : targetUrl.search,
            headers: Object.fromEntries(
              Object.entries(monitor.headers ?? {}).map(([key, value]) => [key, String(value)])
            ), // TODO: host header?
          },
          port:
            targetUrl.port === ''
              ? targetUrl.protocol === 'http:'
                ? 80
                : 443
              : Number(targetUrl.port),
          protocol: targetUrl.protocol.replace(':', ''),
          ipVersion: Number(gpUrl.searchParams.get('ipVersion') || 4),
        },
      }
    }

    const startTime = Date.now()
    console.log(`Requesting the Global Ping API, payload: ${JSON.stringify(globalPingRequest)}`)
    const measurement = await fetchTimeout('https://api.globalping.io/v1/measurements', 5000, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer ' + token,
      },
      body: JSON.stringify(globalPingRequest),
    })
    const measurementResponse = (await measurement.json()) as any

    if (measurement.status !== 202) {
      throw measurementResponse.error.message
    }

    const measurementId = measurementResponse.id
    console.log(
      `Measurement created successfully, id: ${measurementId}, time elapsed: ${
        Date.now() - startTime
      }ms`
    )

    const pollStart = Date.now()
    let measurementResult: any
    while (true) {
      if (Date.now() - pollStart > (monitor.timeout ?? 10000) + 2000) {
        // 2s extra buffer
        throw 'api polling timeout'
      }

      measurementResult = (await (
        await fetchTimeout(`https://api.globalping.io/v1/measurements/${measurementId}`, 5000)
      ).json()) as any
      if (measurementResult.status !== 'in-progress') {
        break
      }

      await new Promise((resolve) => setTimeout(resolve, 1000))
    }

    console.log(
      `Measurement ${measurementId} finished with response: ${JSON.stringify(
        measurementResult
      )}, time elapsed: ${Date.now() - pollStart}ms`
    )

    if (
      measurementResult.status !== 'finished' ||
      measurementResult.results[0].result.status !== 'finished'
    ) {
      console.log(
        `measurement failed with status: ${measurementResult.status}, result status: ${measurementResult.results[0].result.status}`
      )
      // Truncate raw output to avoid huge error messages
      throw `status [${measurementResult.status}|${
        measurementResult.results[0].result.status
      }]: ${measurementResult.results?.[0].result?.rawOutput?.slice(0, 64)}`
    }

    const country = measurementResult.results[0].probe.country
    const city = measurementResult.results[0].probe.city

    if (monitor.method === 'TCP_PING') {
      const time = Math.round(measurementResult.results[0].result.stats.avg)
      return {
        location: country + '/' + city,
        status: {
          ping: time,
          up: true,
          err: '',
        },
      }
    } else {
      const time = measurementResult.results[0].result.timings.total
      const code = measurementResult.results[0].result.statusCode
      const body = measurementResult.results[0].result.rawBody

      let checkResult = await httpResponseBasicCheck(monitor, code, () => body)
      if (checkResult.error !== null) {
        console.log(`${monitor.name} didn't pass response check: ${checkResult.error}`)
      }

      if (
        monitor.target.toLowerCase().startsWith('https') &&
        !measurementResult.results[0].result.tls.authorized
      ) {
        console.log(
          `${monitor.name} TLS certificate not trusted: ${measurementResult.results[0].result.tls.error}`
        )
        checkResult = { error: 'TLS certificate not trusted: ' + measurementResult.results[0].result.tls.error }
      }

      return {
        location: country + '/' + city,
        status: {
          ping: time,
          up: checkResult.error === null,
          err: checkResult.error ?? '',
          jsonCheckResult: checkResult.jsonCheckResult,
        },
      }
    }
  } catch (e: any) {
    console.log(`Globalping ${monitor.name} errored with ${e}`)
    return {
      location: 'ERROR',
      status: {
        ping: e.toString().toLowerCase().includes('timeout') ? monitor.timeout ?? 10000 : 0,
        up: false,
        err: 'Globalping error: ' + e.toString(),
      },
    }
  }
}

export async function getStatus(
  monitor: MonitorTarget
): Promise<MonitorStatus> {
  let status: MonitorStatus = {
    ping: 0,
    up: false,
    err: 'Unknown',
  }

  const startTime = Date.now()

  if (monitor.method === 'TCP_PING') {
    // TCP port endpoint monitor
    try {
      const connect = await import(/* webpackIgnore: true */ 'cloudflare:sockets').then(
        (sockets) => sockets.connect
      )
      // This is not a real https connection, but we need to add a dummy `https://` to parse the hostname & port
      const parsed = new URL('https://' + monitor.target)
      const socket = connect({ hostname: parsed.hostname, port: Number(parsed.port) })

      // Now we have an `opened` promise!
      await withTimeout(monitor.timeout || 10000, socket.opened)
      await socket.close()

      console.log(`${monitor.name} connected to ${monitor.target}`)

      status.ping = Date.now() - startTime
      status.up = true
      status.err = ''
    } catch (e: Error | any) {
      console.log(`${monitor.name} errored with ${e.name}: ${e.message}`)
      if (e.message.includes('timed out')) {
        status.ping = monitor.timeout || 10000
      }
      status.up = false
      status.err = e.name + ': ' + e.message
    }
  } else {
    // HTTP endpoint monitor
    try {
      let headers = new Headers(monitor.headers as any)
      if (!headers.has('user-agent')) {
        headers.set('user-agent', 'UptimeFlare/1.0 (+https://github.com/lyc8503/UptimeFlare)')
      }

      const response = await fetchTimeout(monitor.target, monitor.timeout || 10000, {
        method: monitor.method,
        headers: headers,
        body: monitor.body,
        cf: {
          cacheTtlByStatus: {
            '100-599': -1, // Don't cache any status code, from https://developers.cloudflare.com/workers/runtime-apis/request/#requestinitcfproperties
          },
        },
      })

      console.log(`${monitor.name} responded with ${response.status}`)
      status.ping = Date.now() - startTime

      const checkResult = await httpResponseBasicCheck(
        monitor,
        response.status,
        response.text.bind(response)
      )
      try {
        await response.body?.cancel()
      } catch (e) {} // Always try to cancel body, see issue #166

      if (checkResult.error !== null) {
        console.log(`${monitor.name} didn't pass response check: ${checkResult.error}`)
      }
      status.up = checkResult.error === null
      status.err = checkResult.error ?? ''
      status.jsonCheckResult = checkResult.jsonCheckResult
    } catch (e: any) {
      console.log(`${monitor.name} errored with ${e.name}: ${e.message}`)
      if (e.name === 'AbortError') {
        status.ping = monitor.timeout || 10000
        status.up = false
        status.err = `Timeout after ${status.ping}ms`
      } else {
        status.up = false
        status.err = e.name + ': ' + e.message
      }
    }
  }

  return status
}
