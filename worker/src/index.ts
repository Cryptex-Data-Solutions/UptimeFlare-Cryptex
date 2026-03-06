import { DurableObject } from 'cloudflare:workers'
import { MonitorTarget } from '../../types/config'
import { workerConfig } from '../../uptime.config'
import { getStatus, getStatusWithGlobalPing, MonitorStatus } from './monitor'
import { formatAndNotify, formatAndNotifyDegraded, formatAndNotifyLatency, getMonitorGroup, getWorkerLocation } from './util'
import { CompactedMonitorStateWrapper, getFromStore, setToStore } from './store'

export interface Env {
  UPTIMEFLARE_STATE: KVNamespace
  REMOTE_CHECKER_DO: DurableObjectNamespace<RemoteChecker>
  UPTIMEFLARE_D1: D1Database
}

const Worker = {
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const workerLocation = (await getWorkerLocation()) || 'ERROR'
    console.log(`Running scheduled event on ${workerLocation}...`)

    // Create a wrapped MonitorState from stored compacted state
    const state = new CompactedMonitorStateWrapper(await getFromStore(env, 'state'))
    state.data.overallDown = 0
    state.data.overallUp = 0

    let statusChanged = false
    const currentTimeSecond = Math.round(Date.now() / 1000)

    // Check each monitor
    // TODO: concurrent status check
    for (const monitor of workerConfig.monitors) {
      console.log(`[${workerLocation}] Checking ${monitor.name}...`)

      let monitorStatusChanged = false
      let checkLocation = workerLocation
      let status: MonitorStatus | undefined

      if (monitor.checkProxy) {
        // Initiate a check using proxy (Geo-specific monitoring)
        try {
          console.log('Calling check proxy: ' + monitor.checkProxy)
          let resp
          if (monitor.checkProxy.startsWith('worker://')) {
            const doLoc = monitor.checkProxy.replace('worker://', '')
            const doId = env.REMOTE_CHECKER_DO.idFromName(doLoc)
            const doStub = env.REMOTE_CHECKER_DO.get(doId, {
              locationHint: doLoc as DurableObjectLocationHint,
            })
            resp = await doStub.getLocationAndStatus(monitor)
            try {
              // Kill the DO instance after use, to avoid extra resource usage
              await doStub.kill()
            } catch (err) {
              // An error here is expected, ignore it
            }
          } else if (monitor.checkProxy.startsWith('globalping://')) {
            resp = await getStatusWithGlobalPing(monitor)
          } else {
            resp = await (
              await fetch(monitor.checkProxy, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(monitor),
              })
            ).json<{ location: string; status: { ping: number; up: boolean; err: string } }>()
          }
          checkLocation = resp.location
          status = resp.status
        } catch (err) {
          console.log('Error calling proxy: ' + err)
          if (monitor.checkProxyFallback) {
            console.log('Falling back to local check...')
            status = await getStatus(monitor)
          } else {
            // TODO: more consistent error handling (throw or return?)
            status = { ping: 0, up: false, err: 'Unknown check proxy error' }
          }
        }
      } else {
        // Initiate a check from the current location
        status = await getStatus(monitor)
      }

      const currentTimeSecond = Math.round(Date.now() / 1000)

      // Update counters
      status.up ? state.data.overallUp++ : state.data.overallDown++

      // Update incidents
      // Create a dummy incident to store the start time of the monitoring and simplify logic
      if (state.incidentLen(monitor.id) === 0) {
        state.appendIncident(monitor.id, {
          start: [currentTimeSecond],
          end: currentTimeSecond,
          error: ['dummy'],
        })
      }

      // Then lastIncident here must not be null
      let lastIncident = state.getIncident(monitor.id, state.incidentLen(monitor.id) - 1)

      if (status.up) {
        // Current status is up
        // close existing incident if any
        if (lastIncident.end === null) {
          lastIncident.end = currentTimeSecond
          // write back the modified last incident
          state.setIncident(monitor.id, state.incidentLen(monitor.id) - 1, lastIncident)

          monitorStatusChanged = true
          try {
            if (
              // grace period not set OR ...
              workerConfig.notification?.gracePeriod === undefined ||
              // only when we have sent a notification for DOWN status, we will send a notification for UP status (within 30 seconds of possible drift)
              currentTimeSecond - lastIncident.start[0] >=
                (workerConfig.notification.gracePeriod + 1) * 60 - 30
            ) {
              await formatAndNotify(monitor, true, lastIncident.start[0], currentTimeSecond, 'OK')
            } else {
              console.log(
                `grace period (${workerConfig.notification?.gracePeriod}m) not met, skipping webhook UP notification for ${monitor.name}`
              )
            }

            console.log('Calling config onStatusChange callback...')
            await workerConfig.callbacks?.onStatusChange?.(
              env,
              monitor,
              true,
              lastIncident.start[0],
              currentTimeSecond,
              'OK',
              status.ping,
              checkLocation,
              getMonitorGroup(monitor.id)
            )
          } catch (e) {
            console.log('Error calling callback: ')
            console.log(e)
          }
        }
      } else {
        // Current status is down
        // Clear slow state if service goes down (slow is only relevant when service is up)
        if (state.data.slowMonitors?.[monitor.id]) {
          delete state.data.slowMonitors[monitor.id]
        }

        // Clear degraded state if service goes down (degraded is only relevant when service is up)
        if (state.data.degradedMonitors?.[monitor.id]) {
          delete state.data.degradedMonitors[monitor.id]
        }

        // open new incident if not already open
        if (lastIncident.end !== null) {
          state.appendIncident(monitor.id, {
            start: [currentTimeSecond],
            end: null,
            error: [status.err],
          })
          monitorStatusChanged = true
        } else if (lastIncident.end === null && lastIncident.error.slice(-1)[0] !== status.err) {
          // append if the error message changes
          lastIncident.start.push(currentTimeSecond)
          lastIncident.error.push(status.err)

          // write back the modified last incident
          state.setIncident(monitor.id, state.incidentLen(monitor.id) - 1, lastIncident)
          monitorStatusChanged = true
        }

        const currentIncident = state.getIncident(monitor.id, state.incidentLen(monitor.id) - 1)
        try {
          if (
            // monitor status changed AND...
            (monitorStatusChanged &&
              // grace period not set OR ...
              (workerConfig.notification?.gracePeriod === undefined ||
                // have sent a notification for DOWN status
                currentTimeSecond - currentIncident.start[0] >=
                  (workerConfig.notification.gracePeriod + 1) * 60 - 30)) ||
            // grace period is set AND...
            (workerConfig.notification?.gracePeriod !== undefined &&
              // grace period is met
              currentTimeSecond - currentIncident.start[0] >=
                workerConfig.notification.gracePeriod * 60 - 30 &&
              currentTimeSecond - currentIncident.start[0] <
                workerConfig.notification.gracePeriod * 60 + 30)
          ) {
            if (
              currentIncident.start[0] !== currentTimeSecond &&
              workerConfig.notification?.skipErrorChangeNotification
            ) {
              console.log(
                'Skipping notification for following error reason change due to user config'
              )
            } else {
              await formatAndNotify(
                monitor,
                false,
                currentIncident.start[0],
                currentTimeSecond,
                status.err
              )
            }
          } else {
            console.log(
              `Grace period (${workerConfig.notification
                ?.gracePeriod}m) not met or no change (currently down for ${
                currentTimeSecond - currentIncident.start[0]
              }s, changed ${monitorStatusChanged}), skipping webhook DOWN notification for ${
                monitor.name
              }`
            )
          }

          if (monitorStatusChanged) {
            console.log('Calling config onStatusChange callback...')
            await workerConfig.callbacks?.onStatusChange?.(
              env,
              monitor,
              false,
              currentIncident.start[0],
              currentTimeSecond,
              status.err,
              status.ping,
              checkLocation,
              getMonitorGroup(monitor.id)
            )
          }
        } catch (e) {
          console.log('Error calling callback: ')
          console.log(e)
        }

        try {
          console.log('Calling config onIncident callback...')
          await workerConfig.callbacks?.onIncident?.(
            env,
            monitor,
            currentIncident.start[0],
            currentTimeSecond,
            status.err,
            status.ping,
            checkLocation,
            getMonitorGroup(monitor.id)
          )
        } catch (e) {
          console.log('Error calling callback: ')
          console.log(e)
        }
      }

      // Check latency threshold (only when service is up)
      if (status.up && monitor.latencyThreshold !== undefined) {
        // Initialize slowMonitors if not present
        if (!state.data.slowMonitors) {
          state.data.slowMonitors = {}
        }

        const wasSlowAt = state.data.slowMonitors[monitor.id]
        const isSlow = status.ping > monitor.latencyThreshold
        const gracePeriod = workerConfig.notification?.gracePeriod

        if (isSlow && !wasSlowAt) {
          // Transition from fast to slow - record timestamp
          state.data.slowMonitors[monitor.id] = currentTimeSecond
          statusChanged = true

          console.log(
            `[${monitor.name}] Latency ${status.ping}ms exceeds threshold ${monitor.latencyThreshold}ms`
          )

          try {
            if (gracePeriod === undefined) {
              // No grace period, send immediately
              console.log(`No grace period set, sending slow notification for ${monitor.name}`)
              await formatAndNotifyLatency(
                monitor,
                true,
                status.ping,
                monitor.latencyThreshold,
                currentTimeSecond,
                currentTimeSecond
              )

              console.log('Calling config onLatencyThreshold callback...')
              await workerConfig.callbacks?.onLatencyThreshold?.(
                env,
                monitor,
                true,
                status.ping,
                monitor.latencyThreshold,
                currentTimeSecond,
                currentTimeSecond,
                checkLocation,
                getMonitorGroup(monitor.id)
              )
            } else {
              console.log(
                `Grace period (${gracePeriod}m) not yet met, skipping slow notification for ${monitor.name}`
              )
            }
          } catch (e) {
            console.log('Error calling latency threshold callback: ')
            console.log(e)
          }
        } else if (isSlow && wasSlowAt) {
          // Still slow - check if grace period just met (within 60s window)
          if (
            gracePeriod !== undefined &&
            currentTimeSecond - wasSlowAt >= gracePeriod * 60 - 30 &&
            currentTimeSecond - wasSlowAt < gracePeriod * 60 + 30
          ) {
            console.log(
              `[${monitor.name}] Grace period (${gracePeriod}m) met, sending slow notification`
            )

            try {
              await formatAndNotifyLatency(
                monitor,
                true,
                status.ping,
                monitor.latencyThreshold,
                wasSlowAt,
                currentTimeSecond
              )

              console.log('Calling config onLatencyThreshold callback...')
              await workerConfig.callbacks?.onLatencyThreshold?.(
                env,
                monitor,
                true,
                status.ping,
                monitor.latencyThreshold,
                wasSlowAt,
                currentTimeSecond,
                checkLocation,
                getMonitorGroup(monitor.id)
              )
            } catch (e) {
              console.log('Error calling latency threshold callback: ')
              console.log(e)
            }
          }
        } else if (!isSlow && wasSlowAt) {
          // Transition from slow to fast
          delete state.data.slowMonitors[monitor.id]
          statusChanged = true

          console.log(
            `[${monitor.name}] Latency ${status.ping}ms is back below threshold ${monitor.latencyThreshold}ms`
          )

          try {
            if (
              // grace period not set OR ...
              gracePeriod === undefined ||
              // only send fast notification if we would have sent a slow notification (within 30s drift)
              currentTimeSecond - wasSlowAt >= (gracePeriod + 1) * 60 - 30
            ) {
              console.log(`Sending fast notification for ${monitor.name}`)
              await formatAndNotifyLatency(
                monitor,
                false,
                status.ping,
                monitor.latencyThreshold,
                wasSlowAt,
                currentTimeSecond
              )

              console.log('Calling config onLatencyThreshold callback...')
              await workerConfig.callbacks?.onLatencyThreshold?.(
                env,
                monitor,
                false,
                status.ping,
                monitor.latencyThreshold,
                wasSlowAt,
                currentTimeSecond,
                checkLocation,
                getMonitorGroup(monitor.id)
              )
            } else {
              console.log(
                `Grace period (${gracePeriod}m) not met (was slow for ${currentTimeSecond - wasSlowAt}s), skipping fast notification for ${monitor.name}`
              )
            }
          } catch (e) {
            console.log('Error calling latency threshold callback: ')
            console.log(e)
          }
        }
      }

      // Check JSON degraded state (only when service is up and has JSON checks)
      if (status.up && monitor.responseJsonChecks && monitor.responseJsonChecks.length > 0) {
        // Initialize degradedMonitors if not present
        if (!state.data.degradedMonitors) {
          state.data.degradedMonitors = {}
        }

        const wasDegradedAt = state.data.degradedMonitors[monitor.id]
        const isDegraded =
          status.jsonCheckResult !== undefined &&
          status.jsonCheckResult.degradedMessages.length > 0
        const gracePeriod = workerConfig.notification?.gracePeriod

        if (isDegraded && !wasDegradedAt) {
          // Transition from normal to degraded - record timestamp
          state.data.degradedMonitors[monitor.id] = currentTimeSecond
          statusChanged = true

          console.log(
            `[${monitor.name}] JSON check degraded: ${status.jsonCheckResult!.degradedMessages.join('; ')}`
          )

          try {
            if (gracePeriod === undefined) {
              console.log(`No grace period set, sending degraded notification for ${monitor.name}`)
              await formatAndNotifyDegraded(
                monitor,
                true,
                status.jsonCheckResult!.degradedMessages,
                currentTimeSecond,
                currentTimeSecond
              )

              console.log('Calling config onJsonCheckDegraded callback...')
              await workerConfig.callbacks?.onJsonCheckDegraded?.(
                env,
                monitor,
                true,
                status.jsonCheckResult!.degradedMessages,
                currentTimeSecond,
                currentTimeSecond,
                checkLocation,
                getMonitorGroup(monitor.id)
              )
            } else {
              console.log(
                `Grace period (${gracePeriod}m) not yet met, skipping degraded notification for ${monitor.name}`
              )
            }
          } catch (e) {
            console.log('Error calling JSON check degraded callback: ')
            console.log(e)
          }
        } else if (isDegraded && wasDegradedAt) {
          // Still degraded - check if grace period just met (within 60s window)
          if (
            gracePeriod !== undefined &&
            currentTimeSecond - wasDegradedAt >= gracePeriod * 60 - 30 &&
            currentTimeSecond - wasDegradedAt < gracePeriod * 60 + 30
          ) {
            console.log(
              `[${monitor.name}] Grace period (${gracePeriod}m) met, sending degraded notification`
            )

            try {
              await formatAndNotifyDegraded(
                monitor,
                true,
                status.jsonCheckResult!.degradedMessages,
                wasDegradedAt,
                currentTimeSecond
              )

              console.log('Calling config onJsonCheckDegraded callback...')
              await workerConfig.callbacks?.onJsonCheckDegraded?.(
                env,
                monitor,
                true,
                status.jsonCheckResult!.degradedMessages,
                wasDegradedAt,
                currentTimeSecond,
                checkLocation,
                getMonitorGroup(monitor.id)
              )
            } catch (e) {
              console.log('Error calling JSON check degraded callback: ')
              console.log(e)
            }
          }
        } else if (!isDegraded && wasDegradedAt) {
          // Transition from degraded to normal
          delete state.data.degradedMonitors[monitor.id]
          statusChanged = true

          console.log(`[${monitor.name}] JSON check degraded state recovered`)

          try {
            if (
              gracePeriod === undefined ||
              currentTimeSecond - wasDegradedAt >= (gracePeriod + 1) * 60 - 30
            ) {
              console.log(`Sending degraded recovery notification for ${monitor.name}`)
              await formatAndNotifyDegraded(
                monitor,
                false,
                [],
                wasDegradedAt,
                currentTimeSecond
              )

              console.log('Calling config onJsonCheckDegraded callback...')
              await workerConfig.callbacks?.onJsonCheckDegraded?.(
                env,
                monitor,
                false,
                [],
                wasDegradedAt,
                currentTimeSecond,
                checkLocation,
                getMonitorGroup(monitor.id)
              )
            } else {
              console.log(
                `Grace period (${gracePeriod}m) not met (was degraded for ${currentTimeSecond - wasDegradedAt}s), skipping recovery notification for ${monitor.name}`
              )
            }
          } catch (e) {
            console.log('Error calling JSON check degraded callback: ')
            console.log(e)
          }
        }
      }

      // append to latency data
      state.appendLatency(monitor.id, {
        loc: checkLocation,
        ping: status.ping,
        time: currentTimeSecond,
      })

      // discard old data
      while (state.getFirstLatency(monitor.id).time < currentTimeSecond - 12 * 60 * 60) {
        state.unshiftLatency(monitor.id)
      }

      // discard old incidents
      while (
        state.incidentLen(monitor.id) > 0 &&
        state.getIncident(monitor.id, 0).end &&
        state.getIncident(monitor.id, 0).end! < currentTimeSecond - 90 * 24 * 60 * 60
      ) {
        state.shiftIncident(monitor.id)
      }

      if (
        state.incidentLen(monitor.id) === 0 ||
        (state.getIncident(monitor.id, 0).start[0] > currentTimeSecond - 90 * 24 * 60 * 60 &&
          state.getIncident(monitor.id, 0).error[0] != 'dummy')
      ) {
        // put the dummy incident back
        state.unshiftIncident(monitor.id, {
          start: [currentTimeSecond - 90 * 24 * 60 * 60],
          end: currentTimeSecond - 90 * 24 * 60 * 60,
          error: ['dummy'],
        })
      }

      statusChanged ||= monitorStatusChanged
    }

    console.log(
      `statusChanged: ${statusChanged}, lastUpdate: ${state.data.lastUpdate}, currentTime: ${currentTimeSecond}`
    )
    // Update state
    // Allow for a cooldown period before writing to storage
    if (
      statusChanged ||
      currentTimeSecond - state.data.lastUpdate >=
        (workerConfig.kvWriteCooldownMinutes ?? 3) * 60 - 10 // Allow for 10 seconds of clock drift
    ) {
      console.log('Updating state...')
      state.data.lastUpdate = currentTimeSecond
      await setToStore(env, 'state', state.getCompactedStateStr())
    } else {
      console.log('Skipping state update due to cooldown period.')
    }
  },
}

export default Worker

export class RemoteChecker extends DurableObject {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
  }

  async getLocationAndStatus(
    monitor: MonitorTarget
  ): Promise<{ location: string; status: { ping: number; up: boolean; err: string } }> {
    const colo = (await getWorkerLocation()) as string
    console.log(`Running remote checker (DurableObject) at ${colo}...`)
    const status = await getStatus(monitor)
    return {
      location: colo,
      status: status,
    }
  }

  async kill() {
    // Throwing an error in `blockConcurrencyWhile` will terminate the Durable Object instance
    // https://developers.cloudflare.com/durable-objects/api/state/#blockconcurrencywhile
    this.ctx.blockConcurrencyWhile(async () => {
      throw 'killed'
    })
  }
}
