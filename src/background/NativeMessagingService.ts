import { onMessage } from 'webext-bridge/background';

import { NATIVE_RECOVERY_ALARM, NATIVE_STATUS_KEY, type NativeConnectionSnapshot } from '@core/nativeMessaging';
import type { ExtensionConfig } from '@core/types';
import { logger } from '@core/utils/logger';
import { NativeMessagingClient } from './NativeMessagingClient';

function messagingEnabled(config: unknown): boolean {
  return typeof config === 'object' && config !== null
    && 'nativeMessagingEnabled' in config && config.nativeMessagingEnabled === true;
}

const FAIL_CLOSED_GRACE_MS = 30000;
const FAIL_CLOSED_SEND_TRIES = 10;
const FAIL_CLOSED_RETRY_MS = 1000;

/** Restores the native channel on every worker start and through a durable alarm. */
export class NativeMessagingService {
  private enabled = false;
  private revision = 0;
  private latestConfig: ExtensionConfig | null = null;
  private failClosedTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly client = new NativeMessagingClient()) {}

  /** Register synchronously so the event that wakes a cold worker is not lost. */
  start(): void {
    this.client.on('connection-state', () => {
      this.persist();
      this.evaluateFailClosed();
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'local' || !changes.config) return;
      ++this.revision;
      this.apply(messagingEnabled(changes.config.newValue));
    });
    chrome.runtime.onStartup.addListener(() => { void this.loadConfig(); });
    chrome.runtime.onInstalled.addListener(() => { void this.loadConfig(); });
    chrome.alarms.onAlarm.addListener((alarm) => {
      if (alarm.name === NATIVE_RECOVERY_ALARM) void this.loadConfig();
    });
    onMessage('native-monitor-status', ({ data }) => {
      if (typeof data === 'object' && data !== null && 'refresh' in data && data.refresh === true) {
        if (this.enabled) this.client.connect();
        this.client.send({ type: 'status-request' });
      }
      return this.getSnapshot();
    });
    void this.loadConfig();
  }

  /** Exposed to the manager through webext-bridge, never through another Port. */
  getSnapshot(): NativeConnectionSnapshot {
    return this.client.getSnapshot();
  }

  private async loadConfig(): Promise<void> {
    const revision = ++this.revision;
    try {
      const storage = await chrome.storage.local.get('config');
      if (revision !== this.revision) return;
      this.latestConfig = (storage.config as ExtensionConfig | undefined) ?? null;
      this.apply(messagingEnabled(storage.config));
      this.evaluateFailClosed();
    } catch (error) {
      logger.error('NativeMessagingService', 'Failed to read native connection configuration', error);
    }
  }

  private apply(enabled: boolean): void {
    this.enabled = enabled;
    if (enabled) this.client.connect();
    else this.client.disconnect();
    this.persist();
    void this.updateAlarm(enabled);
  }

  /**
   * 保护模式 + 通信开启,而原生守护不可用(连接失败或守护未运行)持续超过
   * 宽限期 → 发送 close-chrome,由 host 直接终止登记的浏览器进程树。
   * fail-closed:没有可用的守护,保护就不能只是"提醒"。
   */
  private protectionDeficit(): boolean {
    if (!this.enabled) return false;                       // 通信被用户主动关闭
    const config = this.latestConfig;
    if (!config?.debtEnabled) return false;                // 保护模式未开
    const snapshot = this.client.getSnapshot();
    if (snapshot.state === 'error') return true;           // 原生通道/守护不可达
    if (snapshot.monitor && snapshot.monitor.watchdogRunning === false) return true;
    return false;
  }

  private evaluateFailClosed(): void {
    if (this.protectionDeficit()) {
      if (!this.failClosedTimer) {
        this.failClosedTimer = setTimeout(() => {
          this.failClosedTimer = null;
          void this.enforceFailClosed();
        }, FAIL_CLOSED_GRACE_MS);
        logger.warn('NativeMessagingService', 'Guard unavailable while protection is on; close-chrome armed in 30s');
      }
    } else if (this.failClosedTimer) {
      clearTimeout(this.failClosedTimer);
      this.failClosedTimer = null;
    }
  }

  private async enforceFailClosed(): Promise<void> {
    logger.warn('NativeMessagingService', 'Guard still unavailable; sending close-chrome');
    for (let attempt = 0; attempt < FAIL_CLOSED_SEND_TRIES; attempt++) {
      if (this.client.getState() !== 'connected') this.client.connect();
      if (this.client.send({ type: 'close-chrome' })) {
        logger.warn('NativeMessagingService', 'close-chrome delivered to native host');
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, FAIL_CLOSED_RETRY_MS));
    }
    logger.error('NativeMessagingService', 'close-chrome could not be delivered');
  }

  private async updateAlarm(enabled: boolean): Promise<void> {
    try {
      if (enabled) {
        // Chrome 105 supports one-minute periodic alarms. Timers are only the
        // fast path while a worker is still running after a native disconnect.
        await chrome.alarms.create(NATIVE_RECOVERY_ALARM, { periodInMinutes: 1 });
        if (!this.enabled) await chrome.alarms.clear(NATIVE_RECOVERY_ALARM);
      } else {
        await chrome.alarms.clear(NATIVE_RECOVERY_ALARM);
      }
    } catch (error) {
      logger.error('NativeMessagingService', 'Failed to update native recovery alarm', error);
    }
  }

  private persist(): void {
    void Promise.resolve(chrome.storage.local.set({ [NATIVE_STATUS_KEY]: this.client.getSnapshot() }))
      .catch((error: unknown) => logger.error('NativeMessagingService', 'Failed to save native monitor status', error));
  }
}
