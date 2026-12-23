'use strict';

const {
  computeSubmissionFingerprint,
  buildWebhookEnvelope
} = require('./webhookRelay');

const DEFAULT_MAX_TRACKED = 1000;

/**
 * Optional NAT-friendly background status poller.
 * Active only when `tenantConfig.pollIntervalSeconds > 0`, `picpeakWebhookUrl`, and
 * `connectionId` are all configured (default `POLL_INTERVAL_SECONDS=0`).
 *
 * Diffs polled submission statuses against an in-memory bounded fingerprint map and
 * pushes signed `WebhookEventEnvelope`s to PicPeak via `webhookRelay`.
 *
 * @param {{
 *   tenantConfig: import('../tenants/types').TenantConfig,
 *   fetchStatuses: (tenantConfig: import('../tenants/types').TenantConfig) => Promise<Array<Object>>,
 *   webhookRelay: ReturnType<typeof import('./webhookRelay').createWebhookRelay>,
 *   maxTracked?: number,
 *   logger?: { info: Function, error: Function }
 * }} options
 */
function createStatusPoller({
  tenantConfig,
  fetchStatuses,
  webhookRelay,
  maxTracked = DEFAULT_MAX_TRACKED,
  logger = console
}) {
  const enabled =
    Number.isSafeInteger(tenantConfig.pollIntervalSeconds) &&
    tenantConfig.pollIntervalSeconds > 0 &&
    Boolean(tenantConfig.picpeakWebhookUrl) &&
    Boolean(tenantConfig.connectionId);

  /** @type {Map<string, string>} */
  const fingerprints = new Map();
  let timer = null;
  let inFlight = false;
  let stopped = false;

  function recordFingerprint(submissionId, fingerprint) {
    if (fingerprints.has(submissionId)) {
      fingerprints.delete(submissionId);
    }
    fingerprints.set(submissionId, fingerprint);
    while (fingerprints.size > maxTracked) {
      const oldestKey = fingerprints.keys().next().value;
      fingerprints.delete(oldestKey);
    }
  }

  async function pollOnce() {
    if (!enabled || stopped || inFlight) {
      return { skipped: true, pushed: 0, checked: 0 };
    }
    inFlight = true;
    let checked = 0;
    let pushed = 0;
    let failed = 0;

    try {
      const statuses = await fetchStatuses(tenantConfig);
      for (const statusResponse of statuses || []) {
        if (stopped) {
          break;
        }
        checked += 1;
        const submissionId = statusResponse?.submissionId;
        if (!submissionId) continue;

        const nextFingerprint = computeSubmissionFingerprint(statusResponse);
        const prevFingerprint = fingerprints.get(submissionId);
        if (prevFingerprint === nextFingerprint) {
          // Refresh LRU position without emitting a duplicate event.
          recordFingerprint(submissionId, nextFingerprint);
          continue;
        }

        const envelope = buildWebhookEnvelope({
          tenantConfig,
          submissionId,
          statusResponse
        });
        const delivery = await webhookRelay.deliverWebhookEvent({
          tenantConfig,
          envelope
        });
        if (delivery.ok) {
          recordFingerprint(submissionId, nextFingerprint);
          pushed += 1;
        } else {
          failed += 1;
          logger.error(
            `[picpeak-lab-connector] poller relay failed for ${submissionId}: ${delivery.error}`
          );
        }
      }
      return { skipped: false, checked, pushed, failed };
    } catch (err) {
      logger.error(`[picpeak-lab-connector] poller tick failed: ${err?.message || err}`);
      return { skipped: false, checked, pushed, failed: failed + 1, error: true };
    } finally {
      inFlight = false;
    }
  }

  function start() {
    if (!enabled || timer !== null) {
      return false;
    }
    stopped = false;
    const intervalMs = tenantConfig.pollIntervalSeconds * 1000;
    timer = setInterval(() => {
      pollOnce().catch(() => {});
    }, intervalMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    logger.info(
      `[picpeak-lab-connector] status poller started (interval=${tenantConfig.pollIntervalSeconds}s)`
    );
    return true;
  }

  function stop() {
    stopped = true;
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
      return true;
    }
    return false;
  }

  return {
    enabled,
    start,
    stop,
    pollOnce,
    get trackedCount() {
      return fingerprints.size;
    }
  };
}

module.exports = {
  DEFAULT_MAX_TRACKED,
  createStatusPoller
};
