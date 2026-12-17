import { logger } from '@core/utils/logger';

const SPEED_STORAGE_KEY = 'videoSpeedMemory';

export class SpeedController {
  private videoElement: HTMLVideoElement | null = null;
  private speedObserver: MutationObserver | null = null;
  private loadedDataHandler: (() => void) | null = null;
  private rateClickHandler: ((e: Event) => void) | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private enabled = false;
  private speedMemoryEnabled = false;
  private minSpeed = 0.0625;
  private maxSpeed = 16;

  enableExtendedSpeed(minSpeed: number, maxSpeed: number): void {
    this.minSpeed = minSpeed;
    this.maxSpeed = maxSpeed;
    this.enabled = true;
    this.setupVideoElement();
    logger.debug('SpeedController', 'Extended speed enabled:', { minSpeed, maxSpeed });
  }

  enableSpeedMemory(): void {
    this.speedMemoryEnabled = true;
    this.setupVideoElement();
    logger.debug('SpeedController', 'Speed memory enabled');
  }

  disable(): void {
    this.enabled = false;
    this.speedMemoryEnabled = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.rateClickHandler) {
      document.removeEventListener('click', this.rateClickHandler, true);
      this.rateClickHandler = null;
    }
    this.cleanup();
    logger.debug('SpeedController', 'Disabled');
  }

  private setupVideoElement(): void {
    const video = document.querySelector('video');
    if (!video) {
      // 播放器晚于内容脚本挂载(整页路由场景):轮询等待,否则倍速功能静默失效
      if (!this.retryTimer && (this.enabled || this.speedMemoryEnabled)) {
        let tries = 0;
        const tick = (): void => {
          if (document.querySelector('video')) {
            this.retryTimer = null;
            this.setupVideoElement();
            return;
          }
          if (++tries < 30 && (this.enabled || this.speedMemoryEnabled)) {
            this.retryTimer = setTimeout(tick, 1000);
          } else {
            this.retryTimer = null;
          }
        };
        this.retryTimer = setTimeout(tick, 1000);
      }
      return;
    }

    if (video !== this.videoElement) {
      // Switching videos (SPA navigation) must release resources attached to the
      // previous element, otherwise observers and property patches pile up.
      this.releaseVideoElement();
      this.videoElement = video;

      if (this.enabled) {
        this.injectExtendedSpeedOptions();
      }

      this.loadedDataHandler = () => {
        if (this.speedMemoryEnabled) {
          this.restoreSpeed();
        }
      };
      video.addEventListener('loadeddata', this.loadedDataHandler);
    }

    if (this.speedMemoryEnabled) {
      this.attachRateMenuListener();
      this.restoreSpeed();
    }
  }

  /**
   * Persist rates the user picked in Bilibili's own menu. The old instance-level
   * playbackRate patch saved every programmatic set too, so the player's own
   * reset-to-1.0 on load clobbered the remembered speed before a restore ran.
   */
  private attachRateMenuListener(): void {
    if (this.rateClickHandler) return;
    this.rateClickHandler = (e: Event) => {
      const item = (e.target as HTMLElement).closest?.('.bpx-player-ctrl-playbackrate-menu-item');
      if (!item || !this.speedMemoryEnabled) return;
      const rate = parseFloat((item as HTMLElement).dataset.value || '');
      if (!isNaN(rate)) void this.saveSpeed(rate);
    };
    document.addEventListener('click', this.rateClickHandler, true);
  }

  private injectExtendedSpeedOptions(): void {
    if (!this.videoElement) return;

    const player = this.videoElement.closest('.bpx-player-container, .bilibili-player');
    if (!player) return;

    this.speedObserver?.disconnect();
    this.speedObserver = new MutationObserver(() => {
      // 注入成功即断开:播放器子树在播放期间持续变动,常驻 observer 空转
      if (this.addCustomSpeedOptions() && this.speedObserver) {
        this.speedObserver.disconnect();
        this.speedObserver = null;
      }
    });

    this.speedObserver.observe(player, {
      childList: true,
      subtree: true,
    });

    setTimeout(() => {
      if (this.addCustomSpeedOptions() && this.speedObserver) {
        this.speedObserver.disconnect();
        this.speedObserver = null;
      }
    }, 1000);
  }

  /** @returns true 当菜单存在(已注入或此前注入过) */
  private addCustomSpeedOptions(): boolean {
    const speedMenu = document.querySelector('.bpx-player-ctrl-playbackrate, .bilibili-player-video-btn-speed');
    if (!speedMenu) return false;

    const existingCustom = speedMenu.querySelector('.bfm-custom-speed');
    if (existingCustom) return true;

    const container = document.createElement('div');
    container.className = 'bfm-custom-speed';
    container.style.cssText = 'padding: 4px 8px; border-top: 1px solid rgba(255,255,255,0.1); margin-top: 4px;';

    const label = document.createElement('span');
    label.textContent = '自定义倍速: ';
    label.style.cssText = 'font-size: 12px; color: #aaa;';
    container.appendChild(label);

    const input = document.createElement('input');
    input.type = 'number';
    input.min = String(this.minSpeed);
    input.max = String(this.maxSpeed);
    input.step = '0.25';
    input.value = String(this.videoElement?.playbackRate || 1);
    input.style.cssText = 'width: 60px; padding: 2px 4px; background: #333; color: white; border: 1px solid #555; border-radius: 4px;';
    input.addEventListener('change', (e) => {
      const target = e.target as HTMLInputElement;
      const rate = parseFloat(target.value);
      if (!isNaN(rate) && rate >= this.minSpeed && rate <= this.maxSpeed && this.videoElement) {
        this.videoElement.playbackRate = rate;
        if (this.speedMemoryEnabled) {
          this.saveSpeed(rate);
        }
      }
    });
    container.appendChild(input);

    const rateLabel = document.createElement('span');
    rateLabel.textContent = 'x';
    rateLabel.style.cssText = 'font-size: 12px; color: #aaa; margin-left: 2px;';
    container.appendChild(rateLabel);

    speedMenu.appendChild(container);
    return true;
  }

  private async saveSpeed(rate: number): Promise<void> {
    const bvid = this.getCurrentBvid();
    if (!bvid) return;

    try {
      const storage = await chrome.storage.local.get(SPEED_STORAGE_KEY);
      const memory = (storage[SPEED_STORAGE_KEY] as Record<string, number>) || {};
      memory[bvid] = rate;
      memory['_default'] = rate;
      await chrome.storage.local.set({ [SPEED_STORAGE_KEY]: memory });
    } catch (error) {
      logger.error('SpeedController', 'Failed to save speed:', error);
    }
  }

  private async restoreSpeed(): Promise<void> {
    if (!this.videoElement) return;

    const bvid = this.getCurrentBvid();
    if (!bvid) return;

    try {
      const storage = await chrome.storage.local.get(SPEED_STORAGE_KEY);
      const memory = (storage[SPEED_STORAGE_KEY] as Record<string, number>) || {};
      const savedRate = memory[bvid] ?? memory['_default'];
      if (savedRate && savedRate >= this.minSpeed && savedRate <= this.maxSpeed) {
        this.videoElement.playbackRate = savedRate;
        logger.debug('SpeedController', 'Restored speed:', { bvid, rate: savedRate });
      }
    } catch (error) {
      logger.error('SpeedController', 'Failed to restore speed:', error);
    }
  }

  private getCurrentBvid(): string | null {
    const bvMatch = window.location.pathname.match(/\/video\/(BV[a-zA-Z0-9]+)/);
    if (bvMatch) return bvMatch[1];
    const bangumiMatch = window.location.pathname.match(/\/bangumi\/play\/(ep|ss)(\d+)/);
    if (bangumiMatch) return `${bangumiMatch[1].toUpperCase()}_${bangumiMatch[2]}`;
    return null;
  }

  private releaseVideoElement(): void {
    if (this.speedObserver) {
      this.speedObserver.disconnect();
      this.speedObserver = null;
    }

    if (this.videoElement) {
      if (this.loadedDataHandler) {
        this.videoElement.removeEventListener('loadeddata', this.loadedDataHandler);
      }
    }

    this.loadedDataHandler = null;
    this.videoElement = null;
  }

  private cleanup(): void {
    this.releaseVideoElement();

    const customSpeed = document.querySelector('.bfm-custom-speed');
    if (customSpeed) {
      customSpeed.remove();
    }
  }
}
